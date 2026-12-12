#!/usr/bin/env node
'use strict';
/**
 * video-pipeline MCP server（stdio）。
 * 工具：
 *   validate_storyboard — 校验分镜脚本，返回额度估算与缺失图片清单（不建任务）
 *   plan_job           — 校验分镜并创建任务目录
 *   run_shot           — 执行单个镜头（inline 或 background；豆包生成耗时 1~20 分钟，建议 background）
 *   resume_shot        — 超时镜头用 resumeUrl 恢复下载（不重复消耗额度）
 *   postprocess_shot   — 镜头去水印后处理（delogo/inpaint backend，见 shot.postprocess 配置）
 *   compose_job        — 合并成片（含叠层）
 *   job_status         — 任务状态
 *   generate_image     — 豆包文生图/图生图（Seedream 5.5，可作为首帧素材）
 *   extract_frame      — 从视频取首帧/尾帧/指定帧
 *   render_frontend    — 前端 HTML 动画渲染为 MP4/透明 WebM
 */
const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');

const { setupProcessEnv, PROJECT_ROOT, TMP_DIR, safeProjectPath } = require('./lib/env');
setupProcessEnv();

const jobs = require('./lib/jobs');
const ff = require('./lib/ffmpeg');
const schemaMod = require('./lib/schema');
const runner = require('./lib/runner');
const doubaoImage = require('./lib/doubao/image');
const { renderClip } = require('./lib/frontend/renderer');

const server = new McpServer({ name: 'video-pipeline', version: '1.0.0' });

function text(obj) { return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] }; }

/** 后台执行 CLI 命令，stdout/stderr 落到任务 logs，返回 pid */
function spawnBackground(args, logFile) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [path.join(__dirname, 'cli.js'), ...args], {
    cwd: PROJECT_ROOT,
    stdio: ['ignore', fd, fd],
    env: { ...process.env },
  });
  child.unref();
  return child.pid;
}

const shotShape = {
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/),
  route: z.enum(['doubao_t2v', 'doubao_i2v', 'frontend']),
  prompt: z.string().max(2000).optional(),
  duration: z.number().min(1).max(15).optional(),
  ratio: z.string().optional(),
  model: z.string().optional(),
  images: z.array(z.object({ path: z.string(), role: z.enum(['first', 'last', 'ref']).default('ref') })).optional(),
  firstFrame: z.union([
    z.object({ from: z.literal('prev'), frame: z.enum(['last', 'first']).default('last') }),
    z.object({ path: z.string() }),
  ]).optional(),
  lastFrame: z.object({ path: z.string() }).optional(),
  html: z.string().optional(),
  overlayOn: z.string().optional(),
  postprocess: z.object({
    backend: z.enum(['delogo', 'inpaint']).default('delogo'),
    regions: z.array(z.object({
      x: z.number().min(0).max(100),
      y: z.number().min(0).max(100),
      w: z.number().min(0).max(100),
      h: z.number().min(0).max(100),
      from: z.number().min(0).optional(),
      to: z.number().min(0).optional(),
    })).max(4).default([]),
    maskPath: z.string().optional(),
    model: z.string().optional(),
  }).optional(),
};

server.registerTool('validate_storyboard', {
  title: '校验分镜脚本',
  description: '校验 storyboard JSON（schema/路径/依赖），返回额度倍率估算与缺失输入图片清单，不创建任务。',
  inputSchema: {
    storyboard: z.object({
      name: z.string(), brief: z.string().optional(), ratio: z.string().optional(),
      defaults: z.object({ duration: z.number().optional(), model: z.string().optional() }).optional(),
      compose: z.object({ width: z.number().optional(), height: z.number().optional(), fps: z.number().optional() }).optional(),
      shots: z.array(z.object(shotShape)).min(1),
    }),
  },
}, async ({ storyboard }) => {
  try {
    const parsed = schemaMod.parseStoryboard(storyboard);
    const infoCache = {};
    const imageInfoOf = (p) => infoCache[p] || null;
    // 比例检查是同步签名，这里用一次异步预探测补齐
    for (const s of parsed.shots) {
      for (const img of [...(s.images || []).map((i) => i.path), s.lastFrame && s.lastFrame.path, s.firstFrame && s.firstFrame.path]) {
        if (!img || img in infoCache) continue;
        try { infoCache[img] = await ff.probe(img); } catch (_) { infoCache[img] = null; }
      }
    }
    return text({ success: true, quota: schemaMod.estimateQuota(parsed), requiredImages: schemaMod.requiredImages(parsed), warnings: schemaMod.storyboardWarnings(parsed, (p) => infoCache[p]), shots: parsed.shots.length });
  } catch (e) {
    return text({ success: false, error: e.message, issues: e.issues || undefined });
  }
});

