'use strict';
/**
 * ffmpeg 工具集：探测、取帧、归一化、拼接、叠层。
 * 所有临时文件由调用方放在任务目录内（D 盘）。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { FFMPEG_BIN, FFPROBE_BIN, ensureDir } = require('./env');

function run(bin, args, { timeoutMs = 900000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      reject(new Error(`${path.basename(bin)} 超时(${timeoutMs}ms)`));
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { if (err.length < 40000) err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ out, err });
      else reject(new Error(`${path.basename(bin)} exit ${code}: ${err.slice(-1500)}`));
    });
  });
}

function parseFps(rate) {
  if (!rate) return 0;
  const [a, b] = String(rate).split('/');
  const x = parseFloat(a);
  const y = b !== undefined ? parseFloat(b) : 1;
  if (!Number.isFinite(x) || !Number.isFinite(y) || y === 0) return 0;
  return x / y;
}

async function probe(file) {
  const { out } = await run(FFPROBE_BIN, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  const j = JSON.parse(out);
  const v = (j.streams || []).find((s) => s.codec_type === 'video');
  const a = (j.streams || []).find((s) => s.codec_type === 'audio');
  const dur = j.format && j.format.duration ? parseFloat(j.format.duration) : (v && v.duration ? parseFloat(v.duration) : 0);
  return {
    duration: Number.isFinite(dur) ? dur : 0,
    width: v ? v.width : 0,
    height: v ? v.height : 0,
    fps: Math.round((parseFps(v && (v.avg_frame_rate || v.r_frame_rate)) || 0) * 1000) / 1000,
    hasAudio: !!a,
    videoCodec: v ? v.codec_name : null,
    audioCodec: a ? a.codec_name : null,
    pixFmt: v ? v.pix_fmt : null,
    nbFrames: v ? Number(v.nb_frames) || 0 : 0,
  };
}

function even(n) { return Math.max(2, 2 * Math.round(n / 2)); }

/** 输出为 jpg 时用高质量（接力帧/上传用，体积约为 PNG 的 1/9，上传更快） */
const jpgQ = (out) => (/\.jpe?g$/i.test(out) ? ['-q:v', '2'] : []);

/** 提取尾帧：-sseof 抓最后 0.35s 的帧取最后一帧 */
async function lastFrame(videoFile, outPng) {
  ensureDir(path.dirname(outPng));
  await run(FFMPEG_BIN, ['-y', '-sseof', '-0.35', '-i', videoFile, '-frames:v', '25', '-update', '1', '-map', '0:v:0', ...jpgQ(outPng), outPng]);
  if (!fs.existsSync(outPng)) throw new Error(`尾帧提取失败: ${videoFile}`);
  return outPng;
}

/** 提取首帧 */
async function firstFrame(videoFile, outPng) {
  ensureDir(path.dirname(outPng));
  await run(FFMPEG_BIN, ['-y', '-i', videoFile, '-frames:v', '1', '-update', '1', '-map', '0:v:0', ...jpgQ(outPng), outPng]);
  if (!fs.existsSync(outPng)) throw new Error(`首帧提取失败: ${videoFile}`);
  return outPng;
}

/** 提取指定时间点帧 */
async function frameAt(videoFile, tSec, outPng) {
  ensureDir(path.dirname(outPng));
  await run(FFMPEG_BIN, ['-y', '-ss', String(tSec), '-i', videoFile, '-frames:v', '1', '-update', '1', '-map', '0:v:0', ...jpgQ(outPng), outPng]);
  if (!fs.existsSync(outPng)) throw new Error(`帧提取失败 t=${tSec}: ${videoFile}`);
  return outPng;
}

