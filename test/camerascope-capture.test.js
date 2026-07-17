const test = require('node:test');
const assert = require('node:assert/strict');

const {
  analyseCaptureReport,
  buildCaptureSequenceArgs,
  buildSyncArgs,
  parseCliJson,
  selectedPhones,
  stableCameraId
} = require('../lib/camerascope-capture');

const phones = Array.from({ length: 8 }, (_, index) => ({
  id: `cam-${index + 1}`,
  ip: `192.168.50.${101 + index}`,
  serial: `SERIAL-${index + 1}`,
  enabled: true
}));

function sequenceReport(frameCount = 90) {
  const intervalNs = 33_284_792;
  const targetLeaderNs = 1_000_000_000_000;
  return {
    targetLeaderNs,
    frameCount,
    intervalNs,
    intervalSource: 'medianMeasuredPhasePeriod',
    phaseAlignment: phones.map(phone => ({ host: phone.ip, ok: true, completed: true })),
    results: phones.map((phone, phoneIndex) => ({
      host: phone.ip,
      ok: true,
      frames: Array.from({ length: frameCount }, (_, sequenceIndex) => ({
        sequenceIndex,
        event: 'sequenceFrameSaved',
        ok: true,
        targetLeaderNs: targetLeaderNs + sequenceIndex * intervalNs,
        actualLeaderNs: targetLeaderNs + sequenceIndex * intervalNs + phoneIndex * 4_800,
        frameNumber: 1000 + sequenceIndex,
        file: `/storage/emulated/0/Android/data/com.explab.camera/files/CameraScope/transfer/take-${sequenceIndex}.jpg`,
        fileName: `take-${sequenceIndex}.jpg`
      }))
    }))
  };
}

test('capture-sequence uses alignment and the measured interval default', () => {
  const args = buildCaptureSequenceArgs('C:\\CameraScope\\scripts\\camerascope_cli.py', phones, {
    frameCount: 90,
    jpegQuality: 92,
    sessionPrefix: 'take-001',
    alignBeforeCapture: true
  });
  assert.ok(args.includes('--align-first'));
  assert.equal(args.includes('--interval-ms'), false);
  assert.deepEqual(args.slice(args.indexOf('--hosts') + 1, args.indexOf('--jobs')), phones.map(phone => phone.ip));
  assert.equal(args[args.indexOf('--frame-count') + 1], '90');
});

test('sync-many includes every selected phone and one worker per phone', () => {
  const args = buildSyncArgs('cli.py', phones, { syncSamples: 30 });
  assert.equal(args[args.indexOf('--count') + 1], '30');
  assert.equal(args[args.indexOf('--jobs') + 1], '8');
  assert.equal(args.filter(value => value.startsWith('192.168.50.')).length, 8);
});

test('eight-phone 90-frame report produces 720 records and leader-domain spans', () => {
  const metrics = analyseCaptureReport(sequenceReport(), phones);
  assert.equal(metrics.expectedFrames, 720);
  assert.equal(metrics.savedFrames, 720);
  assert.equal(metrics.droppedFrames, 0);
  assert.equal(metrics.crossPhoneSpan.groups, 90);
  assert.equal(metrics.crossPhoneSpan.medianNs, 33_600);
  assert.equal(metrics.crossPhoneSpan.p95Ns, 33_600);
  assert.equal(metrics.crossPhoneSpan.maxNs, 33_600);
  assert.ok(metrics.perPhone.every(phone => phone.saved === 90 && phone.observedIntervalNs === 33_284_792));
});

test('dropped events remain associated by sequenceIndex', () => {
  const report = sequenceReport(3);
  report.results[2].frames[1] = { sequenceIndex: 1, event: 'sequenceFrameDropped', ok: false, error: 'encoder queue full' };
  const metrics = analyseCaptureReport(report, phones);
  assert.equal(metrics.savedFrames, 23);
  assert.equal(metrics.droppedFrames, 1);
  assert.equal(metrics.perPhone[2].saved, 2);
  assert.equal(metrics.perPhone[2].dropped, 1);
});

test('CLI parser retains the final JSON object after diagnostic text', () => {
  const parsed = parseCliJson(`CameraScope diagnostic\n${JSON.stringify({ savedTo: { json: '.camerascope/report.json' }, ok: true })}`);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.savedTo.json, '.camerascope/report.json');
});

test('phone selection is configuration-driven', () => {
  const inventory = phones.map((phone, index) => ({ ...phone, enabled: index !== 4 }));
  const selected = selectedPhones({ phones: inventory });
  assert.equal(selected.length, 7);
  assert.equal(selected.some(phone => phone.ip === '192.168.50.105'), false);
});

test('camera folder identity remains stable when an IP address changes', () => {
  assert.equal(stableCameraId({ id: 'cam-8', ip: '192.168.1.100' }), 'cam-8');
});
