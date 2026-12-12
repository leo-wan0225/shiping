'use strict';
/**
 * 豆包视频生成驱动：文生视频 + 图生视频（参考图 / 首帧 / 首尾帧）。
 *
 * 界面事实（2026-12 实测）：
 * - 入口：chat/ 输入框下方「视频生成」技能；输入区有隐藏 input[type=file]（jpg/png/webp/apng，可多选、追加式）。
 * - 附件卡片 [data-testid="attachment-image-card"]，上传中带 thumb-loading-mask + role=progressbar，
 *   完成后只剩缩略图与删除按钮。没有「首帧/尾帧/参考图」开关 → 图像角色只能写进提示词。
 * - 上传耗时随网络波动（1MB PNG 实测 3s~12s+），必须等 mask 消失再继续，否则发送会被吞掉或排队。
 * - 严禁点击缩略图本体（会切回普通对话模式）。
 * - 模型：Seedance 2.5 / 2.5 Flash / 2.0 / 2.0 Fast / 2.0 Mini（默认 Mini；前三个为高消耗档，菜单带「升级」标）。
 * - 比例：自动/3:4/4:3/9:16/16:9/1:1/21:9；时长滑块 4~15s 逐秒（slider value 0..11 = 4s..15s）。
 * - 提交后出现「视频生成参数确认」卡：点确认按钮或回复「确认，开始生成视频」。
 * - 结果路由 /chat/<id>；MP4 地址在 <video> 上；下载需带 Cookie（page.request）。
 */
const path = require('path');
const fs = require('fs');
const { connect, checkLogin, DOUBAO_CHAT_URL, sleep } = require('./chrome');
const { downloadVideoAssets } = require('./download');
const { acquireDoubaoLock, touchDoubaoLock, releaseDoubaoLock } = require('./lock');
const { ensureDir } = require('../env');

const VIDEO_RATIOS = ['自动', '3:4', '4:3', '9:16', '16:9', '1:1', '21:9'];
const MODELS = ['Seedance 2.5', 'Seedance 2.5 Flash', 'Seedance 2.0', 'Seedance 2.0 Fast', 'Seedance 2.0 Mini'];
const DEFAULT_MODEL = 'Seedance 2.0 Mini';
const VERBOSE = () => process.env.DOUBAO_VERBOSE === '1' || process.env.DOUBAO_VERBOSE === 'true';
const vlog = (msg) => { if (VERBOSE()) process.stderr.write(`[doubao] ${msg}\n`); };

const FAIL_RE = /(视频)?生成失败|生成出错|额度[^。]{0,8}(已用完|不足|耗尽|用尽)|(免费|今日)[^。]{0,12}(次数|额度)[^。]{0,10}(已用完|用尽|用完)|审核(不通过|未通过)|图片(上传|加载)失败/;

function normalizeModelName(model) {
  const want = String(model || '').toLowerCase().replace(/\s+/g, '');
  return MODELS.find((x) => x.toLowerCase().replace(/\s+/g, '') === want) || null;
}

