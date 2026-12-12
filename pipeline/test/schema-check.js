'use strict';
const { parseStoryboard, estimateQuota, requiredImages } = require('../lib/schema');
const sb = {
  name: 'smoke-test', brief: '冒烟测试', ratio: '9:16',
  shots: [
    { id: 'shot-01', route: 'doubao_i2v', prompt: '测试镜头', duration: 4, images: [{ path: 'D:/ideaspace/shiping/tools/tmp/inspect-i2v/test-frame.png', role: 'first' }] },
    { id: 'shot-02', route: 'doubao_t2v', prompt: '测试镜头2', duration: 4 },
    { id: 'ov', route: 'frontend', html: 'D:/ideaspace/shiping/tools/tmp/render-test/template.html', duration: 4, overlayOn: 'shot-01' },
  ],
};
try {
  const r = parseStoryboard(sb);
  console.log('OK', JSON.stringify(r.shots.map((s) => s.id)));
  console.log('quota', JSON.stringify(estimateQuota(r)));
  console.log('requiredImages', JSON.stringify(requiredImages(r)));
} catch (e) {
  console.log('FAIL', e.message.slice(0, 300));
  console.log(e.stack.split('\n').slice(0, 8).join('\n'));
}
