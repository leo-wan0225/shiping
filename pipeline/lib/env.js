'use strict';
/**
 * 中央路径与环境约束：所有临时文件、缓存、产物一律留在 D 盘项目内，禁止写 C 盘。
 * 任何入口（CLI / MCP / 子脚本）都应先调用 setupProcessEnv()。
 */
const path = require('path');
const fs = require('fs');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..'); // D:\ideaspace\shiping
const TOOLS_DIR = path.join(PROJECT_ROOT, 'tools');
const TMP_DIR = path.join(TOOLS_DIR, 'tmp');
const CACHE_DIR = path.join(TOOLS_DIR, 'cache');
const WORK_DIR = path.join(PROJECT_ROOT, 'video-work');
const JOBS_DIR = path.join(WORK_DIR, 'jobs');
const RAW_DIR = path.join(WORK_DIR, 'raw');
const FFMPEG_BIN = path.join(TOOLS_DIR, 'ffmpeg', 'bin', 'ffmpeg.exe');
const FFPROBE_BIN = path.join(TOOLS_DIR, 'ffmpeg', 'bin', 'ffprobe.exe');
const CHROME_EXE = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const CHROME_PROFILE_DIR = path.join(TOOLS_DIR, 'chrome-profile');
const PLAYWRIGHT_BROWSERS_PATH = path.join(CACHE_DIR, 'playwright');
const CDP_URL = process.env.DOUBAO_CDP_URL || 'http://127.0.0.1:9222';
// 复用已有 doubao-skills 的 playwright（含 node_modules），避免重复安装
const DOUBAO_SCRIPTS = path.join(PROJECT_ROOT, '.opencode', 'skills', 'doubao-skills', 'scripts');

function assertOnD(p, label) {
  const s = String(p);
  if (!/^[dD]:/.test(path.resolve(s))) {
    throw new Error(`${label || 'path'} 必须位于 D 盘项目内，当前: ${p}`);
  }
}

function setupProcessEnv() {
  for (const d of [
    TMP_DIR,
    CACHE_DIR,
    JOBS_DIR,
    RAW_DIR,
    path.join(CACHE_DIR, 'npm'),
    path.join(TMP_DIR, 'node-compile-cache'),
    path.join(TMP_DIR, 'playwright-artifacts'),
  ]) fs.mkdirSync(d, { recursive: true });

  // 进程级强制：子进程继承，全部落在 D 盘
  process.env.TEMP = TMP_DIR;
  process.env.TMP = TMP_DIR;
  process.env.npm_config_cache = path.join(CACHE_DIR, 'npm');
  process.env.NODE_COMPILE_CACHE = path.join(TMP_DIR, 'node-compile-cache');
  process.env.PLAYWRIGHT_BROWSERS_PATH = PLAYWRIGHT_BROWSERS_PATH;
  process.env.CHROME_USER_DATA_DIR = CHROME_PROFILE_DIR;
  if (!process.env.DOUBAO_OUTPUT_DIR) process.env.DOUBAO_OUTPUT_DIR = RAW_DIR;

  if (!fs.existsSync(FFMPEG_BIN)) throw new Error(`未找到 ffmpeg: ${FFMPEG_BIN}`);
  if (!fs.existsSync(FFPROBE_BIN)) throw new Error(`未找到 ffprobe: ${FFPROBE_BIN}`);
}

function pad2(n) { return String(n).padStart(2, '0'); }

function timestampForName(d = new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function slugify(s, maxLen = 40) {
  const cleaned = String(s || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, maxLen);
  return cleaned || 'job';
}

/** 在 video-work/jobs 下创建本次任务目录（所有产物收敛于此） */
function newJobDir(name) {
  setupProcessEnv();
  const dir = path.join(JOBS_DIR, `${timestampForName()}-${slugify(name)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 把用户/LLM 提供的路径解析为绝对路径，并强制落在项目内（默认允许 PROJECT_ROOT 下任意位置）。
 * baseDir 用于解析相对路径。
 */
function safeProjectPath(p, baseDir = PROJECT_ROOT) {
  if (!p || typeof p !== 'string') throw new Error('路径为空');
  const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(baseDir, p);
  const rel = path.relative(PROJECT_ROOT, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径必须位于项目内 (${PROJECT_ROOT}): ${p}`);
  }
  return abs;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = {
  PROJECT_ROOT, TOOLS_DIR, TMP_DIR, CACHE_DIR, WORK_DIR, JOBS_DIR, RAW_DIR,
  FFMPEG_BIN, FFPROBE_BIN, CHROME_EXE, CHROME_PROFILE_DIR, PLAYWRIGHT_BROWSERS_PATH,
  CDP_URL, DOUBAO_SCRIPTS,
  assertOnD, setupProcessEnv, timestampForName, slugify, newJobDir, safeProjectPath, ensureDir,
};
