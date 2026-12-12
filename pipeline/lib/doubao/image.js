'use strict';
/**
 * 豆包图片生成驱动（2026-12 新版入口）：
 * 首页点「图片生成」技能（模型 Seedream 5.5，控件「自动比例 · 保留背景」）。
 * 支持参考图（input[type=file]）用于图生图 / 首帧素材生成。
 */
const path = require('path');
const { openDoubaoPage } = require('./chrome');
const { downloadImages } = require('./download');
const { ensureDir } = require('../env');

const IMAGE_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4'];

async function selectImageMode(page) {
  const skillBtn = page.locator('button[data-component-type="skill-item"]').filter({ hasText: '图片生成' }).first();
  await skillBtn.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
  if (!(await skillBtn.isVisible().catch(() => false))) return false;
  await skillBtn.click();
  await page.waitForTimeout(800);
  return page.evaluate(() => {
    const body = document.body.innerText || '';
    return body.includes('图片生成') && (!!document.querySelector('[data-placeholder*="描述你想要的图片"]') || body.includes('Seedream'));
  }).catch(() => false);
}

/** 比例设置：best effort——控件文本「自动比例 · 保留背景」；菜单结构未完全实测，失败不阻塞 */
async function applyImageRatio(page, ratio) {
  if (!ratio || ratio === '自动' || !IMAGE_RATIOS.includes(ratio)) return { ok: true, skipped: true };
  const settings = page.locator('button').filter({ hasText: /比例/ }).first();
  if (!(await settings.isVisible().catch(() => false))) return { ok: false, reason: 'RATIO_BUTTON_NOT_FOUND' };
  await settings.click();
  await page.waitForTimeout(600);
  const menu = page.locator('[role="menu"]').last();
  if (!(await menu.isVisible().catch(() => false))) {
    await page.keyboard.press('Escape').catch(() => {});
    return { ok: false, reason: 'RATIO_MENU_NOT_FOUND' };
  }
  const escaped = ratio.replace(/[:]/g, '\\:');
  const btn = menu.locator('button, [role="menuitem"], [role="option"]').filter({ hasText: new RegExp(`^\\s*${escaped}\\s*$|${escaped}`) }).first();
  let clicked = false;
  if (await btn.isVisible().catch(() => false)) {
    await btn.click();
    clicked = true;
    await page.waitForTimeout(500);
  }
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(300);
  return { ok: clicked, ratio };
}

async function fillInput(page, text) {
  for (const sel of ['[contenteditable="true"][class*="editor"]', 'div[contenteditable="true"]', '[contenteditable="true"]']) {
    try {
      const el = page.locator(sel).first();
      if (await el.isVisible().catch(() => false)) {
        await el.click();
        await page.waitForTimeout(300);
        await page.keyboard.press('Control+A');
        await page.keyboard.press('Delete');
        await page.waitForTimeout(100);
        await page.keyboard.type(text, { delay: 5 });
        await page.waitForTimeout(300);
        return true;
      }
    } catch (_) { /* 下一个 */ }
  }
  return false;
}

async function clickSubmit(page) {
  const beforeUrl = page.url();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(2000);
  const triggered = await page.evaluate((prev) => {
    const loading = document.querySelectorAll('[class*="loading"], [class*="generating"]').length > 0;
    const ed = document.querySelector('div[contenteditable="true"]');
    const cleared = !ed || !(ed.innerText || '').trim();
    return loading || cleared || location.href !== prev;
  }, beforeUrl).catch(() => true);
  if (triggered) return true;
  for (const sel of ['button[aria-label*="发送"]', 'button[type="submit"]']) {
    const btn = page.locator(sel).first();
    const visible = await btn.isVisible().catch(() => false);
    const disabled = await btn.isDisabled().catch(() => true);
    if (visible && !disabled) {
      await btn.click();
      await page.waitForTimeout(1200);
      return true;
    }
  }
  return false;
}

async function waitForImagesDone(page, timeout = 180000) {
  try {
    await page.waitForFunction(
      () => {
        const onThread = /\/chat\/\d+|\/thread\//.test(window.location.pathname || '');
        const loadingSelectors = ['[class*="loading"]', '[class*="generating"]', '[class*="progress"]', '[class*="skeleton"]'];
        let isGenerating = false;
        for (const sel of loadingSelectors) {
          for (const el of document.querySelectorAll(sel)) {
            if (el.offsetParent !== null && el.offsetWidth > 0) { isGenerating = true; break; }
          }
          if (isGenerating) break;
        }
        const imgs = [...document.querySelectorAll('img')].filter((img) => {
          const src = img.src || img.getAttribute('data-src') || '';
          const big = (img.naturalWidth || img.width || 0) >= 256;
          return src.startsWith('http') && big && !/avatar|icon|logo|emoji|profile/i.test(src);
        });
        return !isGenerating && imgs.length > 0 && onThread;
      },
      { timeout, polling: 4000 }
    );
    await page.waitForTimeout(1500);
    return { done: true, reason: 'stable' };
  } catch (_) {
    return { done: false, reason: 'timeout' };
  }
}

