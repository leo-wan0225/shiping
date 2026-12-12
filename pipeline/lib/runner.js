'use strict';
/**
 * 任务运行器：分镜 → 逐镜头生成（豆包 t2v/i2v 或前端渲染）→ 尾帧接力 → 合并成片。
 * 支持断点续跑（state.json）；豆包提交后超时保留 resumeUrl，不重复消耗额度。
 */
const fs = require('fs');
const path = require('path');
const { ensureDir } = require('./env');
const jobs = require('./jobs');
const ff = require('./ffmpeg');
const postprocess = require('./postprocess');
const doubaoVideo = require('./doubao/video');
const { renderClip } = require('./frontend/renderer');
const { resolveShotRatio } = require('./schema');

function log(jobDir, tag, msg) {
  const line = `[${new Date().toISOString()}] [${tag}] ${msg}\n`;
  try { fs.appendFileSync(path.join(jobDir, 'logs', 'run.log'), line, 'utf8'); } catch (_) {}
  process.stderr.write(line);
}

/** 每条豆包片段落地后顺手取首帧/尾帧/缩略拼板，供接力与目检 */
async function extractShotFrames(job, shotId, clipPath) {
  const framesDir = path.join(job.jobDir, 'frames');
  const out = {};
  try { out.first = await ff.firstFrame(clipPath, path.join(framesDir, `${shotId}-first.jpg`)); } catch (e) { out.firstError = e.message; }
  try { out.last = await ff.lastFrame(clipPath, path.join(framesDir, `${shotId}-last.jpg`)); } catch (e) { out.lastError = e.message; }
  try { out.sheet = await ff.contactSheet(clipPath, path.join(framesDir, `${shotId}-sheet.jpg`)); } catch (e) { out.sheetError = e.message; }
  return out;
}

/** 解析一个镜头的最终输入图片（含上一镜头尾帧接力） */
async function resolveShotImages(job, shot, prevShotRec) {
  const images = (shot.images || []).map((i) => ({ path: i.path, role: i.role }));
  const framesDir = path.join(job.jobDir, 'frames');

  if (shot.firstFrame) {
    if (shot.firstFrame.from === 'prev') {
      if (!prevShotRec || !prevShotRec.clipPath) throw Object.assign(new Error(`${shot.id}: firstFrame.from=prev 但上一镜头未完成`), { code: 'PREV_NOT_DONE' });
      const which = shot.firstFrame.frame || 'last';
      const frameFile = path.join(framesDir, `${prevShotRec.shotId || 'prev'}-${which}.jpg`);
      if (!fs.existsSync(frameFile)) {
        if (which === 'last') await ff.lastFrame(prevShotRec.clipPath, frameFile);
        else await ff.firstFrame(prevShotRec.clipPath, frameFile);
      }
      images.unshift({ path: frameFile, role: 'first' });
    } else if (shot.firstFrame.path) {
      images.unshift({ path: shot.firstFrame.path, role: 'first' });
    }
  }
  if (shot.lastFrame && shot.lastFrame.path) {
    images.push({ path: shot.lastFrame.path, role: 'last' });
  }
  return images;
}

