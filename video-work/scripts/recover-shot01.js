'use strict';
/**
 * 恢复懒加载会话页里「已生成好了」的视频：
 * 打开会话 → 多策略提取视频地址（video标签/下载按钮/网络嗅探）→ 下载 → 回写 state 为 done。
 * 用法: node recover-shot01.js <chatUrl> <jobDir>
 */
const path = require('path');
const { openDoubaoPage } = require('D:/ideaspace/shiping/pipeline/lib/doubao/chrome.js');
const { downloadVideoAssets } = require('D:/ideaspace/shiping/pipeline/lib/doubao/download.js');
const jobs = require('D:/ideaspace/shiping/pipeline/lib/jobs.js');
const ff = require('D:/ideaspace/shiping/pipeline/lib/ffmpeg.js');
const runner = require('D:/ideaspace/shiping/pipeline/lib/runner.js');

const CHAT_URL = process.argv[2];
const JOB_DIR = process.argv[3];
const SHOT_ID = process.argv[4] || 'shot-01';

async function extractState(page) {
  return page.evaluate(() => {
    const inSidebar = (el) => !!el.closest('aside,nav,[class*="sidebar"],[class*="history"],[class*="conversation-list"],[class*="session-list"]');
    const visible = (el) => { if (!el || !el.offsetParent) return false; const r = el.getBoundingClientRect(); return r.width > 10 && r.height > 10; };
    const http = (u) => typeof u === 'string' && /^(https?:)?\/\//.test(u);
    const res = { videos: [], downloads: [], readyText: false };
    for (const v of document.querySelectorAll('video')) {
      if (inSidebar(v)) continue;
      const cands = [v.currentSrc, v.src, v.getAttribute('data-src'), ...[...v.querySelectorAll('source')].map((s) => s.src)];
      res.videos.push({ src: cands.find(http) || cands.find(Boolean) || null, visible: visible(v), paused: v.paused });
    }
    for (const el of document.querySelectorAll('a, button, [role="button"]')) {
      if (inSidebar(el) || !visible(el)) continue;
      const t = (el.innerText || '').trim();
      const href = el.href || el.getAttribute('data-url') || el.getAttribute('data-download-url') || '';
      if (/^下载$|下载视频|保存本地/.test(t) && http(href)) res.downloads.push(href);
    }
    const tail = (document.body.innerText || '').slice(-1500);
    res.readyText = /你的视频生成好了|视频生成好了/.test(tail);
    return res;
  });
}

async function main() {
  if (!CHAT_URL || !JOB_DIR) {
    console.log(JSON.stringify({ success: false, error: 'USAGE: node recover-shot01.js <chatUrl> <jobDir> [shotId]' }));
    process.exit(1);
  }
  const { browser, page } = await openDoubaoPage();
  const found = [];
  try {
    const sniff = (u) => {
      try {
        const s = String(u);
        if (/\.mp4(\?|$)|mime=video|\/video\/|vod|imagex.*video/i.test(s) && !/thumb|poster|cover/i.test(s)) found.push(s);
      } catch (_) {}
    };
    page.on('response', (r) => sniff(r.url()));
    page.on('request', (r) => sniff(r.url()));

    await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(4000);
    // 会话内容可能是懒渲染：先滚到底，等几轮直到出现就绪文案或 video
    let st = { videos: [], downloads: [], readyText: false };
    for (let i = 0; i < 8; i++) {
      await page.evaluate(() => {
        try { window.scrollTo(0, document.body.scrollHeight); } catch (_) {}
        for (const el of document.querySelectorAll('*')) {
          const cs = getComputedStyle(el);
          if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 20) el.scrollTop = el.scrollHeight;
        }
      }).catch(() => {});
      await page.waitForTimeout(2500);
      st = await extractState(page);
      if (st.readyText || st.videos.length) break;
    }
    // 触发懒加载：点击可见 video 或其容器（播放按钮）
    const vid = page.locator('video').filter({ hasNot: page.locator('aside video') }).last();
    if (await vid.count()) {
      await vid.click({ force: true }).catch(() => {});
      await page.waitForTimeout(6000);
      st = await extractState(page);
    }
    // 再兜底：找消息卡片里的播放按钮（三角形）点一下
    if (!st.videos.some((v) => v.src && /^https?/.test(v.src))) {
      const playBtn = page.locator('[class*="play"], [aria-label*="播放"], [class*="cover"]').last();
      if (await playBtn.count()) {
        await playBtn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(6000);
        st = await extractState(page);
      }
    }
    await page.waitForTimeout(3000);

    const httpSrc = (st.videos.map((v) => v.src).filter(Boolean).find((s) => /^https?:/.test(s))) || null;
    const videoUrl = httpSrc || st.downloads[0] || found.find((u) => /\.mp4(\?|$)/i.test(u)) || found[found.length - 1] || null;

    if (!videoUrl) {
      const diag = await page.evaluate(() => ({
        url: location.href,
        title: document.title,
        tail: (document.body.innerText || '').slice(-700),
        videoTags: document.querySelectorAll('video').length,
        canvases: document.querySelectorAll('canvas').length,
      })).catch((e) => ({ error: e.message }));
      console.log(JSON.stringify({ success: false, error: 'VIDEO_URL_NOT_FOUND', pageState: st, diag, sniffed: found.slice(-8) }));
      process.exit(2);
    }

    const outputDir = path.join(JOB_DIR, 'clips');
    const assets = await downloadVideoAssets(page, {
      videoUrl,
      thumbnailUrl: null,
      downloadUrl: null,
      outputDir,
      baseName: SHOT_ID,
      fileName: `${SHOT_ID}.mp4`,
    });

    // 回写 state：done + probe + 帧
    const job = jobs.loadJob(JOB_DIR);
    const clipPath = assets.videoPath;
    const probe = await ff.probe(clipPath);
    const frames = await runner.extractShotFrames(job, SHOT_ID, clipPath);
    jobs.recordShot(job.state, SHOT_ID, {
      status: 'done', shotId: SHOT_ID, clipPath,
      resumeUrl: page.url(), probe, frames, meta: { resumed: true, recovered: true },
    });
    job.state.status = 'partial';
    jobs.saveState(JOB_DIR, job.state);

    console.log(JSON.stringify({ success: true, videoUrl: videoUrl.slice(0, 120), clipPath, probe, frames, pageState: st, sniffedCount: found.length }));
  } catch (e) {
    console.log(JSON.stringify({ success: false, error: 'EXCEPTION', message: e && e.message, sniffed: found.slice(-5) }));
    process.exit(1);
  } finally {
    await browser.close().catch(() => {});
  }
}

main();