/** 输入框是 ProseMirror：换行会被 keyboard.type 当成 Enter 直接发送，一律压成空格 */
function sanitizePrompt(text) {
  return String(text || '')
    .replace(/[\u200b\ufeff]/g, '')
    .replace(/\r\n?|\n/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** 按角色把上传图片写进提示词（豆包界面无首尾帧开关） */
function composeImageRolePrompt(prompt, roles = []) {
  if (!roles.length) return prompt;
  const first = [];
  const last = [];
  const refs = [];
  roles.forEach((r, i) => {
    const n = i + 1;
    if (r === 'first') first.push(n);
    else if (r === 'last') last.push(n);
    else refs.push(n);
  });
  const parts = [];
  if (first.length) parts.push(`第${first[0]}张图片是视频的首帧，视频从这张画面开始运动`);
  if (last.length) parts.push(`第${last[0]}张图片是视频的尾帧，视频最终停在这张画面`);
  if (refs.length) parts.push(`第${refs.join('、')}张图片是参考图，保持其中主体形象与风格一致`);
  return `【画面衔接】${parts.join('；')}。${prompt}`;
}

const inPage = {
  isVideoMode: () => {
    const body = document.body.innerText || '';
    return body.includes('模型 Seedance') || !!document.querySelector('[data-placeholder*="描述你想要的视频"]');
  },
  thumbState: () => [...document.querySelectorAll('[data-testid="attachment-image-card"]')].map((c) => ({
    alt: (c.querySelector('img') || {}).alt || '',
    uploading: !!c.querySelector('[class*="thumb-loading-mask"], [role="progressbar"]'),
    progress: (c.querySelector('[role="progressbar"]') || { getAttribute: () => null }).getAttribute('aria-valuenow'),
  })),
  sendState: () => {
    const btn = document.querySelector('button[aria-label="发送"]');
    if (!btn) return { found: false };
    const r = btn.getBoundingClientRect();
    return { found: true, visible: r.width > 0 && r.height > 0, disabled: btn.disabled || btn.getAttribute('aria-disabled') === 'true' };
  },
  sentState: ({ prevUrl, tok }) => {
    const ed = document.querySelector('div[contenteditable="true"]');
    const edText = ed ? (ed.innerText || '') : '';
    const norm = (s) => (s || '').replace(/\s+/g, ' ');
    const occ = (s) => (tok ? norm(s).split(tok).length - 1 : 0);
    const outside = occ(document.body.innerText) - occ(edText);
    const urlChanged = location.href !== prevUrl && /\/chat\/(local_)?\d+/.test(location.pathname || '');
    return urlChanged || (outside >= 1 && !edText.trim());
  },
  confirmationState: () => {
    const area = document.querySelector('[data-container-name="conversation-message-area"]') || document.body;
    const text = (area.innerText || '').replace(/\s+/g, ' ');
    const hasConfirm = /视频生成参数确认|确认后我再开始生成视频/.test(text);
    // 「我将为你生成 / 预计等待」= 确认卡已通过、正在出片；此时绝不能再发确认消息（会触发二次生成）
    const generating = /生成中|正在生成|排队中|视频生成好了|你的视频生成好了|我将为你生成|预计等待/.test(text);
    const confirmButton = [...area.querySelectorAll('button,[role="button"],a')]
      .filter((el) => el.offsetParent !== null)
      .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
      .find((t) => /^(确认|确认生成|开始生成|立即生成)$/.test(t)) || null;
    let confirmText = null;
    if (hasConfirm) {
      // 取包含确认卡的最小可见块
      const blocks = [...area.querySelectorAll('div')].filter((el) => {
        const t = (el.innerText || '');
        return t.includes('视频生成参数确认') && t.includes('确认后我再开始生成视频') && t.length < 3000;
      });
      const best = blocks[blocks.length - 1];
      confirmText = best ? best.innerText.replace(/\n{2,}/g, '\n').trim().slice(0, 1500) : null;
    }
    return { hasConfirm, generating, confirmButton, confirmText };
  },
  generationState: ({ prompt }) => {
    const inSidebar = (el) => !!el.closest('aside,nav,[class*="sidebar"],[class*="history"],[class*="conversation-list"],[class*="session-list"]');
    const visible = (el) => el && el.offsetParent !== null;
    const http = (u) => typeof u === 'string' && u.startsWith('http');
    let videoSrc = null;
    const videos = [...document.querySelectorAll('video')].filter((v) => !inSidebar(v) && visible(v));
    for (const v of videos) {
      const cands = [v.currentSrc, v.src, v.getAttribute('data-src'), ...[...v.querySelectorAll('source')].map((s) => s.src)];
      const u = cands.find(http);
      if (u) videoSrc = u;
    }
    let downloadSrc = null;
    for (const el of document.querySelectorAll('a[download], a[href*=".mp4"], [class*="download"] a')) {
      if (inSidebar(el) || !visible(el)) continue;
      const href = el.href || el.getAttribute('data-url') || '';
      if (http(href)) downloadSrc = href;
    }
    // 匹配失败/进度前先剔除用户自己的提示词（避免提示词里的字样误判）
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    let text = norm(document.body.innerText);
    for (const p of [prompt, (prompt || '').slice(0, 120)]) {
      if (p && p.length >= 12) text = text.split(p).join(' ');
    }
    const tail = text.slice(-1200);
    const fm = tail.match(/(视频)?生成失败|生成出错|额度[^。]{0,8}(已用完|不足|耗尽|用尽)|(免费|今日)[^。]{0,12}(次数|额度)[^。]{0,10}(已用完|用尽|用完)|审核(不通过|未通过)|图片(上传|加载)失败/);
    const pm = tail.match(/(\d{1,3})\s*%/);
    return { videoSrc, downloadSrc, videoCount: videos.length, failText: fm ? fm[0] : null, progress: pm ? Number(pm[1]) : null, readyText: /你的视频生成好了|视频生成好了/.test(tail), tail: tail.slice(-240) };
  },
  videoResult: () => {
    const result = { videoUrl: null, thumbnailUrl: null, downloadUrl: null };
    const inSidebar = (el) => !!el.closest('aside,nav,[class*="sidebar"],[class*="history"],[class*="conversation-list"],[class*="session-list"]');
    const visible = (el) => el && el.offsetParent !== null;
    const http = (u) => typeof u === 'string' && u.startsWith('http');
    for (const v of document.querySelectorAll('video')) {
      if (inSidebar(v) || !visible(v)) continue;
      const cands = [v.currentSrc, v.src, v.getAttribute('data-src'), ...[...v.querySelectorAll('source')].map((s) => s.src)];
      const u = cands.find(http);
      if (u) { result.videoUrl = u; if (http(v.poster)) result.thumbnailUrl = v.poster; }
    }
    if (!result.thumbnailUrl) {
      const thumbs = new Set();
      for (const sel of ['[class*="video"] img', '[class*="cover"] img', '[class*="poster"] img']) {
        for (const el of document.querySelectorAll(sel)) {
          if (inSidebar(el) || !visible(el)) continue;
          const src = el.currentSrc || el.src || '';
          if (http(src) && !/avatar|icon|logo/.test(src) && el.naturalWidth >= 200) thumbs.add(src);
        }
      }
      for (const src of thumbs) result.thumbnailUrl = src;
    }
    for (const el of document.querySelectorAll('a[download][href^="http"], a[href*=".mp4"], [class*="download"] a[href^="http"]')) {
      if (inSidebar(el) || !visible(el)) continue;
      const href = el.href || el.getAttribute('data-url') || '';
      if (http(href)) result.downloadUrl = href;
    }
    return result;
  },
  composerDiag: () => {
    const txt = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const ed = document.querySelector('[contenteditable="true"]');
    const toasts = [...document.querySelectorAll('[role="alert"],[role="status"],[class*="toast"],[class*="Toast"],[class*="notice"]')].filter(vis).map(txt).filter(Boolean).slice(0, 6);
    const cards = [...document.querySelectorAll('[data-testid="attachment-image-card"]')].length;
    const masks = [...document.querySelectorAll('[data-testid="attachment-image-card"] [class*="thumb-loading-mask"], [data-testid="attachment-image-card"] [role="progressbar"]')].length;
    const buttons = [...document.querySelectorAll('button')].filter(vis).map((b) => txt(b).slice(0, 24) || `[${b.getAttribute('aria-label') || ''}]`).filter((t) => t.length > 2).slice(-14);
    return { url: location.href, editorText: ed ? txt(ed).slice(0, 160) : null, send: inPage_send(), toasts, cards, masks, buttons };
    function inPage_send() {
      const btn = document.querySelector('button[aria-label="发送"]');
      return btn ? { found: true, visible: vis(btn), disabled: btn.disabled || btn.getAttribute('aria-disabled') === 'true' } : { found: false };
    }
  },
};

/** 切到「视频生成」技能（已在视频模式则不重复点击） */
async function selectVideoMode(page) {
  if (await page.evaluate(inPage.isVideoMode).catch(() => false)) return true;
  const skillBtn = page.locator('button[data-component-type="skill-item"]').filter({ hasText: '视频生成' }).first();
  await skillBtn.waitFor({ state: 'visible', timeout: 20000 }).catch(() => {});
  if (!(await skillBtn.isVisible().catch(() => false))) return false;
  await skillBtn.click();
  await page.waitForFunction(inPage.isVideoMode, null, { timeout: 20000, polling: 400 }).catch(() => {});
  return page.evaluate(inPage.isVideoMode).catch(() => false);
}

/** 上传参考图并等到全部上传完成（mask 消失） */
async function attachImages(page, imagePaths, { timeoutMs = 180000 } = {}) {
  await page.waitForSelector('input[type=file]', { state: 'attached', timeout: 20000 });
  const input = page.locator('input[type=file]').first();
  const before = (await page.evaluate(inPage.thumbState)).length;
  await input.setInputFiles(imagePaths);
  const start = Date.now();
  // 1) 缩略图出现
  await page.waitForFunction((n) => document.querySelectorAll('[data-testid="attachment-image-card"]').length >= n, before + imagePaths.length, { timeout: 60000, polling: 300 });
  // 2) 上传完成
  let last = null;
  while (Date.now() - start < timeoutMs) {
    const st = await page.evaluate(inPage.thumbState);
    const mine = st.slice(before, before + imagePaths.length);
    if (mine.length === imagePaths.length && mine.every((c) => !c.uploading)) {
      vlog(`上传完成 ${imagePaths.length} 张，用时 ${Math.round((Date.now() - start) / 1000)}s`);
      await sleep(600);
      return { ok: true, count: st.length, elapsedMs: Date.now() - start };
    }
    const sig = JSON.stringify(mine.map((c) => c.progress));
    if (sig !== last) { vlog(`上传中 ${Math.round((Date.now() - start) / 1000)}s progress=${sig}`); last = sig; }
    await sleep(700);
  }
  throw Object.assign(new Error(`图片上传超时（${Math.round(timeoutMs / 1000)}s）`), { code: 'UPLOAD_TIMEOUT' });
}

async function currentModel(page) {
  const txt = await page.getByRole('button', { name: /模型/ }).first().innerText().catch(() => '');
  const m = txt.replace(/\s+/g, ' ').match(/Seedance [\d.]+(?: Flash| Fast| Mini)?/);
  return m ? normalizeModelName(m[0]) : null;
}

/** 选择模型；已是目标模型则不操作 */
async function selectModel(page, model) {
  const target = normalizeModelName(model);
  if (!target) throw Object.assign(new Error(`未知模型: ${model}（可选: ${MODELS.join(' / ')}）`), { code: 'UNKNOWN_MODEL' });
  const cur = await currentModel(page);
  if (cur === target) return { ok: true, model: target, changed: false };
  const btn = page.getByRole('button', { name: /模型/ }).first();
  await btn.click();
  await page.waitForTimeout(700);
  const menu = page.locator('[role="menu"]').last();
  await menu.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  if (!(await menu.isVisible().catch(() => false))) return { ok: false, reason: 'MODEL_MENU_NOT_FOUND' };
  const items = menu.locator('button, [role="menuitem"], [role="option"]');
  const n = await items.count();
  let clicked = false;
  const seen = [];
  for (let i = 0; i < n; i++) {
    const t = (await items.nth(i).innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    const m = t.match(/^(Seedance [\d.]+(?: Flash| Fast| Mini)?)(?=\s|$|升级|旗舰|快速|日常|进阶)/);
    if (!m) continue;
    seen.push(m[0]);
    if (normalizeModelName(m[0]) === target) {
      await items.nth(i).click();
      clicked = true;
      break;
    }
  }
  await page.waitForTimeout(600);
  if (!(await menu.isVisible().catch(() => false))) { /* 已关闭 */ } else await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(300);
  const now = await currentModel(page);
  return { ok: clicked && now === target, model: target, changed: clicked, seen, now };
}

/** 比例 + 时长（4~15 秒，滑块 value 0..11 = 4s..15s，方向键精确调整） */
async function applyVideoSettings(page, ratio, duration) {
  const requestedRatio = String(ratio || '自动');
  const uiRatio = VIDEO_RATIOS.includes(requestedRatio) ? requestedRatio : '自动';
  const targetSec = Math.min(15, Math.max(4, Math.round(Number(duration) || 10)));
  const targetIdx = targetSec - 4;

  const settings = page.locator('button').filter({ hasText: /\d+s|自动\s*·/ }).first();
  await settings.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  if (!(await settings.isVisible().catch(() => false))) {
    return { ok: false, uiRatio, uiDuration: targetSec, reason: 'SETTINGS_BUTTON_NOT_FOUND' };
  }
  await settings.click();
  await page.waitForTimeout(500);
  let menu = page.locator('[role="menu"]').last();
  if (!(await menu.isVisible().catch(() => false))) {
    return { ok: false, uiRatio, uiDuration: targetSec, reason: 'SETTINGS_MENU_NOT_FOUND' };
  }

  const clickOption = async (label) => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const btn = menu.locator('button').filter({ hasText: new RegExp(`^${escaped}$`) }).first();
    if (!(await btn.isVisible().catch(() => false))) return false;
    await btn.click();
    await page.waitForTimeout(400);
    return true;
  };

  const ratioClicked = uiRatio === '自动' ? true : await clickOption(uiRatio);
  if (!(await page.locator('[role="menu"]').last().isVisible().catch(() => false))) {
    await settings.click().catch(() => {});
    await page.waitForTimeout(300);
  }
  menu = page.locator('[role="menu"]').last();

  let durationSet = false;
  const thumb = menu.locator('[data-slot="slider-thumb"]').first();
  if (await thumb.isVisible().catch(() => false)) {
    await thumb.focus();
    await page.waitForTimeout(200);
    const readVal = async () => parseInt(await thumb.getAttribute('aria-valuenow'), 10);
    let now = await readVal();
    let guard = 0;
    while (now !== targetIdx && guard < 24) {
      await page.keyboard.press(now < targetIdx ? 'ArrowRight' : 'ArrowLeft');
      await page.waitForTimeout(120);
      const next = await readVal();
      if (next === now || Number.isNaN(next)) break;
      now = next;
      guard++;
    }
    durationSet = now === targetIdx;
  }
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(500);
  const settingsText = (await settings.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
  const ratioOk = uiRatio === '自动' ? /自动/.test(settingsText) : settingsText.includes(uiRatio);
  const applied = ratioOk && durationSet && settingsText.includes(`${targetSec}s`);
  return { ok: applied, uiRatio, uiDuration: targetSec, settingsText, ratioClicked, durationSet };
}

/** 填写输入框（contenteditable / ProseMirror） */
async function fillInput(page, text) {
  const value = sanitizePrompt(text);
  const ed = page.locator('div[contenteditable="true"]').first();
  await ed.waitFor({ state: 'visible', timeout: 15000 });
  await ed.click();
  await page.waitForTimeout(200);
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await page.waitForTimeout(100);
  await page.keyboard.type(value, { delay: 4 });
  await page.waitForTimeout(300);
  const typed = await ed.innerText().catch(() => '');
  return { ok: typed.replace(/\s+/g, '').length >= Math.min(value.replace(/\s+/g, '').length, 1), typed: value };
}

/** 等待消息真的发出：会话 URL 变化，或提示词出现在编辑器之外且编辑器已清空 */
async function awaitSent(page, { beforeUrl, token, timeoutMs }) {
  return page.waitForFunction(inPage.sentState, { prevUrl: beforeUrl, tok: token }, { timeout: timeoutMs, polling: 250 })
    .then(() => true)
    .catch(() => false);
}

async function saveDiag(page, outputDir, baseName, label) {
  const diag = await page.evaluate(inPage.composerDiag).catch((e) => ({ error: e.message }));
  if (outputDir) {
    try {
      ensureDir(outputDir);
      await page.screenshot({ path: path.join(outputDir, `${baseName}-${label}.png`) });
      diag.screenshot = path.join(outputDir, `${baseName}-${label}.png`);
    } catch (_) {}
  }
  return diag;
}

/** 上传素材后首闸：「安全确认」授权弹窗会禁用发送按钮，点「确认」放行 */
async function acceptSafetyConfirm(page) {
  try {
    const modal = page.getByText('安全确认', { exact: false }).first();
    if (!(await modal.isVisible().catch(() => false))) return false;
    const okBtn = page.getByRole('button', { name: '确认', exact: true }).first();
    if (!(await okBtn.isVisible().catch(() => false))) return false;
    await okBtn.click().catch(() => {});
    await page.waitForTimeout(1200);
    return true;
  } catch (_) {
    return false;
  }
}

/** 提交输入框内容并确认已发出 */
async function submitPrompt(page, token, { outputDir, baseName } = {}) {
  const beforeUrl = page.url();
  let send = await page.evaluate(inPage.sendState);
  if ((!send.found || !send.visible || send.disabled) && (await acceptSafetyConfirm(page))) {
    send = await page.evaluate(inPage.sendState);
  }
  if (!send.found || !send.visible || send.disabled) {
    return { ok: false, reason: 'SEND_BUTTON_UNAVAILABLE', diag: await saveDiag(page, outputDir, baseName, 'submit-unavailable') };
  }
  await page.keyboard.press('Enter');
  if (await awaitSent(page, { beforeUrl, token, timeoutMs: 5000 })) return { ok: true, via: 'enter' };
  // 兜底：Enter 触发了「安全确认」弹窗而非发送，确认后重发
  if (await acceptSafetyConfirm(page)) {
    const retry = await page.evaluate(inPage.sendState);
    if (!retry.disabled) {
      await page.keyboard.press('Enter');
      if (await awaitSent(page, { beforeUrl, token, timeoutMs: 15000 })) return { ok: true, via: 'enter-after-safety' };
      const btnS = page.locator('button[aria-label="发送"]').first();
      if (await btnS.isVisible().catch(() => false) && !(await btnS.isDisabled().catch(() => true))) {
        await btnS.click().catch(() => {});
        if (await awaitSent(page, { beforeUrl, token, timeoutMs: 15000 })) return { ok: true, via: 'button-after-safety' };
      }
    }
  }
  // 兜底：显式点发送按钮
  const btn = page.locator('button[aria-label="发送"]').first();
  if (await btn.isVisible().catch(() => false) && !(await btn.isDisabled().catch(() => true))) {
    await btn.click().catch(() => {});
    if (await awaitSent(page, { beforeUrl, token, timeoutMs: 6000 })) return { ok: true, via: 'button' };
  }
  return { ok: false, reason: 'NOT_SENT', diag: await saveDiag(page, outputDir, baseName, 'submit-failed') };
}

async function confirmVideoGeneration(page, timeout, { outputDir, baseName } = {}) {
  const start = Date.now();
  let card = null;
  while (Date.now() - start < timeout) {
    const state = await page.evaluate(inPage.confirmationState).catch(() => null);
    if (!state) { await sleep(2000); continue; }
    if (state.confirmText) card = state.confirmText;
    if (state.generating) return { confirmed: true, reason: 'already_generating', card };
    if (state.confirmButton) {
      const btn = page.getByRole('button', { name: state.confirmButton, exact: true }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click();
        await sleep(1500);
        return { confirmed: true, reason: 'button', card };
      }
    }
    if (state.hasConfirm) {
      const filled = await fillInput(page, '确认，开始生成视频');
      if (!filled.ok) return { confirmed: false, reason: 'input_not_found', card };
      const sub = await submitPrompt(page, '确认，开始生成视频', { outputDir, baseName });
      if (!sub.ok) return { confirmed: false, reason: `submit_failed:${sub.reason}`, card, diag: sub.diag };
      return { confirmed: true, reason: `chat:${sub.via}`, card };
    }
    await sleep(2500);
  }
  return { confirmed: false, reason: 'no_confirmation_prompt', card };
}

/** 成片卡片在视口外时不会挂 src：滚到底并把最后一个 video 拉进视口（必要时点一下） */
async function revealVideo(page, { click = false } = {}) {
  await page.evaluate((doClick) => {
    try { window.scrollTo(0, document.body.scrollHeight); } catch (_) {}
    for (const el of document.querySelectorAll('*')) {
      if (el.scrollHeight <= el.clientHeight + 20) continue;
      const cs = getComputedStyle(el);
      if (cs.overflowY === 'auto' || cs.overflowY === 'scroll') el.scrollTop = el.scrollHeight;
    }
    const vids = [...document.querySelectorAll('video')].filter((v) => !v.closest('aside,nav,[class*="sidebar"]'));
    const v = vids[vids.length - 1];
    if (v) {
      v.scrollIntoView({ block: 'center' });
      if (doClick) { try { v.click(); } catch (_) {} }
    }
  }, click).catch(() => {});
}

/**
 * 取成片地址。豆包的成片卡片先以封面图呈现，<video> 要滚进视口、点一下才挂载：
 * 每轮先取地址，取不到就滚到底，再用真实鼠标点击「你的视频生成好了」之后的封面图，重试若干轮。
 */
async function extractVideoResult(page, { attempts = 8, gapMs = 3000 } = {}) {
  let vr = null;
  for (let i = 0; i < attempts; i++) {
    vr = await page.evaluate(inPage.videoResult).catch(() => null);
    if (vr && (vr.videoUrl || vr.downloadUrl)) return vr;
    await revealVideo(page);
    const box = await page.evaluate(() => {
      const inSidebar = (el) => !!el.closest('aside,nav,[class*="sidebar"],[class*="history"],[class*="conversation-list"],[class*="session-list"]');
      const leaves = [...document.querySelectorAll('*')].filter((el) => el.children.length === 0 && /视频生成好了/.test(el.textContent || ''));
      const marker = leaves[leaves.length - 1];
      if (!marker) return null;
      const imgs = [...document.querySelectorAll('img')].filter((img) => {
        if (inSidebar(img) || img.offsetParent === null) return false;
        if (!(marker.compareDocumentPosition(img) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
        const r = img.getBoundingClientRect();
        return r.width >= 160 && r.height >= 160;
      });
      const img = imgs[imgs.length - 1];
      if (!img) return null;
      img.scrollIntoView({ block: 'center' });
      const r = img.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }).catch(() => null);
    if (box) {
      await sleep(500);
      await page.mouse.click(box.x, box.y).catch(() => {});
    }
    await sleep(gapMs);
  }
  return vr || {};
}

/** 等待视频生成完成：出现可下载视频地址即完成；出现失败文案提前返回；超时返回可恢复信息 */
async function waitForVideoDone(page, timeoutMs, { prompt, pollMs = 10000 } = {}) {
  const start = Date.now();
  let lastLog = 0;
  let lastProgress = null;
  let readyHits = 0;
  const normPrompt = String(prompt || '').replace(/\s+/g, ' ').trim();
  while (Date.now() - start < timeoutMs) {
    touchDoubaoLock();
    const st = await page.evaluate(inPage.generationState, { prompt: normPrompt }).catch(() => null);
    if (st) {
      if (st.failText) return { done: false, reason: 'failed', failText: st.failText, pageTail: st.tail, elapsedMs: Date.now() - start };
      if (st.videoSrc || st.downloadSrc) {
        await sleep(2500); // 等播放器稳定
        const again = await page.evaluate(inPage.generationState, { prompt: normPrompt }).catch(() => st);
        return { done: true, reason: 'video', videoSrc: again.videoSrc || st.videoSrc, downloadSrc: again.downloadSrc || st.downloadSrc, elapsedMs: Date.now() - start };
      }
      if (st.progress != null) lastProgress = st.progress;
      // 豆包已回「你的视频生成好了」但 video 还没挂 src（卡片懒加载）：滚进视口，多次仍无地址则按就绪放行
      if (st.readyText) {
        readyHits += 1;
        await revealVideo(page, { click: readyHits >= 2 });
        if (readyHits >= 4) {
          await sleep(2500);
          return { done: true, reason: 'ready_text', elapsedMs: Date.now() - start };
        }
        await sleep(Math.min(pollMs, 4000));
        continue;
      }
    }
    if (VERBOSE() && Date.now() - lastLog > 60000) {
      lastLog = Date.now();
      vlog(`等待生成 ${Math.round((Date.now() - start) / 1000)}s${lastProgress != null ? ` 进度 ${lastProgress}%` : ''}${st && st.tail ? ` | ${st.tail.slice(-90)}` : ''}`);
    }
    await sleep(pollMs);
  }
  const tail = await page.evaluate(inPage.generationState, { prompt: normPrompt }).catch(() => null);
  return { done: false, reason: 'timeout', lastProgress, pageTail: tail ? tail.tail : null, elapsedMs: Date.now() - start };
}

/** 从已生成会话恢复（不重新消耗额度） */
async function resumeVideo(resumeUrl, { timeoutMs = 1200000, outputDir = null, baseName = 'resumed', fileName = null, prompt = '' } = {}) {
  const lock = acquireDoubaoLock(`resume:${baseName}`);
  if (!lock.ok) return { success: false, error: 'DOUBAO_BUSY', message: `另一个豆包任务正在运行（${lock.owner.owner}，pid ${lock.owner.pid}）` };
  let browser = null;
  let page = null;
  try {
    browser = await connect();
    const ctx = browser.contexts()[0];
    page = await ctx.newPage();
    await page.goto(resumeUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(3000);
    if (!(await checkLogin(page))) return { success: false, error: 'NOT_LOGGED_IN', message: '豆包未登录' };

    // 消息可能已发出但仍在等「视频生成参数确认」卡片，先替用户确认
    const confirm = await confirmVideoGeneration(page, 30000, { outputDir, baseName }).catch(() => null);

    const wait = await waitForVideoDone(page, timeoutMs, { prompt });
    const pageUrl = page.url();
    if (!wait.done) {
      return {
        success: false,
        error: wait.reason === 'failed' ? 'GENERATION_FAILED' : 'VIDEO_TIMEOUT',
        message: wait.reason === 'failed' ? `豆包返回失败：${wait.failText}` : `恢复等待超时（${Math.round(timeoutMs / 1000)}s）`,
        resumeUrl: pageUrl,
        meta: { pageUrl, wait },
      };
    }
    const vr = await extractVideoResult(page);
    if (!vr.videoUrl && !vr.downloadUrl) {
      return { success: false, error: 'VIDEO_URL_NOT_FOUND', message: '页面里没有可下载的视频地址', resumeUrl: pageUrl, meta: { pageUrl } };
    }
    const localPaths = await downloadVideoAssets(page, { ...vr, outputDir, baseName, fileName });
    return { success: true, resumed: true, resumeUrl: pageUrl, ...vr, localPaths, meta: { pageUrl, confirm, wait } };
  } catch (e) {
    return { success: false, error: 'RESUME_FAILED', message: e.message, resumeUrl };
  } finally {
    if (page) await page.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    releaseDoubaoLock();
  }
}

/**
 * 生成一条视频（文生 / 图生统一入口）。
 * @param {object} opts
 *  prompt, images[]（本地路径）, imageRoles[]（'first'|'last'|'ref'，与 images 对齐）,
 *  ratio, duration(4..15), model, timeoutMs, outputDir, baseName, fileName
 */
async function generateVideo(opts = {}) {
  const {
    prompt,
    images = [],
    imageRoles = [],
    ratio = '9:16',
    duration = 10,
    model = DEFAULT_MODEL,
    timeoutMs = 1200000,
    outputDir,
    baseName = 'clip',
    fileName = null,
  } = opts;

  const userPrompt = sanitizePrompt(prompt);
  if (!userPrompt) return { success: false, error: 'MISSING_PROMPT' };
  if (!outputDir) return { success: false, error: 'MISSING_OUTPUT_DIR' };
  for (const img of images) {
    if (!fs.existsSync(img)) return { success: false, error: 'IMAGE_NOT_FOUND', message: `输入图片不存在: ${img}` };
  }
  const roles = images.length ? (imageRoles.length ? imageRoles : images.map(() => 'ref')) : [];
  if (images.length !== roles.length) return { success: false, error: 'IMAGE_ROLE_MISMATCH', message: 'images 与 imageRoles 数量不一致' };
  const targetModel = normalizeModelName(model);
  if (!targetModel) return { success: false, error: 'UNKNOWN_MODEL', message: `未知模型: ${model}` };
  ensureDir(outputDir);

  const lock = acquireDoubaoLock(`${baseName}`);
  if (!lock.ok) return { success: false, error: 'DOUBAO_BUSY', message: `另一个豆包任务正在运行（${lock.owner.owner}，pid ${lock.owner.pid}）` };

  const fullPrompt = composeImageRolePrompt(userPrompt, roles);
  const token = fullPrompt.slice(0, 16);
  let browser = null;
  let page = null;
  let resumeUrl = null;
  try {
    browser = await connect();
    const ctx = browser.contexts()[0];
    page = await ctx.newPage();
    await page.goto(DOUBAO_CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(2500);
    if (!(await checkLogin(page))) return { success: false, error: 'NOT_LOGGED_IN', message: '豆包未登录：请在调试 Chrome 中登录后重试' };

    if (!(await selectVideoMode(page))) return { success: false, error: 'VIDEO_MODE_NOT_FOUND', message: '未找到「视频生成」入口' };

    let upload = null;
    if (images.length) {
      upload = await attachImages(page, images);
      touchDoubaoLock();
    }

    const settings = await applyVideoSettings(page, ratio, duration);
    if (!settings.ok) {
      const diag = await saveDiag(page, outputDir, baseName, 'settings-failed');
      return { success: false, error: 'VIDEO_SETTINGS_FAILED', message: `未能设置比例/时长（${settings.reason || settings.settingsText}）`, settings, diag };
    }

    const modelResult = await selectModel(page, targetModel);
    if (!modelResult.ok) {
      const diag = await saveDiag(page, outputDir, baseName, 'model-failed');
      return { success: false, error: 'MODEL_SELECT_FAILED', message: `未能选择模型 ${targetModel}（当前 ${modelResult.now || modelResult.reason}）`, modelResult, diag };
    }
    touchDoubaoLock();

    const filled = await fillInput(page, fullPrompt);
    if (!filled.ok) {
      const diag = await saveDiag(page, outputDir, baseName, 'input-failed');
      return { success: false, error: 'INPUT_NOT_FOUND', message: '提示词未能写入输入框', diag };
    }

    // —— 提交（从此刻起可能已消耗额度，后续失败都带 resumeUrl 供恢复，不要重新生成）——
    const sub = await submitPrompt(page, token, { outputDir, baseName });
    if (!sub.ok) {
      return { success: false, error: 'SUBMIT_FAILED', message: `提示词未能发出（${sub.reason}）`, submitted: false, settings, modelResult, upload, diag: sub.diag };
    }
    vlog(`已提交（${sub.via}）`);
    resumeUrl = page.url();

    const confirmation = await confirmVideoGeneration(page, Math.min(60000, timeoutMs), { outputDir, baseName });
    vlog(`确认: ${confirmation.reason}`);
    resumeUrl = page.url();

    const wait = await waitForVideoDone(page, timeoutMs, { prompt: fullPrompt });
    const pageUrl = page.url();
    resumeUrl = pageUrl;
    if (!wait.done) {
      const diag = await saveDiag(page, outputDir, baseName, wait.reason === 'failed' ? 'generation-failed' : 'generation-timeout');
      return {
        success: false,
        error: wait.reason === 'failed' ? 'GENERATION_FAILED' : 'VIDEO_TIMEOUT',
        message: wait.reason === 'failed' ? `豆包返回失败：${wait.failText}` : `等待生成超时（${Math.round(timeoutMs / 1000)}s）。豆包可能仍在生成：稍后用 resumeUrl 恢复下载，不要重新生成`,
        submitted: true,
        resumeUrl: pageUrl,
        meta: { pageUrl, settings, modelResult, upload, confirmation, wait, diag },
      };
    }

    const vr = await extractVideoResult(page);
    if (!vr.videoUrl && !vr.downloadUrl) {
      const diag = await saveDiag(page, outputDir, baseName, 'no-video-url');
      return { success: false, error: 'VIDEO_URL_NOT_FOUND', message: '视频已生成但未提取到地址（可用 resumeUrl 重试提取）', submitted: true, resumeUrl: pageUrl, meta: { pageUrl, confirmation, diag } };
    }
    const localPaths = await downloadVideoAssets(page, { ...vr, outputDir, baseName, fileName });
    return {
      success: true,
      prompt: fullPrompt,
      images,
      imageRoles: roles,
      options: { ratio: settings.uiRatio, duration: settings.uiDuration, model: modelResult.model, outputDir },
      ...vr,
      localPaths,
      resumeUrl: pageUrl,
      meta: { pageUrl, settings, modelResult, upload, confirmation, wait },
    };
  } catch (e) {
    const diag = page ? await saveDiag(page, outputDir, baseName, 'exception') : null;
    if (e && e.code === 'UPLOAD_TIMEOUT') return { success: false, error: 'UPLOAD_TIMEOUT', message: e.message, submitted: false, diag };
    return { success: false, error: 'EXCEPTION', message: e.message, submitted: !!resumeUrl, resumeUrl, diag };
  } finally {
    if (page) await page.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    releaseDoubaoLock();
  }
}

module.exports = {
  generateVideo,
  resumeVideo,
  composeImageRolePrompt,
  sanitizePrompt,
  selectVideoMode,
  attachImages,
  selectModel,
  currentModel,
  applyVideoSettings,
  fillInput,
  submitPrompt,
  confirmVideoGeneration,
  waitForVideoDone,
  MODELS,
  DEFAULT_MODEL,
  VIDEO_RATIOS,
  FAIL_RE,
};
