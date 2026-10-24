const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CameraScopeCaptureService,
  analyseCaptureReport,
  buildCaptureSequenceArgs,
  buildPhaseAlignArgs,
  buildSyncArgs,
  parseCliJson,
  selectedPhones,
  stableCameraId,
  transferFileName,
  validatePhaseStaggerMs,
  validateCaptureReport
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

test('zero stagger uses the unchanged upstream command', () => {
  assert.deepEqual(buildCaptureSequenceArgs('cli.py', phones, { phaseStaggerMs: 0 }),
    buildCaptureSequenceArgs('cli.py', phones, {}));
});

test('stagger aligns enabled cameras in numeric camera order, independent of IP order', () => {
  const selected = selectedPhones({ phones: [
    { id: 'cam-10', ip: '192.168.1.2' }, { id: 'cam-3', ip: '192.168.1.3', enabled: false },
    { id: 'cam-2', ip: '192.168.1.9' }, { id: 'cam-1', ip: '192.168.1.8' }
  ] });
  const args = buildCaptureSequenceArgs('upstream.py', selected, { phaseStaggerMs: 3, alignBeforeCapture: false });
  assert.ok(args[0].endsWith('capture_staggered_sequence.py'));
  assert.equal(args[args.indexOf('--camerascope-cli') + 1], 'upstream.py');
  assert.equal(args[args.indexOf('--phase-stagger-ms') + 1], '3');
  assert.deepEqual(args.slice(args.indexOf('--hosts') + 1, args.indexOf('--jobs')), ['192.168.1.8', '192.168.1.9', '192.168.1.2']);
  assert.ok(args.includes('--align-first'));
  assert.equal(args.includes('--interval-ms'), false);
});

test('invalid staggering is rejected before capture', () => {
  for (const value of [-1, 1001, Infinity, NaN, 'bad', true]) {
    assert.throws(() => validatePhaseStaggerMs(value), /Phase stagger/);
  }
  assert.equal(validatePhaseStaggerMs(), 0);
  assert.equal(validatePhaseStaggerMs(0.008), 0.008);
});

test('capture analysis retains commanded stagger separately from measured spans', () => {
  const report = sequenceReport(2);
  report.phaseStaggerMs = 3;
  report.results.forEach((result, index) => { result.phaseOffsetNs = index * 3e6; });
  const metrics = analyseCaptureReport(report, phones);
  assert.equal(metrics.phaseStaggerMs, 3);
  assert.equal(metrics.perPhone[2].phaseOffsetNs, 6e6);
  assert.equal(metrics.crossPhoneSpan.medianNs, 33600);
});

test('capture-sequence can reuse an explicit phase-alignment anchor', () => {
  const targetLeaderNs = 605_389_597_836_600;
  const args = buildCaptureSequenceArgs('cli.py', phones, {
    frameCount: 1,
    jpegQuality: 90,
    sessionPrefix: 'charuco-pose',
    alignBeforeCapture: false,
    skipCapturePreparation: true,
    captureTargetLeaderNs: targetLeaderNs
  });
  assert.equal(args.includes('--align-first'), false);
  assert.equal(args.includes('--skip-prepare'), true);
  assert.equal(args[args.indexOf('--target-leader-ns') + 1], String(targetLeaderNs));
});