server.registerTool('plan_job', {
  title: '创建视频任务',
  description: '校验分镜脚本并在 video-work/jobs 下创建任务目录（storyboard.json + state.json）。返回额度估算与缺失图片清单——缺失图片应先向用户索要或调用 generate_image 生成。',
  inputSchema: {
    storyboard: z.object({
      name: z.string(), brief: z.string().optional(), ratio: z.string().optional(),
      defaults: z.object({ duration: z.number().optional(), model: z.string().optional() }).optional(),
      compose: z.object({ width: z.number().optional(), height: z.number().optional(), fps: z.number().optional() }).optional(),
      shots: z.array(z.object(shotShape)).min(1),
    }),
  },
}, async ({ storyboard }) => {
  try {
    const parsed = schemaMod.parseStoryboard(storyboard);
    const { jobDir } = jobs.createJob(parsed);
    return text({ success: true, jobDir, quota: schemaMod.estimateQuota(parsed), requiredImages: schemaMod.requiredImages(parsed) });
  } catch (e) {
    return text({ success: false, error: e.message, issues: e.issues || undefined });
  }
});

server.registerTool('run_shot', {
  title: '生成单个镜头',
  description: '执行分镜中的一个镜头（豆包文生/图生视频或前端渲染）。豆包生成需 1~20 分钟：background=true 立即返回 pid，之后用 job_status 轮询；inline 会阻塞到完成。豆包超时不自动重试，返回 resumeUrl 供 resume_shot 恢复。',
  inputSchema: {
    jobDir: z.string(),
    shotId: z.string(),
    background: z.boolean().default(true),
    force: z.boolean().default(false).describe('忽略已完成状态强制重新生成（豆包镜头会再次消耗额度）'),
  },
}, async ({ jobDir, shotId, background, force }) => {
  try {
    const abs = safeProjectPath(jobDir);
    const job = jobs.loadJob(abs);
    const shot = job.storyboard.shots.find((s) => s.id === shotId);
    if (!shot) return text({ success: false, error: `shot 不存在: ${shotId}` });
    if (background) {
      const pid = spawnBackground(['run', abs, '--only', shotId, '--no-compose', ...(force ? ['--force'] : [])], path.join(abs, 'logs', `shot-${shotId}.log`));
      jobs.recordShot(job.state, shotId, { status: 'background', pid, startedAt: new Date().toISOString() });
      jobs.saveState(abs, job.state);
      return text({ success: true, started: true, pid, jobDir: abs, shotId, pollWith: 'job_status', note: '每 30~60 秒调用一次 job_status；status 变为 done/failed 即结束' });
    }
    const rec = await runner.runShot(job, shot, null);
    return text({ success: rec.status === 'done', shot: rec });
  } catch (e) {
    return text({ success: false, error: e.message });
  }
});

server.registerTool('resume_shot', {
  title: '恢复超时镜头',
  description: '豆包镜头超时后（VIDEO_TIMEOUT），不重新生成，用 state 里的 resumeUrl 继续等待并下载。',
  inputSchema: { jobDir: z.string(), shotId: z.string() },
}, async ({ jobDir, shotId }) => {
  try {
    const abs = safeProjectPath(jobDir);
    const r = await runner.resumeShot(jobs.loadJob(abs), shotId);
    return text(r);
  } catch (e) {
    return text({ success: false, error: e.message });
  }
});

