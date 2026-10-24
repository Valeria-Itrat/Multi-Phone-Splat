const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { recoverMissingFrameEvents } = require('../lib/camerascope-recovery');
const { CameraScopeCaptureService, validateCaptureReport } = require('../lib/camerascope-capture');

function fixture() {
  const report = { prefix: 'take-test', frameCount: 3, targetLeaderNs: 1e12, intervalNs: 33_284_792 };
  const file = (index, delta = 50) => `take-test-${String(index).padStart(6, '0')}-${String(100 + index).padStart(12, '0')}-${report.targetLeaderNs + index * report.intervalNs + delta}.jpg`;
  const result = { host: '192.168.50.101', requestId: 'take-test-phone', ok: true,
    complete: { frameCount: 3, savedFrameCount: 3, droppedFrameCount: 0 },
    frames: [{ sequenceIndex: 0, event: 'sequenceFrameSaved', ok: true, fileName: file(0) }] };
  report.results = [result];
  return { report, result, file };
}

test('lost UDP notifications are recovered from filenames with matching measured timestamps', () => {
  const { report, result, file } = fixture();
  const recovered = recoverMissingFrameEvents(report, result, [file(0), file(1), file(2)]);
  assert.deepEqual(recovered.map(frame => frame.sequenceIndex), [1, 2]);
  assert.equal(recovered[0].actualLeaderNs, report.targetLeaderNs + report.intervalNs + 50);
  assert.equal(recovered[0].frameNumber, 101);
  assert.equal(recovered[0].targetLeaderErrorNs, 50);
  assert.equal(recovered[0].missingUdpNotification, true);
  assert.equal(recovered[0].exposureNs, undefined, 'unobserved metadata must not be invented');
});

test('old takes, other prefixes, and ambiguous matching files cannot satisfy missing notifications', () => {
  const { report, result, file } = fixture();
  for (const listing of [
    [file(1, -60e9), file(2)],
    [file(1).replace('take-test', 'other-take'), file(2)],
    [file(1), file(1, 100), file(2)],
    [file(1), `../${file(2)}`]
  ]) assert.deepEqual(recoverMissingFrameEvents(report, result, listing), []);
});

test('missing files are never reported as saved just because the phone reported success', () => {
  const { report, result, file } = fixture();
  assert.deepEqual(recoverMissingFrameEvents(report, result, [file(1)]), []);
  delete result.complete;
  assert.deepEqual(recoverMissingFrameEvents(report, result, [file(1), file(2)]), []);
});

test('a lost drop notification remains a drop when completion counts and saved files agree', () => {
  const { report, result, file } = fixture();
  result.complete.savedFrameCount = 2;
  result.complete.droppedFrameCount = 1;
  const recovered = recoverMissingFrameEvents(report, result, [file(1)]);
  assert.equal(recovered.find(frame => frame.sequenceIndex === 2).event, 'sequenceFrameDropped');
});

test('capture validates recovered events and preserves both normalized and original UDP reports', async t => {
  const { report, result, file } = fixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const phones = [{ id: 'cam-1', ip: result.host, serial: 'TEST-SERIAL' }];
  const logs = [];
  const service = new CameraScopeCaptureService({ root, getConfig: () => ({}),
    log: line => logs.push(line), update: () => {}, stage: () => {} });
  service.runCommand = async (_program, args) => ({ stdout: args.includes('capture-sequence')
    ? JSON.stringify(report) : [file(0), file(1), file(2)].join('\n') });
  const capture = await service.captureSequence({ cameraScopeRoot: root, frameCount: 3,
    alignBeforeCapture: false, sessionPrefix: 'test' }, phones);
  assert.equal(capture.metrics.savedFrames, 3);
  assert.doesNotThrow(() => validateCaptureReport(capture.report, phones));
  const reportPath = capture.sessionMetadata.preservedReportPath;
  assert.equal(JSON.parse(fs.readFileSync(reportPath)).results[0].frames.length, 3);
  assert.equal(JSON.parse(fs.readFileSync(reportPath.replace('.json', '-udp.json'))).results[0].frames.length, 1);
  assert.equal(fs.readFileSync(reportPath.replace('.json', '.csv'), 'utf8').trim().split('\n').length, 4);
  assert.ok(logs.some(line => line.includes('recovered 2 missing UDP')));
});
