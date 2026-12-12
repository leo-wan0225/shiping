'use strict';
/** 最小复现：定位 callTool 校验崩溃的字段（InMemory 传输，单进程） */
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { z } = require('zod');

const which = process.argv[2] || 'full';
const server = new McpServer({ name: 'mini', version: '0.0.1' });

const shapes = {
  simple: { msg: z.string() },
  union: {
    firstFrame: z.union([
      z.object({ from: z.literal('prev'), frame: z.enum(['last', 'first']).default('last') }),
      z.object({ path: z.string() }),
    ]).optional(),
  },
  arrayDefault: {
    images: z.array(z.object({ path: z.string(), role: z.enum(['first', 'last', 'ref']).default('ref') })).optional(),
  },
  objOptional: {
    defaults: z.object({ duration: z.number().optional(), model: z.string().optional() }).optional(),
  },
  full: {
    storyboard: z.object({
      name: z.string(),
      defaults: z.object({ duration: z.number().optional(), model: z.string().optional() }).optional(),
      shots: z.array(z.object({
        id: z.string(),
        route: z.enum(['doubao_t2v', 'doubao_i2v', 'frontend']),
        duration: z.number().optional(),
        images: z.array(z.object({ path: z.string(), role: z.enum(['first', 'last', 'ref']).default('ref') })).optional(),
        firstFrame: z.union([
          z.object({ from: z.literal('prev'), frame: z.enum(['last', 'first']).default('last') }),
          z.object({ path: z.string() }),
        ]).optional(),
        html: z.string().optional(),
        overlayOn: z.string().optional(),
      })).min(1),
    }),
  },
};

server.registerTool('echo', { description: 'echo', inputSchema: shapes[which] }, async (args) => ({ content: [{ type: 'text', text: 'ok' }] }));

const payload = which === 'simple'
  ? { msg: 'hi' }
  : which === 'union'
    ? { firstFrame: { from: 'prev' } }
    : which === 'arrayDefault'
      ? { images: [{ path: 'x.png' }] }
      : which === 'objOptional'
        ? { defaults: { duration: 4 } }
        : {
            storyboard: {
              name: 't',
              shots: [{ id: 's1', route: 'doubao_i2v', duration: 4, images: [{ path: 'x.png' }], firstFrame: { from: 'prev' } }],
            },
          };

(async () => {
  const client = new Client({ name: 'mini-client', version: '0.0.1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  server.onerror = (e) => { console.error('SERVER-ERROR:', e.message || e); };
  await Promise.all([server.connect(st), client.connect(ct)]);
  const args = JSON.parse(JSON.stringify(payload));
  try {
    const r = await client.callTool({ name: 'echo', arguments: args });
    console.log(which, '=> OK', r.content[0].text);
  } catch (e) {
    console.log(which, '=> FAIL', (e.message || '').slice(0, 120));
  }
  await client.close();
  process.exit(0);
})();