async function extractImageUrls(page) {
  return page.evaluate(() => {
    // 最新 AI 消息气泡中的大图优先
    const messages = [...document.querySelectorAll('[class*="message"], [class*="chat-item"], [class*="response"]')];
    for (let i = messages.length - 1; i >= 0; i--) {
      const imgs = [...messages[i].querySelectorAll('img')];
      const urls = imgs
        .map((img) => img.src || img.getAttribute('data-src') || img.getAttribute('data-original') || '')
        .filter((src) => src.startsWith('http') && !/avatar|icon|logo|emoji|profile/i.test(src))
        .filter((src) => {
          const img = imgs.find((x) => (x.src || '') === src);
          return img ? (img.naturalWidth || img.width || 0) >= 256 : true;
        });
      if (urls.length) return [...new Set(urls)];
    }
    // 兜底：页面里所有 CDN 大图
    const all = [...document.querySelectorAll('img')]
      .map((img) => ({ src: img.src || '', w: img.naturalWidth || img.width || 0 }))
      .filter((x) => x.src.startsWith('http') && x.w >= 256 && !/avatar|icon|logo|emoji|profile/i.test(x.src))
      .map((x) => x.src);
    return [...new Set(all)];
  });
}

/**
 * 生成图片。
 * @param {object} opts prompt, ratio, count(仅用于结果核对), referenceImage(本地路径|null), timeoutMs, outputDir, baseName
 */
async function generateImage(opts = {}) {
  const {
    prompt,
    ratio = '自动',
    referenceImage = null,
    timeoutMs = 180000,
    outputDir,
    baseName = 'image',
  } = opts;
  if (!prompt || !String(prompt).trim()) return { success: false, error: 'MISSING_PROMPT' };
  ensureDir(outputDir);

  let browser = null;
  let page = null;
  try {
    ({ browser, page } = await openDoubaoPage());
    const modeOk = await selectImageMode(page);
    if (!modeOk) return { success: false, error: 'IMAGE_MODE_NOT_FOUND', message: '未找到「图片生成」入口' };

    if (referenceImage) {
      const input = page.locator('input[type=file]').first();
      if (!(await input.count())) return { success: false, error: 'UPLOAD_INPUT_NOT_FOUND' };
      await input.setInputFiles([referenceImage]);
      await page.waitForFunction(
        () => document.querySelectorAll('[class*="thumb-card"]').length >= 1,
        { timeout: 30000, polling: 1000 }
      ).catch(() => {});
      await page.waitForTimeout(800);
    }

    const ratioResult = await applyImageRatio(page, ratio);

    const inputOk = await fillInput(page, String(prompt).trim());
    if (!inputOk) return { success: false, error: 'INPUT_NOT_FOUND', message: '未找到输入框' };
    const submitted = await clickSubmit(page);
    if (!submitted) return { success: false, error: 'SUBMIT_FAILED', message: '未能提交' };

    const { done, reason } = await waitForImagesDone(page, timeoutMs);
    const pageUrl = page.url();
    const imageUrls = await extractImageUrls(page);
    if (!imageUrls.length) {
      const pageTextTail = await page.evaluate(() => (document.body.innerText || '').slice(-600)).catch(() => '');
      return {
        success: false,
        error: done ? 'IMAGE_URL_NOT_FOUND' : 'IMAGE_TIMEOUT',
        message: done ? '已生成但未提取到图片地址' : '等待图片生成超时（可用 resumeUrl 重试提取）',
        resumeUrl: pageUrl,
        meta: { pageUrl, pageTextTail, reason },
      };
    }
    const take = Number(opts.count) > 0 ? Math.min(Number(opts.count), imageUrls.length) : imageUrls.length;
    const localPaths = await downloadImages(page, imageUrls.slice(0, take), outputDir, baseName);
    return {
      success: true,
      prompt: String(prompt).trim(),
      options: { ratio, outputDir, referenceImage: referenceImage || null },
      imageUrls: imageUrls.slice(0, take),
      localPaths,
      resumeUrl: pageUrl,
      meta: { generationDone: done, doneReason: reason, pageUrl, ratioApplied: ratioResult },
    };
  } catch (e) {
    if (e && e.code === 'NOT_LOGGED_IN') return { success: false, error: 'NOT_LOGGED_IN', message: e.message };
    return { success: false, error: 'EXCEPTION', message: e.message };
  } finally {
    if (page) await page.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
}

module.exports = { generateImage, selectImageMode, applyImageRatio, IMAGE_RATIOS };
