'use strict';
/**
 * 恢复超时的豆包图片生成：打开原会话页，等生成完成，提取并下载图片。
 * 用法: node resume-image.js <chatUrl> <outputDir> [baseName] [timeoutMs]
 */
const { openDoubaoPage } = require('D:/ideaspace/shiping/pipeline/lib/doubao/chrome.js');
const { downloadImages } = require('D:/ideaspace/shiping/pipeline/lib/doubao/download.js');

async function main() {
  const [chatUrl, outputDir, baseName = 'ff', timeoutMs = 300000] = process.argv.slice(2);
  if (!chatUrl || !outputDir) {
    console.log(JSON.stringify({ success: false, error: 'USAGE: node resume-image.js <chatUrl> <outputDir> [baseName] [timeoutMs]' }));
    process.exit(1);
  }
  const { browser, page } = await openDoubaoPage();
  try {
    await page.goto(chatUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2000);

    let done = false;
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
            return src.startsWith('http') && big
              && !/avatar|icon|logo|emoji|profile/i.test(src)
              && !/doubao\/chat\/static\/image\//.test(src);
          });
          return !isGenerating && imgs.length > 0 && onThread;
        },
        { timeout: Number(timeoutMs), polling: 4000 }
      );
      done = true;
    } catch (_) { /* 超时则尽力提取 */ }

    await page.waitForTimeout(1500);
    const urls = await page.evaluate(() => {
      const BAD = /avatar|icon|logo|emoji|profile|doubao\/chat\/static\/image\//i;
      const out = [];
      const messages = [...document.querySelectorAll('[class*="message"], [class*="chat-item"], [class*="response"]')];
      for (let i = messages.length - 1; i >= 0; i--) {
        const imgs = [...messages[i].querySelectorAll('img')];
        const found = imgs
          .map((img) => img.src || img.getAttribute('data-src') || img.getAttribute('data-original') || '')
          .filter((src) => src.startsWith('http') && !BAD.test(src));
        if (found.length) { out.push(...found); break; }
      }
      if (!out.length) {
        for (const img of document.querySelectorAll('img')) {
          const src = img.src || img.getAttribute('data-original') || '';
          const big = (img.naturalWidth || img.width || 0) >= 256;
          if (src.startsWith('http') && big && !BAD.test(src)) out.push(src);
        }
      }
      return [...new Set(out)];
    });

    if (!urls.length) {
      console.log(JSON.stringify({ success: false, error: 'IMAGE_URL_NOT_FOUND', done, pageUrl: page.url() }));
      process.exit(2);
    }
    const localPaths = await downloadImages(page, urls, outputDir, baseName);
    console.log(JSON.stringify({ success: true, done, urls, localPaths }));
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((e) => {
  console.log(JSON.stringify({ success: false, error: 'EXCEPTION', message: e && e.message }));
  process.exit(1);
});
