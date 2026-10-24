const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildCaptureSequenceArgs } = require('../lib/camerascope-capture');

function dashboard() {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [`#${id}`, {
    value: '', textContent: '', checked: false
  }]));
  const requests = [];
  const document = { activeElement: null, querySelector: selector => elements.get(selector), querySelectorAll: () => [] };
  const context = vm.createContext({
    window: {}, document, localStorage: { getItem: () => null },
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      requests.push({ url, body });
      return { ok: true, json: async () => url === '/api/config' ? body : { state: 'running' } };
    }
  });
  const run = code => vm.runInContext(code, context);
  run(app.slice(0, app.lastIndexOf('\nboot().catch')));
  run(`cfg = { frameCount: 90, frameRate: 30, phaseStaggerMs: 0, phones: [
    { id: 'cam-1', ip: 'phone-1' }, { id: 'cam-2', ip: 'phone-2' },
    { id: 'cam-3', ip: 'phone-3', enabled: false }
  ] }; job = { state: 'idle' }; renderCaptureControls();`);
  return { run, document, requests, el: id => elements.get(`#${id}`) };
}

for (const frames of [180, 300]) {
  test(`${frames} edited frames survive status refreshes and reach the capture command`, async () => {
    const { run, el, document, requests } = dashboard();
    document.activeElement = el('frameCountInput');
    el('frameCountInput').value = String(frames);
    run("editFrameCount({ target: $('#frameCountInput') }); renderCaptureControls();");
    document.activeElement = null;
    for (let index = 0; index < 3; index++) run('renderCaptureControls()');
    assert.equal(Number(el('frameCountInput').value), frames);
    assert.equal(el('capturePlanFrames').textContent, frames);
    assert.equal(el('capturePlanExpected').textContent, String(frames * 2));
    assert.match(el('frameCountHint').textContent, new RegExp(`${(frames / 30).toFixed(1)} s at 30 fps`));

    run('renderJob = renderCaptureControls; toast = () => {};');
    await run("run('capture-transfer', true)");
    assert.deepEqual(requests.map(request => request.url), ['/api/config', '/api/run']);
    const saved = requests[0].body;
    assert.equal(saved.frameCount, frames);
    const args = buildCaptureSequenceArgs('cli.py', saved.phones.filter(phone => phone.enabled !== false), saved);
    assert.equal(args[args.indexOf('--frame-count') + 1], String(frames));
  });
}

test('clearing and slowly retyping frame count is not interrupted by polling', () => {
  const { run, el, document } = dashboard();
  document.activeElement = el('frameCountInput');
  for (const value of ['', '1', '18', '180']) {
    el('frameCountInput').value = value;
    run("editFrameCount({ target: $('#frameCountInput') }); renderCaptureControls();");
    assert.equal(el('frameCountInput').value, value);
  }
  document.activeElement = null;
  run('renderCaptureControls()');
  assert.equal(Number(el('frameCountInput').value), 180);
  run('cfg.frameRate = 15; renderFrameCount()');
  assert.match(el('frameCountHint').textContent, /12\.0 s at 15 fps/);
});
