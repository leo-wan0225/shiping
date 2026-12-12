'use strict';
/** MCP stdio 冒烟测试：列出工具 + 调用 validate_storyboard / plan_job / extract_frame */
const path = require('path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

(async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(__dirname, '..', 'mcp-server.js')],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'smoke', version: '0.0.1' });
  await client.connect(transport);
  const tools = await client.listTools();
  console.log('tools:', tools.tools.map((t) => t.name).join(', '));

  const sb = {
    name: 'smoke-test',
    brief: '冒烟测试',
    ratio: '9:16',
    shots: [
      { id: 'shot-01', route: 'doubao_i2v', prompt: '测试镜头', duration: 4, images: [{ path: 'D:/ideaspace/shiping/tools/tmp/inspect-i2v/test-frame.png', role: 'first' }] },
      { id: 'shot-02', route: 'doubao_t2v', prompt: '测试镜头2', duration: 4 },
      { id: 'ov', route: 'frontend', html: 'D:/ideaspace/shiping/tools/tmp/render-test/template.html', duration: 4, overlayOn: 'shot-01' },
    ],
  };
  const v = await client.callTool({ name: 'validate_storyboard', arguments: { storyboard: sb } });
  console.log('validate:', v.content[0].text.slice(0, 400));

  const p = await client.callTool({ name: 'plan_job', arguments: { storyboard: sb } });
  const plan = JSON.parse(p.content[0].text);
  console.log('plan:', JSON.stringify({ success: plan.success, jobDir: plan.jobDir, quota: plan.quota && plan.quota.totalMultiplier, requiredImages: plan.requiredImages }));

  if (plan.success) {
    const ef = await client.callTool({
      name: 'extract_frame',
      arguments: { videoPath: 'D:/ideaspace/shiping/video-work/edit-smoke-20261206-1400-src/doubao-video_smoke_panda_9x16_4s.mp4', frame: 'last', outPath: path.join(plan.jobDir, 'frames', 'smoke-tail.png') },
    });
    console.log('extract_frame:', ef.content[0].text.slice(0, 200));

    const st = await client.callTool({ name: 'job_status', arguments: { jobDir: plan.jobDir } });
    const status = JSON.parse(st.content[0].text);
    console.log('job_status:', JSON.stringify({ success: status.success, pendingShots: status.pendingShots }));
    console.log('JOB_DIR=' + plan.jobDir);
  }

  await client.close();
  process.exit(0);
})().catch((e) => { console.error('SMOKE FAIL', e); process.exit(1); });