/** 执行单个镜头；prevShotRec 为分镜顺序上的上一个主轨镜头记录（接力用） */
async function runShot(job, shot, prevShotRec = null) {
  const { jobDir, state } = job;
  const clipsDir = path.join(jobDir, 'clips');
  const workDir = path.join(jobDir, 'work');
  jobs.recordShot(state, shot.id, { status: 'running', route: shot.route, pid: process.pid, error: null, message: null });
  jobs.saveState(jobDir, state);

  try {
    if (shot.route === 'frontend') {
      const isOverlay = !!shot.overlayOn;
      const base = state.shots[shot.overlayOn] || {};
      // 叠层时长默认跟随底片
      const durationMs = shot.duration > 0 ? Math.round(shot.duration * 1000) : Math.round((base.probe && base.probe.duration || shot.duration) * 1000);
      const outMp4 = path.join(clipsDir, `${shot.id}.mp4`);
      const outWebm = isOverlay ? path.join(clipsDir, `${shot.id}.webm`) : null;
      const r = await renderClip({
        htmlFile: shot.html,
        width: job.storyboard.compose.width || 720,
        height: job.storyboard.compose.height || 1280,
        fps: job.storyboard.compose.fps || 30,
        durationMs,
        outMp4,
        outWebm,
        transparent: isOverlay,
        workDir,
      });
      const probe = await ff.probe(outMp4);
      const rec = jobs.recordShot(state, shot.id, {
        status: 'done',
        clipPath: outMp4,
        overlayFramesDir: isOverlay ? r.framesDir : null,
        overlayWebm: r.webm || null,
        frames: r.totalFrames,
        renderFps: job.storyboard.compose.fps || 30,
        probe,
        meta: { renderer: 'frontend' },
      });
      jobs.saveState(jobDir, state);
      log(jobDir, shot.id, `frontend 完成: ${outMp4} (${r.totalFrames} 帧, ${probe.duration}s)`);
      return rec;
    }

    // 豆包（t2v / i2v）
    const images = shot.route === 'doubao_i2v' ? await resolveShotImages(job, shot, prevShotRec) : [];
    for (const img of images) {
      if (!fs.existsSync(img.path)) throw Object.assign(new Error(`${shot.id}: 输入图片不存在 ${img.path}`), { code: 'IMAGE_NOT_FOUND' });
    }
    let firstInfo = null;
    if (images.length) {
      try { firstInfo = await ff.probe(images[0].path); } catch (_) {}
    }
    const ratio = resolveShotRatio(shot, job.storyboard, firstInfo);

    const result = await doubaoVideo.generateVideo({
      prompt: shot.prompt,
      images: images.map((i) => i.path),
      imageRoles: images.map((i) => i.role),
      ratio,
      duration: shot.duration,
      model: shot.model,
      timeoutMs: Math.max(600000, shot.duration * 120000),
      outputDir: clipsDir,
      baseName: shot.id,
      fileName: `${shot.id}.mp4`,
    });

    if (!result.success) {
      const resumable = !!(result.resumeUrl || (result.meta && result.meta.pageUrl));
      const rec = jobs.recordShot(state, shot.id, {
        status: 'failed',
        error: result.error,
        message: result.message,
        submitted: !!result.submitted,
        resumable,
        resumeUrl: result.resumeUrl || (result.meta && result.meta.pageUrl) || null,
        meta: { settings: result.meta && result.meta.settings, confirmation: result.meta && result.meta.confirmation, wait: result.meta && result.meta.wait, diag: result.diag || (result.meta && result.meta.diag) },
      });
      jobs.saveState(jobDir, state);
      log(jobDir, shot.id, `失败: ${result.error} ${result.message || ''}${rec.resumeUrl ? ' (可用 resume 恢复)' : ''}`);
      return rec;
    }

    const probe = await ff.probe(result.localPaths.videoPath);
    const frames = await extractShotFrames(job, shot.id, result.localPaths.videoPath);
    const rec = jobs.recordShot(state, shot.id, {
      status: 'done',
      shotId: shot.id,
      clipPath: result.localPaths.videoPath,
      resumeUrl: result.resumeUrl,
      videoUrl: result.videoUrl,
      ratio,
      probe,
      frames,
      meta: { options: result.options, prompt: result.prompt, imageRoles: result.imageRoles, confirmation: result.meta && result.meta.confirmation, elapsedMs: result.meta && result.meta.wait && result.meta.wait.elapsedMs },
    });
    jobs.saveState(jobDir, state);
    log(jobDir, shot.id, `完成: ${result.localPaths.videoPath} (${probe.width}x${probe.height}, ${probe.duration}s)`);
    return rec;
  } catch (e) {
    const rec = jobs.recordShot(state, shot.id, { status: 'failed', error: e.code || 'EXCEPTION', message: e.message });
    jobs.saveState(jobDir, state);
    log(jobDir, shot.id, `异常: ${e.message}`);
    return rec;
  }
}

/**
 * 对已完成的片段执行 shot.postprocess 配置的后处理（去水印）。
 * 成功：clipPath 指向 clean 版，原片段存 sourceClipPath，接力帧从 clean 版重抽。
 * 失败：status 保持 done（避免重跑触发重新生成耗额度），错误记 postprocessError，可重试。
 */
