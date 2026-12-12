'use strict';
/**
 * 分镜脚本 storyboard.json 的 Schema（zod）。
 * 顶层：
 *   name, brief, ratio, defaults{duration,model}, compose{width,height,fps}, shots[]
 * shot:
 *   id, route: doubao_t2v | doubao_i2v | frontend
 *   prompt（t2v/i2v 必填）
 *   duration 4~15 秒（豆包档）；frontend 秒数任意
 *   model（豆包，默认 Seedance 2.0 Mini）
 *   images: [{ path, role: first|last|ref }]（i2v）
 *   firstFrame: { from: 'prev', frame: 'last'|'first' } 或 { path } —— 接力上一镜画面
 *   lastFrame: { path }
 *   html（frontend 模板路径）；overlayOn: <shotId> 时该 frontend 片段作为透明叠层
 *   postprocess（可选）：去水印后处理 { backend: delogo|inpaint, regions:[{x,y,w,h,from?,to?}], maskPath, model }
 */
const { z } = require('zod');
const path = require('path');
const { safeProjectPath, PROJECT_ROOT } = require('./env');

const imageRole = z.enum(['first', 'last', 'ref']);

const imageRef = z.object({
  path: z.string().min(1, '图片路径必填'),
  role: imageRole.default('ref'),
});

const frameRef = z.union([
  z.object({ from: z.literal('prev'), frame: z.enum(['last', 'first']).default('last') }),
  z.object({ path: z.string().min(1) }),
]);

/** 镜头后处理（去水印）：region 坐标为画面百分比 0~100，from/to 秒（仅 delogo 的时间段限定） */
const postprocessSchema = z.object({
  backend: z.enum(['delogo', 'inpaint']).default('delogo'),
  regions: z.array(z.object({
    x: z.number().min(0).max(100),
    y: z.number().min(0).max(100),
    w: z.number().min(0).max(100),
    h: z.number().min(0).max(100),
    from: z.number().min(0).optional(),
    to: z.number().min(0).optional(),
  })).max(4).default([]),
  maskPath: z.string().optional().nullable().default(null),
  model: z.string().optional(),
}).optional().nullable().default(null);

const shotSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/, 'id 只能含字母数字-_'),
  route: z.enum(['doubao_t2v', 'doubao_i2v', 'frontend']),
  prompt: z.string().max(2000).optional(),
  duration: z.number().min(1).max(15).default(10),
  ratio: z.string().optional(),
  model: z.string().optional(),
  images: z.array(imageRef).max(4).optional().default([]),
  firstFrame: frameRef.optional().nullable().default(null),
  lastFrame: frameRef.optional().nullable().default(null),
  html: z.string().optional(),
  overlayOn: z.string().optional().nullable().default(null),
  postprocess: postprocessSchema,
}).superRefine((s, ctx) => {
  if (s.route === 'frontend') {
    if (!s.html) ctx.addIssue({ code: 'custom', message: 'frontend 镜头需要 html 模板路径' });
  } else {
    if (!s.prompt || !s.prompt.trim()) ctx.addIssue({ code: 'custom', message: `${s.id}: 豆包镜头需要 prompt` });
    if (s.duration < 4 || s.duration > 15) ctx.addIssue({ code: 'custom', message: `${s.id}: 豆包时长仅支持 4~15 秒` });
  }
  if (s.postprocess) {
    const pp = s.postprocess;
    if (!(pp.regions || []).length && !pp.maskPath) {
      ctx.addIssue({ code: 'custom', message: `${s.id}: postprocess 需要 regions 或 maskPath` });
    }
    if (pp.backend === 'delogo' && !(pp.regions || []).length) {
      ctx.addIssue({ code: 'custom', message: `${s.id}: delogo 后端需要 regions` });
    }
    for (const r of pp.regions || []) {
      if (r.from != null && r.to != null && r.to <= r.from) {
        ctx.addIssue({ code: 'custom', message: `${s.id}: postprocess region 的 to 必须大于 from` });
      }
    }
  }
  const roles = (s.images || []).map((i) => i.role);
  const firstCount = roles.filter((r) => r === 'first').length;
  const lastCount = roles.filter((r) => r === 'last').length;
  if (firstCount > 1) ctx.addIssue({ code: 'custom', message: `${s.id}: first 角色图片最多 1 张` });
  if (lastCount > 1) ctx.addIssue({ code: 'custom', message: `${s.id}: last 角色图片最多 1 张` });
});

