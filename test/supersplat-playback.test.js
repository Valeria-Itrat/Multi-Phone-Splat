const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const loadSession = app.slice(app.indexOf('async function loadPlaybackSession('), app.indexOf('async function refreshPlaybackSessions('));

function playbackHarness() {
  const elements = new Map();
  const element = selector => {
    if (!elements.has(selector)) {
      const classes = new Set();
      elements.set(selector, { src: '', value: 100, textContent: '', classList: {
        add: name => classes.add(name),
        remove: name => classes.delete(name),
        contains: name => classes.has(name),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name)
      } });
    }
    return elements.get(selector);
  };
  const legacyLoads = [];
  let data;
  const context = vm.createContext({
    $: element, api: async () => data, playing: true, playbackTimer: 0,
    embeddedSplatViewRequest: 0,
    clearTimeout() {}, viewer: { setDensity() {} }, playbackTime: () => '00:00.000',
    showPlaybackFrame: async index => legacyLoads.push(index)
  });
  vm.runInContext(loadSession, context);
  return { element, legacyLoads, async load(session, frames, demo = false) {
    data = { session, frames, demo };
    await context.loadPlaybackSession(session);
  } };
}

test('official 3DGS opens its Gaussian PLY in SuperSplat with an explicit PLY filename', async () => {
  const harness = playbackHarness();
  const serverContext = vm.createContext({
    path, trainingPreviewCamera: require('../lib/splat-generation').trainingPreviewCamera,
    playbackSessions: () => ({ sessions: [{ session: '3dgs:run-123' }] }),
    dynamic4dRun: runId => ({ runId, createdAt: '2026-09-28', directory: 'run-123', has3dgs: true, report3dgsPath: 'report.json' }),
    readJsonFile: file => file === 'report.json' ? { frameIndex: 0 } : null
  });
  vm.runInContext(server.slice(server.indexOf('function playbackFrames('), server.indexOf('function isWithin(')), serverContext);
  const playback = serverContext.playbackFrames('3dgs:run-123');
  const plyUrl = playback.frames[0].url;
  await harness.load(playback.session, playback.frames);
  const editor = new URL(harness.element('#superSplatFrame').src, 'http://localhost');
  assert.equal(editor.pathname, '/supersplat/index.html');
  assert.equal(editor.searchParams.get('load'), plyUrl);
  // The editor detects the format from the URL even with a filename override.
  assert.equal(path.posix.extname(new URL(plyUrl, 'http://localhost').pathname), '.ply');
  assert.equal(editor.searchParams.get('filename'), 'point_cloud.ply');
  assert.equal(editor.searchParams.has('sequence'), false);
  assert.equal(harness.element('#superSplatFrame').classList.contains('hidden'), false);
  assert.equal(harness.element('#splatCanvas').classList.contains('hidden'), true);
  assert.equal(harness.element('#playbackStatus').textContent, 'SUPERSPLAT EDITOR / 3DGS FREE VIEW');
  assert.deepEqual(harness.legacyLoads, []);
});

test('4DGS still opens its temporal manifest after viewing a 3DGS result', async () => {
  const harness = playbackHarness();
  await harness.load('3dgs:run-123', [{ url: '/api/dynamic4d/3dgs-file?run=run-123' }]);
  await harness.load('dynamic:run-456:15000', [{ format: 'cuda', url: '/frame.ply' }]);
  const editor = new URL(harness.element('#superSplatFrame').src, 'http://localhost');
  const manifest = new URL(editor.searchParams.get('sequence'), 'http://localhost');
  assert.equal(manifest.pathname, '/api/supersplat/sequence');
  assert.equal(manifest.searchParams.get('session'), 'dynamic:run-456:15000');
  assert.equal(editor.searchParams.has('load'), false);
  assert.equal(harness.element('#playbackStatus').textContent, 'SUPERSPLAT EDITOR / TEMPORAL FREE VIEW');
  assert.deepEqual(harness.legacyLoads, []);
});

for (const session of ['pseudo4d:capture-123', 'static:run-123']) {
  test(`${session.split(':')[0]} restores its own viewer after a SuperSplat result`, async () => {
    const harness = playbackHarness();
    await harness.load('3dgs:run-123', [{ url: '/trained.ply' }]);
    await harness.load(session, [{ url: '/preview.ply' }], session.startsWith('pseudo4d:'));
    assert.equal(harness.element('#superSplatFrame').src, 'about:blank');
    assert.equal(harness.element('#splatReview').classList.contains('supersplat-active'), false);
    assert.equal(harness.element('#splatCanvas').classList.contains('hidden'), false);
    assert.deepEqual(harness.legacyLoads, [0]);
  });
}

test('an unavailable 3DGS session clears the previous editor and shows the empty state', async () => {
  const harness = playbackHarness();
  await harness.load('dynamic:run-456:15000', [{ url: '/frame.ply' }]);
  await harness.load('3dgs:missing', []);
  assert.equal(harness.element('#superSplatFrame').src, 'about:blank');
  assert.equal(harness.element('#splatReview').classList.contains('supersplat-active'), false);
  assert.equal(harness.element('#viewerEmpty').classList.contains('hidden'), false);
  assert.equal(harness.element('#playbackStatus').textContent, 'NO GAUSSIAN PLY FRAMES');
  assert.deepEqual(harness.legacyLoads, []);
});
