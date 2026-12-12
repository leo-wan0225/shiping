'use strict';
/**
 * 豆包 Chrome 会话管理：确保调试模式 Chrome(9222) 运行、连接 CDP、检查登录。
 */
const { spawn } = require('child_process');
const { chromium } = require('playwright-core');
const { CDP_URL, CHROME_EXE, CHROME_PROFILE_DIR } = require('../env');

const DOUBAO_CHAT_URL = 'https://www.doubao.com/chat/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdpReady() {
  try {
    const res = await fetch(CDP_URL + '/json/version', { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch (_) {
    return false;
  }
}

function launchChrome() {
  const args = [
    '--remote-debugging-port=9222',
    `--user-data-dir=${CHROME_PROFILE_DIR}`,
    '--profile-directory=Default',
    '--no-first-run',
    '--no-default-browser-check',
    DOUBAO_CHAT_URL,
  ];
  const child = spawn(CHROME_EXE, args, { detached: true, stdio: 'ignore' });
  child.unref();
}

/** 确保 Chrome 调试实例运行；返回是否是「本次新启动」（首次需人工登录时用） */
async function ensureChromeRunning({ waitMs = 15000 } = {}) {
  if (await cdpReady()) return false;
  launchChrome();
  const deadline = Date.now() + waitMs + 10000;
  while (Date.now() < deadline) {
    await sleep(2000);
    if (await cdpReady()) return true;
  }
  throw new Error(`Chrome CDP(${CDP_URL}) 未就绪：请确认 Chrome 已启动且豆包已登录`);
}

async function connect() {
  await ensureChromeRunning();
  return chromium.connectOverCDP(CDP_URL);
}

/** 登录检测：登录按钮可见=未登录 */
async function checkLogin(page) {
  return page.evaluate(() => {
    const loginBtn = document.querySelector('.login-btn-head, button.login-btn, [class*="login-btn"]');
    if (loginBtn && loginBtn.offsetParent !== null) return false;
    const userArea = document.querySelector('[class*="user-avatar"], [class*="avatar"], [class*="user-info"]');
    if (userArea && userArea.offsetParent !== null) return true;
    return document.cookie.length > 100;
  });
}

/** 连接并返回 { browser, ctx, page }（page 为新开标签，用完由调用方关闭） */
async function openDoubaoPage({ timeoutMs = 30000 } = {}) {
  const browser = await connect();
  const ctx = browser.contexts()[0];
  if (!ctx) throw new Error('Chrome CDP 已连接但无浏览器上下文');
  const page = await ctx.newPage();
  page.setDefaultTimeout(timeoutMs);
  await page.goto(DOUBAO_CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(3000);
  const loggedIn = await checkLogin(page);
  if (!loggedIn) {
    await page.close().catch(() => {});
    await browser.close().catch(() => {});
    const err = new Error('豆包未登录：请在调试 Chrome（user-data-dir=tools/chrome-profile）中登录后重试');
    err.code = 'NOT_LOGGED_IN';
    throw err;
  }
  return { browser, ctx, page };
}

module.exports = { ensureChromeRunning, launchChrome, connect, checkLogin, openDoubaoPage, DOUBAO_CHAT_URL, sleep };