async function doPostprocess(job, shot) {
  const { jobDir, state } = job;
  const rec = state.shots[shot.id];
  const srcClip = (rec.sourceClipPath && fs.existsSync(rec.sourceClipPath)) ? rec.sourceClipPath : rec.clipPath;
  jobs.recordShot(state, shot.id, { status: 'running', message: 'postprocess running', pid: process.pid });
  jobs.saveState(jobDir, state);
  try {
    const r = await postprocess.applyPostprocess(job, shot, srcClip, { log: (m) => log(jobDir, shot.id, m) });
    if (!r || !r.outFile || !fs.existsSync(r.outFile)) throw new Error(`后处理未产出 clean 片段 (${r && r.backend})`);
    const probe = await ff.probe(r.outFile).catch(() => rec.probe);
    const frames = await extractShotFrames(job, shot.id, r.outFile).catch(() => rec.frames);
    jobs.recordShot(state, shot.id, {
      status: 'done',
      message: null,
      postprocessError: null,
      clipPath: r.outFile,
      sourceClipPath: srcClip,
      postprocessDone: true,
      postprocess: { backend: r.backend, at: new Date().toISOString() },
      probe,
      frames,
    });
    jobs.saveState(jobDir, state);
    log(jobDir, shot.id, `后处理完成 (${r.backend}): ${r.outFile}`);
    return true;
  } catch (e) {
    jobs.recordShot(state, shot.id, { status: 'done', postprocessError: e.message, message: `后处理失败: ${e.message}` });
    jobs.saveState(jobDir, state);
    log(jobDir, shot.id, `后处理失败: ${e.message}`);
    return false;
  }
}

/**
 * 按分镜顺序执行：主轨镜头按顺序（豆包严格串行），叠层镜头排在其后。
 * only: 只跑指定镜头；force: 只在 only 时生效，忽略其已完成状态强制重跑。
 * 已生成但配置了 postprocess 且未处理的镜头只跑后处理，不重新生成。
 */
async function runJob(jobDirOrJob, { only = null, compose = true, force = false } = {}) {
  const job = typeof jobDirOrJob === 'string' ? jobs.loadJob(jobDirOrJob) : jobDirOrJob;
  const { jobDir, storyboard, state } = job;
  jobs.reconcile(state);
  if (only && force) delete state.shots[only];
  state.status = 'running';
  jobs.saveState(jobDir, state);

  const main = storyboard.shots.filter((s) => !s.overlayOn);
  const overlays = storyboard.shots.filter((s) => s.overlayOn);
  const ordered = [...main, ...overlays];

  let prevRec = null;
  let failed = 0;
  let ran = 0;
  for (const shot of ordered) {
    const isMain = !shot.overlayOn;
    const rec = state.shots[shot.id];
    const generated = !!(rec && rec.status === 'done' && rec.clipPath && fs.existsSync(rec.clipPath));
    const ppPending = generated && !!shot.postprocess && !rec.postprocessDone;
    if (only ? shot.id !== only : (generated && !ppPending)) {
      if (isMain && generated) prevRec = rec;
      continue;
    }
    if (generated && ppPending) {
      ran++;
      if (!(await doPostprocess(job, shot))) { failed++; break; }
      if (isMain) prevRec = state.shots[shot.id];
      continue;
    }
    ran++;
    const r = await runShot(job, shot, prevRec);
    if (r.status === 'done') {
      if (shot.postprocess && !(await doPostprocess(job, shot))) { failed++; break; }
      if (isMain) prevRec = state.shots[shot.id];
    } else {
      failed++;
      break; // 后续镜头可能依赖本镜头的接力帧，停下等待处理
    }
  }

  const allDone = ordered.every((s) => {
    const x = state.shots[s.id];
    return x && x.status === 'done' && x.clipPath && fs.existsSync(x.clipPath);
  });

  if (compose && (only ? allDone : failed === 0)) {
    try {
      await composeJob(job);
    } catch (e) {
      failed++;
      log(jobDir, 'compose', `失败: ${e.message}`);
    }
  }
  state.status = failed ? 'failed' : allDone ? 'done' : 'partial';
  jobs.saveState(jobDir, state);
  return { jobDir, state, failed, ran };
}

