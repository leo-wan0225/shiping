'use strict';
/**
 * 镜头后处理（去水印）：按 shot.postprocess 配置分发到对应 backend。
 *   delogo  — ffmpeg delogo 滤镜单趟直通：固定位置水印，零依赖，适合半透明 logo（水墨/动漫平缓背景下几乎无痕）
 *   inpaint — 抽帧 → mask → 逐帧调外部命令（默认 IOPaint/LaMa）→ 回帧 → 音轨回灌：质量档，需配置 IOPAINT_BIN
 * 产物 clips/<shotId>.clean.mp4；原片段不动，state 由调用方记录 sourceClipPath。
 * backend 分发就是一个普通对象映射，加新后端 = 加一个键值对。
 */
const fs = require('fs');
const path = require('path');
const { FFMPEG_BIN, IOPAINT_BIN, ensureDir } = require('./env');
const ff = require('./ffmpeg');

// ---------- 通用小工具 ----------

/** 百分比 region → 像素（delogo 要求区域不贴边，各留 1px） */
function regionToPx(r, width, height) {
  const x = Math.max(1, Math.min(width - 3, Math.round((r.x / 100) * width)));
  const y = Math.max(1, Math.min(height - 3, Math.round((r.y / 100) * height)));
  const w = Math.max(2, Math.min(width - 1 - x, Math.round((r.w / 100) * width)));
  const h = Math.max(2, Math.min(height - 1 - y, Math.round((r.h / 100) * height)));
  return { x, y, w, h };
}

/** 极简分词：按空白切分，支持双引号包路径 */
function tokenize(s) {
  const m = String(s).match(/"[^"]*"|\S+/g) || [];
  return m.map((t) => t.replace(/^"|"$/g, ''));
}

// ---------- delogo 后端（快速直通） ----------

async function applyDelogo({ clipPath, outFile, postprocess, log }) {
  const info = await ff.probe(clipPath);
  const chain = postprocess.regions.map((r) => {
    const { x, y, w, h } = regionToPx(r, info.width, info.height);
    let s = `delogo=x=${x}:y=${y}:w=${w}:h=${h}`;
    if (r.from != null || r.to != null) {
      const from = r.from != null ? r.from : 0;
      const to = r.to != null ? r.to : (info.duration || 86400);
      s += `:enable='between(t,${from},${to})'`;
    }
    return s;
  }).join(',');
  log(`delogo 单趟重编码: ${chain}`);
  await ff.run(FFMPEG_BIN, [
    '-y', '-i', clipPath,
    '-vf', chain,
    '-map', '0:v:0', '-map', '0:a?',
    '-c:v', 'libx264', '-crf', '18', '-preset', 'medium',
    '-c:a', 'copy',
    outFile,
  ]);
  if (!fs.existsSync(outFile)) throw new Error(`delogo 处理失败: ${clipPath}`);
  return { backend: 'delogo', filter: chain, outFile };
}

// ---------- inpaint 后端（通用帧管线，外部命令） ----------

const DEFAULT_TEMPLATE = 'run --model={model} --image={frame} --mask={mask} --output={outDir}';

/**
 * 外部命令契约：模板占位符 {frame} {mask} {outDir} {model}；命令须把处理后的帧
 * 以相同文件名写入 {outDir}（IOPaint `run` 的行为）。模板由 postprocess.command 覆盖。
 */
async function applyInpaint({ clipPath, outFile, postprocess, jobDir, shotId, log }) {
  if (!IOPAINT_BIN || !fs.existsSync(IOPAINT_BIN)) {
    throw new Error(`inpaint 后端未配置：请安装 IOPaint 并把可执行文件路径设为环境变量 IOPAINT_BIN（安装步骤见 pipeline/README.md「去水印后处理」），当前 IOPAINT_BIN=${IOPAINT_BIN || '(空)'}`);
  }
  const work = path.join(jobDir, 'work', `${shotId}-wm`);
  const framesDir = path.join(work, 'frames');
  const outDir = path.join(work, 'out');
  const info = await ff.probe(clipPath);

  const maskFile = (postprocess.maskPath && fs.existsSync(postprocess.maskPath))
    ? postprocess.maskPath
    : await ff.makeMask(info.width, info.height, postprocess.regions, path.join(work, 'mask.png'));

  await ff.extractFrameSequence(clipPath, framesDir);
  const frames = fs.readdirSync(framesDir).filter((f) => /^frame-\d{6}\.png$/.test(f)).sort();
  ensureDir(outDir);

  const model = postprocess.model || 'lama';
  const template = postprocess.command || DEFAULT_TEMPLATE;
  let done = 0;
  for (const f of frames) {
    const outFrame = path.join(outDir, f);
    if (fs.existsSync(outFrame) && fs.statSync(outFrame).size > 0) { done++; continue; } // 断点续跑
    const args = tokenize(template
      .replace('{frame}', path.join(framesDir, f))
      .replace('{mask}', maskFile)
      .replace('{outDir}', outDir)
      .replace('{model}', model));
    try {
      await ff.run(IOPAINT_BIN, args, { timeoutMs: 300000 });
    } catch (e) {
      throw new Error(`inpaint 帧处理失败 (${f}): ${e.message}`);
    }
    if (!fs.existsSync(outFrame)) throw new Error(`inpaint 命令未产出 ${f}（请检查 command 模板是否把结果写入 {outDir}）`);
    done++;
    if (done % 10 === 0 || done === frames.length) log(`inpaint 进度 ${done}/${frames.length}`);
  }

  const silent = path.join(work, 'noaudio.mp4');
  await ff.framesToMp4(outDir, silent, { fps: info.fps || 30, width: info.width, height: info.height });
  await ff.muxAudio(silent, clipPath, outFile);
  if (!fs.existsSync(outFile)) throw new Error(`inpaint 回帧失败: ${clipPath}`);
  return { backend: 'inpaint', model, maskFile, frames: frames.length, outFile };
}

// ---------- 分发入口 ----------

const backends = { delogo: applyDelogo, inpaint: applyInpaint };

/**
 * 对单个片段执行后处理，返回 { outFile, backend, ...细节 }。
 * @param job  loadJob 的返回（需要 jobDir）
 * @param shot storyboard 里的 shot（读 shot.postprocess）
 * @param clipPath 待处理的片段
 */
async function applyPostprocess(job, shot, clipPath, { log = (m) => process.stderr.write(`[postprocess] ${m}\n`) } = {}) {
  const pp = shot.postprocess;
  if (!pp) throw new Error(`${shot.id}: 未配置 postprocess`);
  const fn = backends[pp.backend] || applyDelogo;
  const outFile = path.join(job.jobDir, 'clips', `${shot.id}.clean.mp4`);
  ensureDir(path.dirname(outFile));
  return fn({ clipPath, outFile, postprocess: pp, jobDir: job.jobDir, shotId: shot.id, log });
}

module.exports = { applyPostprocess, backends, regionToPx };
