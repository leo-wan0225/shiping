'use strict';
/** 复刻 mcp-server.js 的 validate_storyboard inputSchema，进程内 safeParseAsync 定位 */
const { z } = require('zod');

const shotShape = {
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/),
  route: z.enum(['doubao_t2v', 'doubao_i2v', 'frontend']),
  prompt: z.string().max(2000).optional(),
  duration: z.number().min(1).max(15).optional(),
  ratio: z.string().optional(),
  model: z.string().optional(),
  images: z.array(z.object({ path: z.string(), role: z.enum(['first', 'last', 'ref']).default('ref') })).optional(),
  firstFrame: z.union([
    z.object({ from: z.literal('prev'), frame: z.enum(['last', 'first']).default('last') }),
    z.object({ path: z.string() }),
  ]).optional(),
  lastFrame: z.object({ path: z.string() }).optional(),
  html: z.string().optional(),
  overlayOn: z.string().optional(),
  postprocess: z.object({
    backend: z.enum(['delogo', 'inpaint']).default('delogo'),
    regions: z.array(z.object({
      x: z.number().min(0).max(100),
      y: z.number().min(0).max(100),
      w: z.number().min(0).max(100),
      h: z.number().min(0).max(100),
      from: z.number().min(0).optional(),
      to: z.number().min(0).optional(),
    })).max(4).default([]),
    maskPath: z.string().optional(),
    model: z.string().optional(),
  }).optional(),
};

const sbShape = z.object({
  name: z.string(), brief: z.string().optional(), ratio: z.string().optional(),
  defaults: z.object({ duration: z.number().optional(), model: z.string().optional() }).optional(),
  compose: z.object({ width: z.number().optional(), height: z.number().optional(), fps: z.number().optional() }).optional(),
  shots: z.array(z.object(shotShape)).min(1),
});

const sb = {
  name: 'smoke-test', brief: '冒烟测试', ratio: '9:16',
  shots: [
    { id: 'shot-01', route: 'doubao_i2v', prompt: '测试镜头', duration: 4, images: [{ path: 'x.png', role: 'first' }] },
    { id: 'shot-02', route: 'doubao_t2v', prompt: '测试镜头2', duration: 4 },
    { id: 'ov', route: 'frontend', html: 'x.html', duration: 4, overlayOn: 'shot-01' },
  ],
};

(async () => {
  const passed = JSON.parse(JSON.stringify(sb));
  try {
    const r = await sbShape.safeParseAsync(passed);
    console.log('safeParseAsync OK:', r.success);
  } catch (e) {
    console.log('safeParseAsync FAIL:', e.message.slice(0, 200));
    console.log(e.stack.split('\n').slice(0, 6).join('\n'));
  }
  try {
    const r2 = sbShape.safeParse(passed);
    console.log('safeParse OK:', r2.success, r2.success ? '' : JSON.stringify(r2.error.issues).slice(0, 200));
  } catch (e) {
    console.log('safeParse FAIL:', e.message.slice(0, 200));
  }
})();
