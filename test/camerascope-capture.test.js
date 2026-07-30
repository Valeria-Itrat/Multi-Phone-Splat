const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CameraScopeCaptureService,
  analyseCaptureReport,
  buildCaptureSequenceArgs,
  buildPhotometricJpegArgs,
  buildPhaseAlignArgs,
  buildSyncArgs,
  parseCliJson,
  photometricFrameFromCli,
  selectedPhones,
  stableCameraId,
  transferFileName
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

test('phase-align command includes every selected phone', () => {
  const args = buildPhaseAlignArgs('cli.py', phones);
  assert.deepEqual(args.slice(args.indexOf('--hosts') + 1, args.indexOf('--jobs')), phones.map(phone => phone.ip));
  assert.equal(args[args.indexOf('--jobs') + 1], '8');
  assert.ok(args.includes('--anchor-delay-ms'));
});

test('calibration session setup keeps previews active and only refreshes clock sync', async () => {
  const lifecycle = [];
  const service = new CameraScopeCaptureService({
    root: process.cwd(),
    getConfig: () => ({ phones, syncSamples: 3 }),
    log: () => {},
    update: () => {},
    stage: () => {}
  });
  service.preflight = async () => lifecycle.push('preflight');
  service.sync = async () => { lifecycle.push('sync'); return { results: [] }; };
  service.prepareCapturePipeline = async () => lifecycle.push('prepare');
  service.phaseAlign = async () => lifecycle.push('align');
  await service.run('calibration-arm');
  assert.deepEqual(lifecycle, ['preflight', 'sync']);
});

test('each calibration pose pauses preview, aligns, captures, and restores preview', async () => {
  const lifecycle = [];
  const service = new CameraScopeCaptureService({
    root: process.cwd(),
    getConfig: () => ({ phones, frameCount: 1, restorePreviewAfterCapture: true }),
    log: () => {},
    update: () => {},
    stage: () => {}
  });
  service.prepareCapturePipeline = async () => lifecycle.push('prepare');
  service.phaseAlign = async () => lifecycle.push('align');
  service.captureSequence = async config => { lifecycle.push(`capture:${config.alignBeforeCapture}`); return { metrics: {} }; };
  service.restorePreviewPipeline = async (_config, _phones, force) => lifecycle.push(`restore:${force}`);
  await service.run('calibration');
  assert.deepEqual(lifecycle, ['prepare', 'align', 'capture:false', 'restore:true']);
});

test('ColorChecker samples use live still JPEGs without restarting previews', async () => {
  const lifecycle = [];
  const service = new CameraScopeCaptureService({
    root: process.cwd(),
    getConfig: () => ({ phones, frameCount: 1, restorePreviewAfterCapture: true }),
    log: () => {},
    update: () => {},
    stage: () => {}
  });
  service.prepareCapturePipeline = async () => lifecycle.push('prepare');
  service.capturePhotometricJpegs = async () => {
    lifecycle.push('live-jpeg');
    return { metrics: {} };
  };
  service.restorePreviewPipeline = async () => lifecycle.push('restore');
  await service.run('photometric');
  assert.deepEqual(lifecycle, ['live-jpeg']);
});

test('ColorChecker live JPEG command preserves the configured Camera2 session', () => {
  const args = buildPhotometricJpegArgs('cli.py', phones[0], { sessionPrefix: 'checker-001' });
  assert.ok(args.includes('jpg'));
  assert.ok(args.includes('--skip-setup'));
  assert.equal(args.includes('set'), false);
  assert.equal(args.includes('--stream'), false);
  const frame = photometricFrameFromCli('JPG: ack=3.0ms done=92.0ms app=88ms bytes=456789 file=checker-001-cam-1.jpg', 1234);
  assert.equal(frame.fileName, 'checker-001-cam-1.jpg');
  assert.equal(frame.sizeBytes, 456789);
  assert.equal(frame.event, 'sequenceFrameSaved');
});

test('fast calibration capture supports one frame and a short scheduling delay', () => {
  const args = buildCaptureSequenceArgs('cli.py', phones, {
    frameCount: 1,
    jpegQuality: 90,
    sessionPrefix: 'apriltag-sample-001',
    alignBeforeCapture: false,
    captureDelayMs: 500
  });
  assert.equal(args[args.indexOf('--frame-count') + 1], '1');
  assert.equal(args[args.indexOf('--delay-ms') + 1], '500');
  assert.equal(args.includes('--align-first'), false);
});

test('calibration transfer loads every deferred pose report as one batch', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apriltag-transfer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionDirectories = ['pose-001', 'pose-002'].map(id => {
    const sessionDir = path.join(root, 'captures', 'frames', id);
    const reportPath = path.join(sessionDir, 'reports', 'camerascope-sequence.json');
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify({ frameCount: 1, results: [] }));
    fs.writeFileSync(path.join(sessionDir, 'session.json'), JSON.stringify({ id, sessionDir, preservedReportPath: reportPath, phones }));
    return sessionDir;
  });
  const transferred = [];
  const service = new CameraScopeCaptureService({ root, getConfig: () => ({}), log: () => {}, update: () => {}, stage: () => {} });
  service.transfer = async (_config, metadata, report) => {
    transferred.push(metadata.id);
    return { sessionDir: metadata.sessionDir, manifestPath: `${metadata.sessionDir}/frame-manifest.json`, transferFailures: 0, frameCount: report.frameCount };
  };
  const results = await service.transferStoredCaptures({ outputRoot: 'captures' }, sessionDirectories);
  assert.deepEqual(transferred, ['pose-001', 'pose-002']);
  assert.equal(results.length, 2);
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

test('transferred frames use short stable names that avoid Windows path limits', () => {
  const frame = { file: '/storage/emulated/0/very-long-calibration-prefix-000000000123-1460058259747276.jpg' };
  assert.equal(transferFileName({ id: 'cam-8' }, frame, 12), 'cam-8-000012.jpg');
});