/** 合并：主轨镜头顺序拼接；frontend 叠层镜头以 PNG 序列透明叠加到 overlayOn 指定的镜头上 */
async function composeJob(jobDirOrJob) {
  const job = typeof jobDirOrJob === 'string' ? jobs.loadJob(jobDirOrJob) : jobDirOrJob;
  const { jobDir, storyboard, state } = job;
  const mainShots = storyboard.shots.filter((s) => !s.overlayOn);
  const clips = [];
  for (const s of mainShots) {
    const rec = state.shots[s.id];
    if (!rec || rec.status !== 'done' || !rec.clipPath || !fs.existsSync(rec.clipPath)) {
      state.compose = { status: 'failed', error: `镜头 ${s.id} 未完成` };
      jobs.saveState(jobDir, state);
      throw new Error(`无法合成：镜头 ${s.id} 未完成`);
    }
    clips.push(rec.clipPath);
  }

  state.compose = { status: 'running' };
  jobs.saveState(jobDir, state);
  try {
    const workDir = path.join(jobDir, 'work');
    const parts = [];
    for (let i = 0; i < clips.length; i++) {
      const base = clips[i];
      let current = base;
      // 叠到本镜头上的所有叠层（PNG 序列，alpha 可靠；本机 libvpx 编码 webm 会丢 alpha）
      const ovs = storyboard.shots.filter((s) => s.overlayOn === mainShots[i].id && state.shots[s.id] && state.shots[s.id].status === 'done');
      for (const ov of ovs) {
        const orec = state.shots[ov.id];
        const src = (orec.overlayFramesDir && fs.existsSync(path.join(orec.overlayFramesDir, 'frame-000000.png'))) ? orec.overlayFramesDir : orec.overlayWebm;
        if (!src || !fs.existsSync(src)) continue;
        const next = path.join(workDir, `${mainShots[i].id}+${ov.id}.mp4`);
        await ff.overlayClip(current, src, next, { fps: orec.renderFps || storyboard.compose.fps || 30 });
        current = next;
      }
      parts.push(current);
    }

    const outFile = path.join(jobDir, 'final.mp4');
    const merged = await ff.mergeClips(parts, outFile, workDir, {
      width: storyboard.compose.width,
      height: storyboard.compose.height,
      fps: storyboard.compose.fps,
    });
    const probe = await ff.probe(outFile);
    const sheet = await ff.contactSheet(outFile, path.join(jobDir, 'final-sheet.jpg'), { cols: 4, rows: 2, tileWidth: 270 }).catch(() => null);
    state.compose = { status: 'done', output: outFile, target: merged.target, probe, sheet };
    state.status = 'done';
    jobs.saveState(jobDir, state);
    log(jobDir, 'compose', `完成: ${outFile} (${probe.duration}s ${probe.width}x${probe.height}@${probe.fps})`);
    return { output: outFile, probe, target: merged.target, sheet };
  } catch (e) {
    state.compose = { status: 'failed', error: e.message };
    jobs.saveState(jobDir, state);
    throw e;
  }
}

/** 超时/中断的豆包镜头：用 resumeUrl 继续等待并下载，不重新生成 */
async function resumeShot(jobDirOrJob, shotId) {
  const job = typeof jobDirOrJob === 'string' ? jobs.loadJob(jobDirOrJob) : jobDirOrJob;
  const { jobDir, state, storyboard } = job;
  const shot = storyboard.shots.find((s) => s.id === shotId);
  if (!shot) throw new Error(`shot 不存在: ${shotId}`);
  const rec = state.shots[shotId];
  if (!rec || !rec.resumeUrl) throw new Error(`${shotId}: 没有 resumeUrl（只有已提交过的镜头可恢复）`);
  jobs.recordShot(state, shotId, { status: 'running', pid: process.pid });
  jobs.saveState(jobDir, state);
  const result = await doubaoVideo.resumeVideo(rec.resumeUrl, {
    outputDir: path.join(jobDir, 'clips'),
    baseName: shotId,
    fileName: `${shotId}.mp4`,
    prompt: rec.meta && rec.meta.prompt,
    timeoutMs: Math.max(600000, shot.duration * 120000),
  });
  if (result.success) {
    const probe = await ff.probe(result.localPaths.videoPath);
    const frames = await extractShotFrames(job, shotId, result.localPaths.videoPath);
    jobs.recordShot(state, shotId, { status: 'done', shotId, clipPath: result.localPaths.videoPath, resumeUrl: result.resumeUrl, probe, frames, meta: { ...(rec.meta || {}), resumed: true } });
    jobs.saveState(jobDir, state);
    if (shot.postprocess) await doPostprocess(job, shot);
  } else {
    jobs.recordShot(state, shotId, { status: 'failed', error: result.error, message: result.message, resumeUrl: result.resumeUrl || rec.resumeUrl });
  }
  jobs.saveState(jobDir, state);
  return result;
}

module.exports = { runJob, runShot, composeJob, resumeShot, doPostprocess, resolveShotImages, extractShotFrames };
