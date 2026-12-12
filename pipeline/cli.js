#!/usr/bin/env node
'use strict';
/**
 * video-pipeline CLI（全部输出 JSON）。
 * 命令：
 *   plan    <storyboard.json>                     校验分镜并建任务目录
 *   run     <jobDir> [--only <id>] [--no-compose]  顺序执行 pending 镜头（可断点续跑）
 *   compose <jobDir>                               合并成片
 *   resume  <jobDir> <shotId>                      用 resumeUrl 恢复超时镜头的下载
 *   postprocess <jobDir> [shotId] [--force]        去水印后处理（无 shotId 处理所有配置了 postprocess 的已完成镜头）
 *   status  <jobDir>                               任务状态
 *   frame   <video> [--last|--first|--at <t>] --out <png>   取帧
 *   image   --prompt "..." [--ratio 9:16] [--ref <img>] --out-dir <dir> [--base-name x] [--timeout-ms 180000]
 *   render-frontend --html <file> --out <mp4> [--webm <out>] [--transparent] [--width 720] [--height 1280] [--fps 30] [--duration-ms 4000] [--work-dir dir]
 */
const path = require('path');
const { setupProcessEnv } = require('./lib/env');
setupProcessEnv();

const jobs = require('./lib/jobs');
const ff = require('./lib/ffmpeg');
const { parseStoryboardFile } = require('./lib/schema');
const runner = require('./lib/runner');
const doubaoImage = require('./lib/doubao/image');
const { renderClip } = require('./lib/frontend/renderer');

function out(json) { console.log(JSON.stringify(json, null, 2)); }
function die(err, extra = {}) { out({ success: false, error: String(err.message || err), ...extra }); process.exit(1); }

