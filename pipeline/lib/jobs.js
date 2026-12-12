'use strict';
/**
 * 任务状态：job 目录 + state.json，支持断点续跑。
 * job 目录结构：
 *   <job>/
 *     storyboard.json     分镜脚本（输入）
 *     state.json          运行状态（每个 shot 的进度与产物）
 *     clips/              各镜头成片
 *     frames/             尾帧/首帧接力帧
 *     work/               归一化等中间文件
 *     logs/               逐镜头日志
 */
const fs = require('fs');
const path = require('path');
const { newJobDir, ensureDir } = require('./env');

function initState(storyboard) {
  return {
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'created', // created | running | done | failed
    compose: { status: 'pending', output: null, target: null, error: null },
    shots: {},
  };
}

function createJob(storyboard, jobDir = null) {
  const dir = jobDir || newJobDir(storyboard.name || 'video');
  ensureDir(path.join(dir, 'clips'));
  ensureDir(path.join(dir, 'frames'));
  ensureDir(path.join(dir, 'work'));
  ensureDir(path.join(dir, 'logs'));
  const sbPath = path.join(dir, 'storyboard.json');
  fs.writeFileSync(sbPath, JSON.stringify(storyboard, null, 2), 'utf8');
  const state = initState(storyboard);
  saveState(dir, state);
  return { jobDir: dir, storyboardPath: sbPath, state };
}

function loadJob(jobDir) {
  const sbPath = path.join(jobDir, 'storyboard.json');
  const stPath = path.join(jobDir, 'state.json');
  if (!fs.existsSync(sbPath)) throw new Error(`任务缺少 storyboard.json: ${jobDir}`);
  const storyboard = JSON.parse(fs.readFileSync(sbPath, 'utf8'));
  const state = fs.existsSync(stPath)
    ? JSON.parse(fs.readFileSync(stPath, 'utf8'))
    : initState(storyboard);
  return { jobDir, storyboard, state, storyboardPath: sbPath, statePath: stPath };
}

function saveState(jobDir, state) {
  state.updatedAt = new Date().toISOString();
  const stPath = path.join(jobDir, 'state.json');
  const tmp = stPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, stPath);
  return stPath;
}

/** 记录一个 shot 的结果（成功或失败），返回更新后的 shot 记录 */
function recordShot(state, shotId, patch) {
  const prev = state.shots[shotId] || {};
  const next = { ...prev, ...patch, updatedAt: new Date().toISOString() };
  state.shots[shotId] = next;
  return next;
}

/** 待跑的 shot 列表（按分镜顺序） */
function pendingShots(storyboard, state) {
  const ids = (storyboard.shots || []).map((s) => s.id);
  return ids.filter((id) => {
    const rec = state.shots[id];
    return !rec || rec.status !== 'done' || !rec.clipPath;
  });
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * 对账：标记为 running/background 的镜头，如果其工作进程已不在，说明上次运行中断，
 * 改记为 failed（已提交过的保留 resumeUrl，可恢复），避免状态永远卡在 running。
 */
function reconcile(state) {
  const fixed = [];
  for (const [id, rec] of Object.entries(state.shots || {})) {
    if (!rec || (rec.status !== 'running' && rec.status !== 'background')) continue;
    if (rec.pid && rec.pid !== process.pid && !pidAlive(rec.pid)) {
      rec.status = 'failed';
      rec.error = 'PROCESS_EXITED';
      rec.message = '工作进程已退出，镜头未完成' + (rec.resumeUrl ? '（已提交过，可用 resume_shot 恢复）' : '');
      rec.updatedAt = new Date().toISOString();
      fixed.push(id);
    }
  }
  if ((state.status === 'running') && fixed.length) state.status = 'failed';
  return fixed;
}

module.exports = { createJob, loadJob, saveState, recordShot, pendingShots, initState, reconcile, pidAlive };