/** 缩略图拼板（默认 3x2=6 帧），用于快速目检一条片段 */
async function contactSheet(videoFile, outJpg, { cols = 3, rows = 2, tileWidth = 360 } = {}) {
  ensureDir(path.dirname(outJpg));
  const info = await probe(videoFile);
  const n = cols * rows;
  const rate = info.duration > 0 ? Math.max(0.2, n / info.duration) : 1;
  await run(FFMPEG_BIN, [
    '-y', '-i', videoFile,
    '-vf', `fps=${rate.toFixed(4)},scale=${tileWidth}:-2,tile=${cols}x${rows}:padding=4:margin=4:color=white`,
    '-frames:v', '1', '-q:v', '3', outJpg,
  ]);
  if (!fs.existsSync(outJpg)) throw new Error(`拼板生成失败: ${videoFile}`);
  return outJpg;
}

/**
 * 归一化片段用于拼接：统一尺寸(等比缩放+黑边)、SAR、帧率、像素格式；缺音轨时补静音。
 */
async function normalizeForConcat(src, dst, { width, height, fps, withAudio = true } = {}) {
  ensureDir(path.dirname(dst));
  const info = await probe(src);
  const w = even(width || info.width);
  const h = even(height || info.height);
  const fpsOut = fps || info.fps || 30;
  const vf = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fpsOut},format=yuv420p`;

  if (withAudio && info.hasAudio) {
    await run(FFMPEG_BIN, ['-y', '-i', src, '-vf', vf, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', dst]);
  } else {
    // 补静音轨，保证拼接后音轨连续
    const dur = info.duration || 1;
    await run(FFMPEG_BIN, [
      '-y', '-i', src,
      '-f', 'lavfi', '-t', String(Math.max(0.1, dur)), '-i', 'anullsrc=r=48000:cl=stereo',
      '-vf', vf,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-crf', '18', '-preset', 'medium',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
      '-shortest', dst,
    ]);
  }
  return dst;
}

/** concat demuxer 拼接（输入需已归一化） */
async function concatClips(normalizedFiles, outFile, workDir) {
  ensureDir(path.dirname(outFile));
  const listFile = path.join(workDir, `concat-list-${Date.now()}.txt`);
  // ffmpeg concat demuxer 以 list 文件所在目录解析相对路径，这里统一转绝对路径
  const lines = normalizedFiles.map((f) => `file '${path.resolve(f).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n');
  fs.writeFileSync(listFile, lines, 'utf8');
  try {
    await run(FFMPEG_BIN, ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', outFile]);
  } finally {
    try { fs.unlinkSync(listFile); } catch (_) {}
  }
  return outFile;
}

/** 一站式拼接：归一化到第一个片段的参数，再 concat */
async function mergeClips(clipFiles, outFile, workDir, { width, height, fps } = {}) {
  if (!clipFiles.length) throw new Error('没有可合并的片段');
  ensureDir(workDir);
  const ref = await probe(clipFiles[0]);
  const target = {
    width: width || ref.width,
    height: height || ref.height,
    fps: fps || ref.fps || 30,
  };
  const norm = [];
  for (let i = 0; i < clipFiles.length; i++) {
    const dst = path.join(workDir, `norm-${String(i).padStart(3, '0')}.mp4`);
    await normalizeForConcat(clipFiles[i], dst, { ...target, withAudio: true });
    norm.push(dst);
  }
  await concatClips(norm, outFile, workDir);
  return { outFile, target, normalized: norm };
}

/** 透明叠层：overlaySrc 为 PNG 序列目录（alpha 可靠）或 webm/mov 视频 */
async function overlayClip(baseVideo, overlaySrc, outFile, { fps = 30 } = {}) {
  ensureDir(path.dirname(outFile));
  const isFramesDir = !path.extname(overlaySrc) && fs.existsSync(path.join(overlaySrc, 'frame-000000.png'));
  const inputs = isFramesDir
    ? ['-framerate', String(fps), '-i', path.join(overlaySrc, 'frame-%06d.png')]
    : ['-i', overlaySrc];
  await run(FFMPEG_BIN, [
    '-y', '-i', baseVideo, ...inputs,
    '-filter_complex', '[0:v][1:v]overlay=0:0:format=auto',
    '-map', '0:a?',
    '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    '-shortest', outFile,
  ]);
  return outFile;
}

