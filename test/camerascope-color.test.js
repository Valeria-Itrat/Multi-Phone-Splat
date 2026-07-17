const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');

const {
  DEFAULT_COLOR_PROCESSING,
  autoColorSnapshot,
  colorProcessingMatches,
  mergeColorProcessing,
  summarizeColorProcessing,
  validateColorPatch
} = require('../lib/camerascope-color');

test('color processing partial patches preserve CameraScope defaults', () => {
  const merged = mergeColorProcessing(DEFAULT_COLOR_PROCESSING, { awbMode: 'DAYLIGHT', noiseReductionMode: 'FAST' });
  assert.equal(merged.awbMode, 'DAYLIGHT');
  assert.equal(merged.noiseReductionMode, 'FAST');
  assert.deepEqual(merged.colorCorrectionTransform, [1, 0, 0, 0, 1, 0, 0, 0, 1]);
});

test('automatic color snapshot validates the CameraScope leader response', async () => {
  const server = dgram.createSocket('udp4');
  await new Promise(resolve => server.bind(0, '127.0.0.1', resolve));
  const port = server.address().port;
  server.once('message', (message, remote) => {
    const request = JSON.parse(message.toString('utf8'));
    assert.equal(request.cmd, 'autoColorSnapshot');
    assert.equal(request.timeoutMs, 1000);
    const response = {
      ok: true,
      elapsedMs: 420,
      captureWasRunning: false,
      convergedFrame: { awbState: 'CONVERGED', frameNumber: 41 },
      lockedFrame: { awbState: 'LOCKED', frameNumber: 42, frameTimestampNs: 123456789 },
      snapshot: { ...DEFAULT_COLOR_PROCESSING, whiteBalanceGains: [1.8, 1, 1, 2.2] }
    };
    server.send(Buffer.from(JSON.stringify(response)), remote.port, remote.address);
  });
  try {
    const result = await autoColorSnapshot({ id: 'cam-1', name: 'CAM 01', ip: '127.0.0.1' }, 1000, { port });
    assert.equal(result.leader.id, 'cam-1');
    assert.equal(result.lockedFrame.awbState, 'LOCKED');
    assert.deepEqual(result.snapshot.whiteBalanceGains, [1.8, 1, 1, 2.2]);
  } finally {
    server.close();
  }
});

test('color processing validates gains, transforms, curves, and gamma', () => {
  assert.throws(() => validateColorPatch({ awbLock: 'false' }), /boolean/);
  assert.throws(() => validateColorPatch({ whiteBalanceGains: [1, 2, 3] }), /exactly 4/);
  assert.throws(() => validateColorPatch({ colorCorrectionTransform: [1, 0, 0, 0, 1, 0, 0, 0, 101] }), /between -100 and 100/);
  assert.throws(() => validateColorPatch({ tonemapCurveRed: [0, 0, 0.5, 0.4, 0.4, 0.7, 1, 1] }), /increase strictly/);
  assert.throws(() => validateColorPatch({ tonemapGamma: 5.1 }), /between 1 and 5/);
});

test('leader snapshots include AWB lock state and compare every color field', () => {
  const snapshot = mergeColorProcessing(DEFAULT_COLOR_PROCESSING, { awbLock: false, whiteBalanceGains: [1.7, 1, 1, 2.3] });
  assert.equal(snapshot.awbLock, false);
  assert.equal(colorProcessingMatches(snapshot, mergeColorProcessing(snapshot)), true);
  assert.equal(colorProcessingMatches(snapshot, mergeColorProcessing(snapshot, { awbLock: true })), false);
});

test('fleet color summary reports mixed and unavailable fields', () => {
  const first = mergeColorProcessing();
  const second = mergeColorProcessing(DEFAULT_COLOR_PROCESSING, { awbMode: 'AUTO' });
  const summary = summarizeColorProcessing([
    { ok: true, colorProcessing: first },
    { ok: true, colorProcessing: second },
    { ok: false, error: 'timeout' }
  ]);
  assert.equal(summary.online, 2);
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.mixedFields, ['awbMode']);
  assert.equal(summary.consensus.awbMode, null);
  assert.equal(summary.consensus.tonemapMode, 'CONTRAST_CURVE');
});
