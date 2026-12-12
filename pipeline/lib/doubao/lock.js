'use strict';
/**
 * 豆包串行锁：调试 Chrome(9222) 同一时刻只能跑一个生成任务，
 * 并行提交会互相抢输入框、重复消耗额度。锁文件带 pid 与心跳，进程死掉后可被接管。
 */
const fs = require('fs');
const path = require('path');
const { TMP_DIR } = require('../env');

const LOCK_FILE = path.join(TMP_DIR, 'doubao.lock');
const STALE_MS = 10 * 60 * 1000; // 心跳超过 10 分钟没更新视为死锁

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function read() {
  try { return JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')); } catch (_) { return null; }
}

function write(info) {
  fs.writeFileSync(LOCK_FILE, JSON.stringify({ ...info, pid: process.pid, at: Date.now() }), 'utf8');
}

/** 拿不到锁返回 { ok:false, owner }，拿到返回 { ok:true } */
function acquireDoubaoLock(owner = 'unknown') {
  const cur = read();
  if (cur && cur.pid !== process.pid) {
    const fresh = Date.now() - (cur.at || 0) < STALE_MS;
    if (fresh && alive(cur.pid)) return { ok: false, owner: cur };
    write({ owner, stoleFrom: cur });
    return { ok: true };
  }
  write({ owner });
  return { ok: true };
}

/** 长任务期间定期调用，防止被当成死锁 */
function touchDoubaoLock() {
  const cur = read();
  if (cur && cur.pid === process.pid) write({ owner: cur.owner });
}

function releaseDoubaoLock() {
  const cur = read();
  if (cur && cur.pid === process.pid) {
    try { fs.unlinkSync(LOCK_FILE); } catch (_) {}
  }
}

module.exports = { acquireDoubaoLock, touchDoubaoLock, releaseDoubaoLock, LOCK_FILE };