const storyboardSchema = z.object({
  name: z.string().min(1).max(60),
  brief: z.string().max(2000).default(''),
  ratio: z.string().default('9:16'),
  defaults: z.object({
    duration: z.number().min(4).max(15).default(10),
    model: z.string().default('Seedance 2.0 Mini'),
  }).partial().default({}),
  compose: z.object({
    width: z.number().int().min(64).max(4096).optional(),
    height: z.number().int().min(64).max(4096).optional(),
    fps: z.number().min(1).max(60).optional(),
  }).default({}),
  shots: z.array(shotSchema).min(1).max(10),
}).superRefine((sb, ctx) => {
  const ids = new Set();
  sb.shots.forEach((s, i) => {
    if (ids.has(s.id)) ctx.addIssue({ code: 'custom', message: `shot id 重复: ${s.id}` });
    ids.add(s.id);
    if (s.overlayOn && !sb.shots.some((x) => x.id === s.overlayOn && !x.overlayOn)) {
      ctx.addIssue({ code: 'custom', message: `${s.id}: overlayOn=${s.overlayOn} 不是有效的主轨镜头` });
    }
  });
  if (!sb.shots.some((s) => s.route !== 'frontend' || !s.overlayOn)) {
    ctx.addIssue({ code: 'custom', message: '至少需要一个主轨镜头（非叠层）' });
  }
});

/** 校验并把相对路径解析为项目内绝对路径 */
function parseStoryboard(raw, baseDir = PROJECT_ROOT) {
  const parsed = storyboardSchema.parse(raw);
  for (const shot of parsed.shots) {
    if (shot.html) shot.html = safeProjectPath(shot.html, baseDir);
    for (const img of shot.images || []) img.path = safeProjectPath(img.path, baseDir);
    if (shot.firstFrame && shot.firstFrame.path) shot.firstFrame.path = safeProjectPath(shot.firstFrame.path, baseDir);
    if (shot.lastFrame && shot.lastFrame.path) shot.lastFrame.path = safeProjectPath(shot.lastFrame.path, baseDir);
    if (shot.postprocess && shot.postprocess.maskPath) shot.postprocess.maskPath = safeProjectPath(shot.postprocess.maskPath, baseDir);
  }
  // 应用 defaults（比例留到运行时按首帧图解析）
  for (const shot of parsed.shots) {
    if (shot.route !== 'frontend') {
      if (!shot.model) shot.model = parsed.defaults.model || 'Seedance 2.0 Mini';
    }
  }
  return parsed;
}

const RATIO_WH = { '3:4': [3, 4], '4:3': [4, 3], '9:16': [9, 16], '16:9': [16, 9], '1:1': [1, 1], '21:9': [21, 9] };

/** 按图片宽高挑最接近的豆包比例档（对数距离） */
function pickVideoRatio(width, height) {
  if (!width || !height) return null;
  const a = Math.log(width / height);
  let best = null;
  let bestD = Infinity;
  for (const [name, [w, h]] of Object.entries(RATIO_WH)) {
    const d = Math.abs(Math.log(w / h) - a);
    if (d < bestD) { bestD = d; best = name; }
  }
  return best;
}

/** 镜头最终比例：shot.ratio > storyboard.ratio > 首帧图比例 > 9:16 */
function resolveShotRatio(shot, storyboard, firstImageInfo) {
  if (shot.ratio) return shot.ratio;
  if (storyboard.ratio && storyboard.ratio !== '自动') return storyboard.ratio;
  if (firstImageInfo && firstImageInfo.width) return pickVideoRatio(firstImageInfo.width, firstImageInfo.height) || '9:16';
  return '9:16';
}