test('ChArUco batch schedules all poses locally with one requested interval', () => {
  const args = buildCaptureSequenceArgs('cli.py', phones, {
    frameCount: 24, jpegQuality: 90, sessionPrefix: 'charuco-batch',
    alignBeforeCapture: false, skipCapturePreparation: true, captureIntervalMs: 2500
  });
  assert.equal(args[args.indexOf('--frame-count') + 1], '24');
  assert.equal(args[args.indexOf('--interval-ms') + 1], '2500');
  assert.ok(args.includes('--skip-prepare'));
  assert.equal(args.includes('--align-first'), false);
  assert.ok(Number(args[args.indexOf('--completion-timeout') + 1]) >= 98);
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

test('calibration session setup applies color once and arms a persistent capture pipeline', async () => {
  const lifecycle = [];
  const service = new CameraScopeCaptureService({
    root: process.cwd(),
    getConfig: () => ({ phones, syncSamples: 3 }),
    log: () => {},
    update: () => {},
    stage: () => {}
  });
  service.preflight = async () => lifecycle.push('preflight');
  service.applyColorSettings = async () => lifecycle.push('color');
  service.sync = async () => { lifecycle.push('sync'); return { results: [] }; };
  service.prepareCapturePipeline = async () => lifecycle.push('prepare');
  service.phaseAlign = async () => lifecycle.push('align');
  await service.run('calibration-arm');
  assert.deepEqual(lifecycle, ['preflight', 'color', 'prepare', 'sync']);
});

test('preflight retries a transient CameraScope state timeout', async () => {
  const updates = [];
  const logs = [];
  const service = new CameraScopeCaptureService({
    root: process.cwd(),
    getConfig: () => ({}),
    log: message => logs.push(message),
    update: value => updates.push(value),
    stage: () => {}
  });
  let stateAttempts = 0;
  service.cameraScopeCli = () => __filename;
  service.runCommand = async (_executable, args) => {
    if (args[0] === '--version') return { stdout: 'Python 3' };
    stateAttempts += 1;
    if (stateAttempts === 1) throw new Error('timed out');
    return { stdout: JSON.stringify({ ok: true, state: {} }) };
  };

  await service.preflight({ pythonExecutable: 'python' }, [phones[0]], false);

  assert.equal(stateAttempts, 2);
  assert.equal(updates.at(-1).preflight[0].ok, true);
  assert.equal(updates.at(-1).preflight[0].attempts, 2);
  assert.ok(logs.some(message => message.includes('retrying preflight')));
});

test('capture uses the color transport with USB fallback and reports recovered phones', async () => {
  const logs = [];
  const service = new CameraScopeCaptureService({ root: process.cwd(), getConfig: () => ({}),
    log: message => logs.push(message), update() {}, stage() {},
    applyColorCommands: async (targets, color) => {
      assert.equal(targets[0].id, 'cam-1');
      assert.equal(color.awbMode, 'OFF');
      return [{ id: targets[0].id, ok: true, transport: 'usb' }];
    }
  });
  await service.applyColorSettings({}, [phones[0]], 'Color applied');
  assert.ok(logs.some(message => message.includes('recovered through USB: cam-1')));
});

for (const failureStage of ['prepare', 'sync']) {
  test(`capture restores previews when ${failureStage} fails before exposure`, async () => {
    const lifecycle = [];
    const service = new CameraScopeCaptureService({ root: process.cwd(), getConfig: () => ({ phones }),
      log() {}, update() {}, stage() {} });
    service.preflight = async () => {};
    service.prepareCapturePipeline = async () => {
      lifecycle.push('prepare');
      if (failureStage === 'prepare') throw new Error('color timeout');
    };
    service.sync = async () => { lifecycle.push('sync'); throw new Error('sync timeout'); };
    service.captureSequence = async () => assert.fail('Capture must not start');
    service.restorePreviewPipeline = async () => lifecycle.push('restore');
    await assert.rejects(service.run('capture-transfer'), /timeout/);
    assert.equal(lifecycle.at(-1), 'restore');
    assert.equal(service.running, false);
  });
}

test('capture reuses the prepared camera session instead of preparing it a second time in the CLI', async () => {
  const service = new CameraScopeCaptureService({ root: process.cwd(), getConfig: () => ({ phones }),
    log() {}, update() {}, stage() {} });
  service.preflight = async () => {};
  service.prepareCapturePipeline = async () => {};
  service.sync = async () => ({});
  service.restorePreviewPipeline = async () => {};
  service.captureSequence = async config => {
    assert.equal(config.skipCapturePreparation, true);
    assert.ok(buildCaptureSequenceArgs('cli.py', phones, config).includes('--skip-prepare'));
    return {};
  };
  await service.run('capture');
});

test('preparation waits for every phone before failing and stops before changing outputs', async () => {
  const calls = [];
  const service = new CameraScopeCaptureService({ root: process.cwd(), getConfig: () => ({}),
    log() {}, update() {}, stage() {} });
  service.runCommand = async (_program, args) => {
    const host = args[args.indexOf('--host') + 1];
    const command = args.includes('stop') ? 'stop' : 'set';
    calls.push(`${host}:${command}`);
    if (host === phones[0].ip) throw new Error('first phone unavailable');
    await new Promise(resolve => setTimeout(resolve, 5));
    if (command === 'set') calls.push('second phone settled');
  };
  await assert.rejects(service.prepareCapturePipeline({ cameraScopeRoot: '.' }, phones.slice(0, 2)), /unavailable/);
  assert.equal(calls.at(-1), 'second phone settled');
  assert.ok(calls.indexOf(`${phones[1].ip}:stop`) < calls.indexOf(`${phones[1].ip}:set`));
});

test('each calibration pose reuses the armed pipeline and only aligns and captures', async () => {
  const lifecycle = [];
  const service = new CameraScopeCaptureService({
    root: process.cwd(),
    getConfig: () => ({ phones, frameCount: 1, restorePreviewAfterCapture: true, phaseStaggerMs: 3 }),
    log: () => {},
    update: () => {},
    stage: () => {}
  });
  service.prepareCapturePipeline = async () => lifecycle.push('prepare');
  service.phaseAlign = async () => {
    lifecycle.push('align');
    return { targetLeaderTimestampNs: 605_389_597_836_600 };
  };
  service.captureSequence = async config => {
    assert.equal(config.phaseStaggerMs, 0, 'ChArUco must remain simultaneous');
    lifecycle.push(`capture:${config.alignBeforeCapture}:${config.skipCapturePreparation}:${config.allowPartialPhones}:${config.captureTargetLeaderNs}`);
    return { metrics: {} };
  };
  service.restorePreviewPipeline = async (_config, _phones, force) => lifecycle.push(`restore:${force}`);
  await service.run('calibration');
  assert.deepEqual(lifecycle, ['align', 'capture:false:true:true:605389597836600']);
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

test('isolated dropped frames warn without failing the sequence', () => {
  const report = sequenceReport(3);
  report.results[4].frames[1] = { sequenceIndex: 1, event: 'sequenceFrameDropped', ok: false, error: 'target missed' };
  report.results[4].ok = false;
  report.results[4].complete = { ok: false, droppedFrameCount: 1 };
  const warnings = validateCaptureReport(report, phones);
  assert.deepEqual(warnings, ['192.168.50.105: 1 frame dropped; 2/3 remain usable']);
});

test('calibration accepts a pose when one camera saves no frame', () => {
  const report = sequenceReport(1);
  report.results[4].frames[0] = { sequenceIndex: 0, event: 'sequenceFrameDropped', ok: false, error: 'target missed' };
  report.results[4].ok = false;
  report.results[4].complete = { ok: false, droppedFrameCount: 1 };
  const warnings = validateCaptureReport(report, phones, { allowPartialPhones: true });
  assert.deepEqual(warnings, ['192.168.50.105: no frame saved for this pose; camera omitted']);
});

test('calibration still rejects a pose when the entire array saves no frames', () => {
  const report = sequenceReport(1);
  for (const result of report.results) {
    result.frames[0] = { sequenceIndex: 0, event: 'sequenceFrameDropped', ok: false, error: 'target missed' };
    result.ok = false;
  }
  assert.throws(
    () => validateCaptureReport(report, phones, { allowPartialPhones: true }),
    /no usable frames were saved by the array/
  );
});

test('incomplete phone reports still fail capture validation', () => {
  const report = sequenceReport(3);
  report.results[7].frames.pop();
  report.results[7].ok = false;
  assert.throws(
    () => validateCaptureReport(report, phones),
    /192\.168\.50\.108: incomplete sequence \(2\/3 reported\)/
  );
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

test('transfer preserves stagger and raw timestamps by host, not report order', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stagger-transfer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const report = sequenceReport(1);
  report.phaseStaggerMs = 3;
  report.results.forEach((result, index) => { result.phaseOffsetNs = index * 3e6; });
  report.results.reverse();
  const service = new CameraScopeCaptureService({ root, getConfig: () => ({}), log: () => {}, update: () => {}, stage: () => {} });
  service.runCommand = async () => ({ stdout: '', stderr: '', code: 0 });
  const metadata = { id: 'test', phones, sessionDir: path.join(root, 'captures', 'frames', 'test'), preservedReportPath: 'raw.json' };
  const result = await service.transfer({ outputRoot: 'captures' }, metadata, report);
  const manifest = JSON.parse(fs.readFileSync(result.manifestPath));
  assert.equal(manifest.metrics.phaseStaggerMs, 3);
  const cam3 = manifest.frames[0].files.find(file => file.cameraId === 'cam-3');
  assert.equal(cam3.phaseOffsetNs, 6e6);
  assert.equal(cam3.actualLeaderNs, 1_000_000_000_000 + 2 * 4800);
  assert.equal(cam3.targetLeaderNs, 1_000_000_000_000);
});