server.registerTool('postprocess_shot', {
  title: '镜头去水印后处理',
  description: '按 shot.postprocess 配置对已完成片段去水印（backend: delogo 快速直通 / inpaint 抽帧走 LaMa，需配置 IOPAINT_BIN）。产物 clips/<shotId>.clean.mp4，state 的 clipPath 随之更新。inpaint CPU 逐帧较慢，建议 background=true。',
  inputSchema: {
    jobDir: z.string(),
    shotId: z.string().optional().describe('省略时处理所有配置了 postprocess 且已完成的镜头'),
    background: z.boolean().default(false),
    force: z.boolean().default(false).describe('忽略 postprocessDone 重跑'),
  },
}, async ({ jobDir, shotId, background, force }) => {
  try {
    const abs = safeProjectPath(jobDir);
    const job = jobs.loadJob(abs);
    if (shotId && !job.storyboard.shots.some((s) => s.id === shotId)) return text({ success: false, error: `shot 不存在: ${shotId}` });
    if (background) {
      const args = ['postprocess', abs, ...(shotId ? [shotId] : []), ...(force ? ['--force'] : [])];
      const pid = spawnBackground(args, path.join(abs, 'logs', `postprocess${shotId ? `-${shotId}` : ''}.log`));
      return text({ success: true, started: true, pid, jobDir: abs, shotId: shotId || '(all)', pollWith: 'job_status' });
    }
    const targets = shotId
      ? job.storyboard.shots.filter((s) => s.id === shotId)
      : job.storyboard.shots.filter((s) => s.postprocess && job.state.shots[s.id] && job.state.shots[s.id].status === 'done' && job.state.shots[s.id].clipPath);
    if (force) for (const s of targets) { if (job.state.shots[s.id]) delete job.state.shots[s.id].postprocessDone; }
    const results = [];
    for (const s of targets) {
      const ok = await runner.doPostprocess(job, s);
      results.push({ shotId: s.id, success: ok, error: job.state.shots[s.id].postprocessError || null });
    }
    return text({ success: results.length > 0 && results.every((r) => r.success), results });
  } catch (e) {
    return text({ success: false, error: e.message });
  }
});

server.registerTool('compose_job', {
  title: '合并成片',
  description: '把已完成的主轨镜头按分镜顺序归一化拼接为 final.mp4；frontend 叠层镜头以透明通道叠加到 overlayOn 指定的镜头上。',
  inputSchema: { jobDir: z.string() },
}, async ({ jobDir }) => {
  try {
    const abs = safeProjectPath(jobDir);
    const r = await runner.composeJob(abs);
    return text({ success: true, ...r });
  } catch (e) {
    return text({ success: false, error: e.message });
  }
});

server.registerTool('job_status', {
  title: '任务状态',
  description: '读取任务 state.json：各镜头状态、pending 列表、合成进度、resumeUrl。',
  inputSchema: { jobDir: z.string() },
}, async ({ jobDir }) => {
  try {
    const abs = safeProjectPath(jobDir);
    const job = jobs.loadJob(abs);
    const stale = jobs.reconcile(job.state);
    if (stale.length) jobs.saveState(abs, job.state);
    const pending = job.storyboard.shots.filter((s) => {
      const rec = job.state.shots[s.id];
      return !rec || rec.status !== 'done' || !rec.clipPath;
    }).map((s) => s.id);
    const summary = Object.fromEntries(Object.entries(job.state.shots).map(([id, r]) => [id, {
      status: r.status, clipPath: r.clipPath || undefined, error: r.error || undefined, message: r.message || undefined,
      resumable: r.resumable || undefined, resumeUrl: r.resumeUrl || undefined, seconds: r.meta && r.meta.elapsedMs ? Math.round(r.meta.elapsedMs / 1000) : undefined,
    }]));
    return text({ success: true, jobDir: abs, status: job.state.status, shots: summary, reconciledStale: stale.length ? stale : undefined, pendingShots: pending, compose: job.state.compose });
  } catch (e) {
    return text({ success: false, error: e.message });
  }
});