function argValue(flag, argv) {
  const i = argv.indexOf(flag);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : null;
}
function hasFlag(flag, argv) { return argv.includes(flag); }
function stateDone(state, shotId) {
  const rec = state.shots[shotId];
  return !!(rec && rec.status === 'done' && rec.clipPath);
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  switch (cmd) {
    case 'plan': {
      const file = rest[0];
      if (!file) throw new Error('用法: plan <storyboard.json>');
      const storyboard = parseStoryboardFile(file);
      const { jobDir, state } = jobs.createJob(storyboard);
      const { estimateQuota, requiredImages } = require('./lib/schema');
      out({ success: true, jobDir, shots: storyboard.shots.length, quota: estimateQuota(storyboard), requiredImages: requiredImages(storyboard) });
      break;
    }
    case 'run': {
      const jobDir = rest[0];
      if (!jobDir) throw new Error('用法: run <jobDir> [--only <id>] [--no-compose]');
      const only = argValue('--only', rest);
      const compose = !hasFlag('--no-compose', rest);
      const r = await runner.runJob(jobDir, { only, compose, force: hasFlag('--force', rest) });
      out({ success: r.failed === 0, jobDir: r.jobDir, failed: r.failed, status: r.state.status, compose: r.state.compose, shots: r.state.shots });
      break;
    }
    case 'compose': {
      const jobDir = rest[0];
      if (!jobDir) throw new Error('用法: compose <jobDir>');
      const r = await runner.composeJob(jobDir);
      out({ success: true, ...r });
      break;
    }
    case 'resume': {
      const [jobDir, shotId] = rest;
      if (!jobDir || !shotId) throw new Error('用法: resume <jobDir> <shotId>');
      const r = await runner.resumeShot(jobs.loadJob(jobDir), shotId);
      out(r);
      break;
    }
    case 'postprocess': {
      const jobDir = rest[0];
      const shotId = rest[1] && !rest[1].startsWith('--') ? rest[1] : null;
      if (!jobDir) throw new Error('用法: postprocess <jobDir> [shotId] [--force]');
      const job = jobs.loadJob(jobDir);
      const targets = shotId
        ? job.storyboard.shots.filter((s) => s.id === shotId)
        : job.storyboard.shots.filter((s) => s.postprocess && stateDone(job.state, s.id));
      if (shotId && !targets.length) throw new Error(`shot 不存在: ${shotId}`);
      if (!targets.length) throw new Error('没有配置了 postprocess 且已完成的镜头');
      if (hasFlag('--force', rest)) {
        for (const s of targets) delete job.state.shots[s.id]?.postprocessDone;
      }
      const results = [];
      for (const s of targets) {
        const rec = job.state.shots[s.id];
        if (!rec || !rec.clipPath) { results.push({ shotId: s.id, success: false, error: '镜头未完成，无 clipPath' }); continue; }
        const ok = await runner.doPostprocess(job, s);
        results.push({ shotId: s.id, success: ok, error: job.state.shots[s.id].postprocessError || null });
      }
      out({ success: results.every((r) => r.success), results });
      break;
    }
    case 'status': {
      const jobDir = rest[0];
      if (!jobDir) throw new Error('用法: status <jobDir>');
      const job = jobs.loadJob(jobDir);
      out({ success: true, jobDir, status: job.state.status, compose: job.state.compose, shots: job.state.shots });
      break;
    }
    case 'frame': {
      const video = rest[0];
      const outPath = argValue('--out', rest);
      if (!video || !outPath) throw new Error('用法: frame <video> [--last|--first|--at <sec>] --out <png>');
      const at = argValue('--at', rest);
      let file;
      if (hasFlag('--last', rest)) file = await ff.lastFrame(video, outPath);
      else if (hasFlag('--first', rest)) file = await ff.firstFrame(video, outPath);
      else if (at != null) file = await ff.frameAt(video, parseFloat(at), outPath);
      else file = await ff.lastFrame(video, outPath);
      out({ success: true, frame: file });
      break;
    }
    case 'image': {
      // Windows shell 对命令行中文易出问题：支持 --prompt-file 从 UTF-8 文件读提示词
      const promptFile = argValue('--prompt-file', rest);
      const prompt = promptFile ? require('fs').readFileSync(promptFile, 'utf8').trim() : rest.find((a) => !a.startsWith('--'));
      if (!prompt) throw new Error('用法: image --prompt "..." 或 --prompt-file <file> [--ratio 9:16] [--ref <img>] --out-dir <dir>');
      const r = await doubaoImage.generateImage({
        prompt,
        ratio: argValue('--ratio', rest) || '自动',
        referenceImage: argValue('--ref', rest),
        timeoutMs: parseInt(argValue('--timeout-ms', rest) || '180000', 10),
        outputDir: argValue('--out-dir', rest) || path.join(process.env.DOUBAO_OUTPUT_DIR, 'images'),
        baseName: argValue('--base-name', rest) || 'image',
        count: parseInt(argValue('--count', rest) || '0', 10) || undefined,
      });
      out(r);
      if (!r.success) process.exit(1);
      break;
    }
    case 'render-frontend': {
      const html = argValue('--html', rest);
      const outMp4 = argValue('--out', rest);
      if (!html || !outMp4) throw new Error('用法: render-frontend --html <file> --out <mp4> [--webm x.webm --transparent] [--width 720] [--height 1280] [--fps 30] [--duration-ms 4000] [--work-dir dir]');
      const r = await renderClip({
        htmlFile: path.resolve(html),
        width: parseInt(argValue('--width', rest) || '720', 10),
        height: parseInt(argValue('--height', rest) || '1280', 10),
        fps: parseInt(argValue('--fps', rest) || '30', 10),
        durationMs: parseInt(argValue('--duration-ms', rest) || '4000', 10),
        outMp4: path.resolve(outMp4),
        outWebm: argValue('--webm', rest) ? path.resolve(argValue('--webm', rest)) : null,
        transparent: hasFlag('--transparent', rest),
        workDir: argValue('--work-dir', rest) ? path.resolve(argValue('--work-dir', rest)) : path.join(process.env.TMP_DIR, 'frontend-render'),
      });
      out({ success: true, ...r });
      break;
    }
    default:
      out({ success: false, error: '未知命令', usage: ['plan', 'run', 'compose', 'resume', 'postprocess', 'status', 'frame', 'image', 'render-frontend'] });
      process.exit(1);
  }
}

main().catch((e) => die(e));