/** 图生视频的比例/图片一致性检查，返回警告文案列表 */
function storyboardWarnings(storyboard, imageInfoOf) {
  const warnings = [];
  for (const s of storyboard.shots) {
    if (s.route !== 'doubao_i2v') continue;
    const first = (s.images || []).find((i) => i.role === 'first') || (s.images || [])[0];
    const last = (s.images || []).find((i) => i.role === 'last');
    if (first && last) {
      const a = imageInfoOf(first.path);
      const b = imageInfoOf(last.path);
      if (a && b && Math.abs(Math.log((a.width / a.height) / (b.width / b.height))) > 0.08) {
        warnings.push(`${s.id}: 首帧与尾帧图片比例不一致（${a.width}x${a.height} vs ${b.width}x${b.height}），建议统一`);
      }
    }
    const target = s.ratio || (storyboard.ratio !== '自动' ? storyboard.ratio : null);
    const probeImg = first || last;
    if (target && probeImg) {
      const info = imageInfoOf(probeImg.path);
      if (info && info.width) {
        const near = pickVideoRatio(info.width, info.height);
        if (near && near !== target) {
          warnings.push(`${s.id}: 图片比例接近 ${near}，镜头比例为 ${target}；不一致时豆包会裁切/加边，建议改图或把比例设为 ${near}`);
        }
      }
    }
    if (s.firstFrame && s.firstFrame.from === 'prev') {
      const idx = storyboard.shots.indexOf(s);
      const prev = storyboard.shots.slice(0, idx).reverse().find((x) => !x.overlayOn);
      if (!prev) warnings.push(`${s.id}: firstFrame.from=prev 但前面没有主轨镜头`);
    }
  }
  return warnings;
}

function parseStoryboardFile(file, baseDir) {
  const fs = require('fs');
  const abs = path.isAbsolute(file) ? file : path.resolve(baseDir || process.cwd(), file);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
  // storyboard 内的相对路径一律相对项目根（PROJECT_ROOT），与文档约定一致
  return parseStoryboard(raw, PROJECT_ROOT);
}

/** 额度估算（豆包模型倍率：2.5=5x, 2.5 Flash=2x, 2.0=2x, 其余=1x） */
function estimateQuota(storyboard) {
  const mult = { 'Seedance 2.5': 5, 'Seedance 2.5 Flash': 2, 'Seedance 2.0': 2, 'Seedance 2.0 Fast': 1, 'Seedance 2.0 Mini': 1 };
  const perShot = [];
  let total = 0;
  for (const s of storyboard.shots) {
    if (s.route === 'frontend' || s.overlayOn) continue;
    const m = mult[s.model] || 1;
    total += m;
    perShot.push({ id: s.id, model: s.model, multiplier: m, duration: s.duration });
  }
  return { totalMultiplier: total, shots: perShot, note: '倍率按模型档位估算；Seedance 2.5=5x，2.5 Flash / 2.0=2x，其余 1x' };
}

/** 需要（可能缺失的）输入图片清单，供 agent 向用户索要或用 generate_image 生成 */
function requiredImages(storyboard) {
  const out = [];
  for (const s of storyboard.shots) {
    for (const img of s.images || []) out.push({ shot: s.id, path: img.path, role: img.role });
    if (s.lastFrame && s.lastFrame.path) out.push({ shot: s.id, path: s.lastFrame.path, role: 'last' });
    if (s.firstFrame && s.firstFrame.path) out.push({ shot: s.id, path: s.firstFrame.path, role: 'first' });
  }
  return out;
}

module.exports = {
  storyboardSchema, parseStoryboard, parseStoryboardFile, estimateQuota, requiredImages,
  pickVideoRatio, resolveShotRatio, storyboardWarnings,
};
