'use strict';
/**
 * 前端渲染器：HTML/CSS/JS 动画 → 逐帧截图 → MP4（或透明 WebM 叠层）。
 *
 * 确定性动画契约（模板需满足其一）：
 * 1. 首选：页面暴露 window.__seek(tMs) —— 同步把画面渲染到第 t 毫秒（无时钟注入，最稳）。
 * 2. 兜底：rAF 虚拟时钟 —— 模板未定义 __seek 时注入；requestAnimationFrame/performance.now/
 *    Date.now 被虚拟化，逐帧 window.__advance(delta)。仅支持 JS 驱动动画；
 *    CSS animation/transition 不受虚拟时钟控制，模板应避免（用 JS 更新 style 代替）。
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');
const { CHROME_EXE, ensureDir } = require('../env');
const ff = require('../ffmpeg');

const VIRTUAL_CLOCK = `
(() => {
  let vNow = 0;
  const rafCbs = new Map();
  let rafId = 1;
  window.__rafNative = window.requestAnimationFrame.bind(window);
  performance.now = () => vNow;
  Date.now = () => vNow;
  window.requestAnimationFrame = (cb) => { const id = rafId++; rafCbs.set(id, cb); return id; };
  window.cancelAnimationFrame = (id) => { rafCbs.delete(id); };
  window.__advance = (ms) => {
    vNow += ms;
    const cbs = [...rafCbs.values()];
    rafCbs.clear();
    for (const cb of cbs) { try { cb(vNow); } catch (_) {} }
  };
  Object.defineProperty(window, '__vNow', { get: () => vNow });
})();
`;

async function renderClip(opts = {}) {
  const {
    htmlFile,
    width = 720,
    height = 1280,
    fps = 30,
    durationMs = 4000,
    outMp4,
    outWebm = null,
    transparent = false,
    workDir,
  } = opts;
  if (!htmlFile) throw new Error('renderClip 需要 htmlFile');
  if (!fs.existsSync(htmlFile)) throw new Error(`htmlFile 不存在: ${htmlFile}`);
  ensureDir(workDir);
  const framesDir = path.join(workDir, `frames-${path.basename(htmlFile, '.html').slice(0, 30)}-${Date.now()}`);
  ensureDir(framesDir);

  const browser = await chromium.launch({
    executablePath: CHROME_EXE,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--force-device-scale-factor=1',
      '--hide-scrollbars',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      `--window-size=${width},${height}`,
    ],
  });
  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    const url = 'file:///' + String(htmlFile).replace(/\\/g, '/');
    await page.goto(url, { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(400);

    let hasSeek = await page.evaluate(() => typeof window.__seek === 'function');
    if (!hasSeek) {
      await page.addInitScript(VIRTUAL_CLOCK);
      await page.reload({ waitUntil: 'load', timeout: 30000 });
      await page.waitForTimeout(400);
      hasSeek = false; // 虚拟时钟模式
    }

    const totalFrames = Math.max(1, Math.round((durationMs / 1000) * fps));
    const stepMs = 1000 / fps;

    for (let i = 0; i < totalFrames; i++) {
      const tMs = Math.round(i * stepMs);
      if (hasSeek) {
        await page.evaluate((t) => window.__seek(t), tMs);
      } else {
        await page.evaluate((t) => window.__advance(t - (window.__vNow || 0)), tMs);
      }
      // 等两次真实渲染刷新（seek 模式 rAF 未被劫持；advance 模式用注入时保存的原生 rAF）
      await page.evaluate((seekMode) => new Promise((res) => {
        const raf = seekMode ? window.requestAnimationFrame.bind(window) : window.__rafNative;
        raf(() => raf(res));
      }), hasSeek);
      const framePath = path.join(framesDir, `frame-${String(i).padStart(6, '0')}.png`);
      await page.screenshot({ path: framePath, omitBackground: transparent });
    }
    await page.close();
  } finally {
    await browser.close().catch(() => {});
  }

  const results = {};
  if (outMp4) results.mp4 = await ff.framesToMp4(framesDir, outMp4, { fps, width, height });
  if (outWebm && transparent) results.webm = await ff.framesToTransparentWebm(framesDir, outWebm, { fps });
  results.framesDir = framesDir;
  results.totalFrames = fs.readdirSync(framesDir).filter((f) => f.endsWith('.png')).length;
  return results;
}

module.exports = { renderClip };