server.registerTool('generate_image', {
  title: '豆包生成图片',
  description: '豆包「图片生成」（Seedream 5.5）文生图/图生图。可用于生成视频首帧素材或参考图。约 30~90 秒。',
  inputSchema: {
    prompt: z.string(),
    ratio: z.enum(['自动', '1:1', '16:9', '9:16', '4:3', '3:4']).default('9:16'),
    referenceImage: z.string().optional(),
    outputDir: z.string(),
    baseName: z.string().default('image'),
    timeoutMs: z.number().default(180000),
  },
}, async ({ prompt, ratio, referenceImage, outputDir, baseName, timeoutMs }) => {
  try {
    const r = await doubaoImage.generateImage({
      prompt, ratio,
      referenceImage: referenceImage ? safeProjectPath(referenceImage) : null,
      outputDir: safeProjectPath(outputDir),
      baseName, timeoutMs,
    });
    return text(r);
  } catch (e) {
    return text({ success: false, error: e.message });
  }
});

server.registerTool('extract_frame', {
  title: '视频取帧',
  description: '从视频提取首帧/尾帧/指定时间帧为 PNG（用于首尾帧接力或图生视频输入）。',
  inputSchema: {
    videoPath: z.string(),
    frame: z.enum(['first', 'last', 'at']).default('last'),
    t: z.number().optional(),
    outPath: z.string(),
  },
}, async ({ videoPath, frame, t, outPath }) => {
  try {
    const src = safeProjectPath(videoPath);
    const dst = safeProjectPath(outPath);
    let file;
    if (frame === 'first') file = await ff.firstFrame(src, dst);
    else if (frame === 'at') file = await ff.frameAt(src, t || 0, dst);
    else file = await ff.lastFrame(src, dst);
    return text({ success: true, frame: file });
  } catch (e) {
    return text({ success: false, error: e.message });
  }
});

server.registerTool('render_frontend', {
  title: '前端动画渲染',
  description: '把 HTML/CSS/JS 动画（确定性契约：window.__seek(tMs) 或 rAF 虚拟时钟）逐帧渲染为 MP4；transparent=true 时输出透明 WebM 供叠层。720x1280 4s@30fps 约 1~3 分钟，建议 background=true。',
  inputSchema: {
    html: z.string(),
    outMp4: z.string(),
    outWebm: z.string().optional(),
    transparent: z.boolean().default(false),
    width: z.number().default(720),
    height: z.number().default(1280),
    fps: z.number().default(30),
    durationMs: z.number().default(4000),
    workDir: z.string().optional(),
    background: z.boolean().default(true),
  },
}, async ({ html, outMp4, outWebm, transparent, width, height, fps, durationMs, workDir, background }) => {
  try {
    const htmlAbs = safeProjectPath(html);
    const mp4Abs = safeProjectPath(outMp4);
    const wDir = workDir ? safeProjectPath(workDir) : path.join(TMP_DIR, 'frontend-render');
    if (background) {
      const logFile = path.join(path.dirname(mp4Abs), `render-frontend-${Date.now()}.log`);
      const args = ['render-frontend', '--html', htmlAbs, '--out', mp4Abs, '--width', String(width), '--height', String(height), '--fps', String(fps), '--duration-ms', String(durationMs), '--work-dir', wDir];
      if (outWebm) args.push('--webm', safeProjectPath(outWebm), '--transparent');
      const pid = spawnBackground(args, logFile);
      return text({ success: true, started: true, pid, pollWith: 'job_status 或读取 outMp4 是否存在' });
    }
    const r = await renderClip({
      htmlFile: htmlAbs, width, height, fps, durationMs,
      outMp4: mp4Abs,
      outWebm: outWebm ? safeProjectPath(outWebm) : null,
      transparent,
      workDir: wDir,
    });
    return text({ success: true, ...r });
  } catch (e) {
    return text({ success: false, error: e.message });
  }
});

const transport = new StdioServerTransport();
server.connect(transport).then(() => {
  process.stderr.write('[video-pipeline] MCP server ready on stdio\n');
}).catch((e) => {
  process.stderr.write(`[video-pipeline] failed: ${e.message}\n`);
  process.exit(1);
});
