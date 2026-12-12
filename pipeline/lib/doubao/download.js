'use strict';
/**
 * 豆包产物下载：用页面上下文带 Cookie 下载视频/图片/封面到任务目录。
 */
const fs = require('fs');
const path = require('path');
const { ensureDir, slugify, timestampForName } = require('../env');

async function saveUrlToFile(page, url, destPath) {
  ensureDir(path.dirname(destPath));
  let buf = null;
  if (page) {
    try {
      const res = await page.request.get(url, { timeout: 180000 });
      if (res.ok()) buf = await res.body();
    } catch (_) { /* 走 fetch 兜底 */ }
  }
  if (!buf) {
    const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; video-pipeline)' } });
    if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}: ${url.slice(0, 100)}`);
    buf = Buffer.from(await res.arrayBuffer());
  }
  if (!buf || buf.length < 16) throw new Error(`下载内容为空: ${url.slice(0, 100)}`);
  fs.writeFileSync(destPath, buf);
  return destPath;
}

function extFromUrl(url) {
  try {
    const u = new URL(url);
    const base = path.basename(u.pathname.split('?')[0] || '');
    const m = base.match(/\.(jpe?g|png|gif|webp|mp4|webm|mov)(\b|$)/i);
    if (m) return '.' + m[1].toLowerCase().replace('jpeg', 'jpg');
  } catch (_) {}
  return null;
}

/**
 * 下载视频 + 封面。
 * fileName 给定时视频按该文件名精确保存（后缀由链接决定，默认 .mp4）；否则 <baseName>_<时间戳>。
 */
async function downloadVideoAssets(page, { videoUrl, thumbnailUrl, downloadUrl, outputDir, baseName, fileName }) {
  ensureDir(outputDir);
  const out = {};
  const primary = downloadUrl || videoUrl;
  if (primary) {
    let stem;
    if (fileName) stem = String(fileName).replace(/\.[a-z0-9]{2,5}$/i, '');
    else stem = `${slugify(baseName || 'clip')}_${timestampForName()}`;
    const ext = extFromUrl(primary) || '.mp4';
    out.videoPath = await saveUrlToFile(page, primary, path.join(outputDir, stem + ext));
    out.bytes = fs.statSync(out.videoPath).size;
  }
  if (thumbnailUrl && thumbnailUrl !== primary) {
    const ext = extFromUrl(thumbnailUrl) || '.jpg';
    const stem = path.basename(out.videoPath, path.extname(out.videoPath));
    try {
      out.thumbnailPath = await saveUrlToFile(page, thumbnailUrl, path.join(outputDir, `${stem}_thumb${ext}`));
    } catch (_) {}
  }
  return out;
}

/** 下载图片列表，命名为 <baseName>_<时间戳>_<序号>.<ext> */
async function downloadImages(page, imageUrls, outputDir, baseName) {
  ensureDir(outputDir);
  const slug = slugify(baseName || 'image');
  const ts = timestampForName();
  const paths = [];
  for (let i = 0; i < imageUrls.length; i++) {
    const ext = extFromUrl(imageUrls[i]) || '.png';
    const dest = path.join(outputDir, `${slug}_${ts}_${i + 1}${ext}`);
    paths.push(await saveUrlToFile(page, imageUrls[i], dest));
  }
  return paths;
}

module.exports = { saveUrlToFile, downloadVideoAssets, downloadImages };