/** 序列帧 → MP4（前端渲染产物） */
async function framesToMp4(framesDir, outFile, { fps = 30, width, height } = {}) {
  ensureDir(path.dirname(outFile));
  const scale = width && height ? `,scale=${even(width)}:${even(height)}` : '';
  await run(FFMPEG_BIN, [
    '-y', '-framerate', String(fps), '-i', path.join(framesDir, 'frame-%06d.png'),
    '-vf', `format=yuv420p${scale}`,
    '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-movflags', '+faststart',
    outFile,
  ]);
  return outFile;
}

/** 序列帧 → WebM（本机 libvpx 不支持 alpha 编码，输出不含透明通道，仅作预览/交付） */
async function framesToTransparentWebm(framesDir, outFile, { fps = 30 } = {}) {
  ensureDir(path.dirname(outFile));
  await run(FFMPEG_BIN, [
    '-y', '-framerate', String(fps), '-i', path.join(framesDir, 'frame-%06d.png'),
    '-c:v', 'libvpx', '-crf', '10', '-b:v', '0', '-auto-alt-ref', '0',
    '-pix_fmt', 'yuva420p', outFile,
  ]);
  return outFile;
}

/** 全量抽帧（逐帧后处理用）：命名与 framesToMp4/overlayClip 对称，从 frame-000000.png 起 */
async function extractFrameSequence(videoFile, framesDir) {
  ensureDir(framesDir);
  await run(FFMPEG_BIN, ['-y', '-i', videoFile, '-map', '0:v:0', '-start_number', '0', path.join(framesDir, 'frame-%06d.png')]);
  if (!fs.existsSync(path.join(framesDir, 'frame-000000.png'))) throw new Error(`抽帧失败: ${videoFile}`);
  return framesDir;
}

/** 给无音轨视频回灌音轨（视频流直拷，仅重编码音频） */
async function muxAudio(videoNoAudio, audioSrc, outFile) {
  ensureDir(path.dirname(outFile));
  await run(FFMPEG_BIN, [
    '-y', '-i', videoNoAudio, '-i', audioSrc,
    '-map', '0:v:0', '-map', '1:a:0?',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k',
    '-shortest', outFile,
  ]);
  return outFile;
}

/**
 * 生成 inpaint 用 mask：黑底 + region 白色填充（白色 = 需去除区域）。
 * region 坐标为画面百分比 0~100；mask 对整段生效（时间段问题由 backend 层处理）。
 */
async function makeMask(width, height, regions, outPng) {
  ensureDir(path.dirname(outPng));
  const vf = (regions || []).map((r) => {
    const x = Math.max(0, Math.min(width - 2, Math.round((r.x / 100) * width)));
    const y = Math.max(0, Math.min(height - 2, Math.round((r.y / 100) * height)));
    const w = Math.max(2, Math.min(width - x, Math.round((r.w / 100) * width)));
    const h = Math.max(2, Math.min(height - y, Math.round((r.h / 100) * height)));
    return `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=white:t=fill`;
  }).join(',') || 'null';
  await run(FFMPEG_BIN, ['-y', '-f', 'lavfi', '-i', `color=black:s=${width}x${height}`, '-frames:v', '1', '-update', '1', '-vf', vf, outPng]);
  if (!fs.existsSync(outPng)) throw new Error(`mask 生成失败: ${outPng}`);
  return outPng;
}

module.exports = {
  run, probe, parseFps, even,
  lastFrame, firstFrame, frameAt, contactSheet,
  normalizeForConcat, concatClips, mergeClips, overlayClip,
  framesToMp4, framesToTransparentWebm,
  extractFrameSequence, muxAudio, makeMask,
};
