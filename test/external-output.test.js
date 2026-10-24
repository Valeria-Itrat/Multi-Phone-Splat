const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DEFAULT_CHARUCO, createSession, loadLatestSession, markSessionArmed,
  recordPose, completeSession, resumeSession
} = require('../lib/charuco-calibration');
const { CameraScopeCaptureService } = require('../lib/camerascope-capture');

const phones = [{ id: 'cam-1', name: 'CAM 01', serial: 'TEST', ip: '192.0.2.1' }];

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'splat-external-output-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace');
  fs.mkdirSync(workspace);
  const output = path.join(directory, 'joint study', 'data');
  const service = new CameraScopeCaptureService({ root: workspace, getConfig: () => ({}),
    log: () => {}, update: () => {}, stage: () => {} });
  return { directory, workspace, output, service };
}

test('calibration can create, record, complete and resume in an external output folder', t => {
  const { workspace, output } = fixture(t);
  const session = createSession(workspace, output, DEFAULT_CHARUCO, phones);
  assert.equal(session.directory, path.join(output, 'calibration', session.id));
  markSessionArmed(workspace, output);
  recordPose(workspace, output, { frameSessionId: 'pose-001', imageCount: 1 });
  completeSession(workspace, output);
  assert.equal(loadLatestSession(workspace, output).poses.length, 1);
  assert.equal(resumeSession(workspace, output, session.id, phones).status, 'arming');
  assert.equal(fs.existsSync(path.join(workspace, 'calibration')), false);
});

test('capture preserves and transfers frames under the configured external output folder', async t => {
  const { workspace, output, service } = fixture(t);
  const config = { outputRoot: output, sessionPrefix: 'external-output' };
  const report = { frameCount: 1, targetLeaderNs: 1000, intervalNs: 100,
    results: [{ host: phones[0].ip, ok: true, frames: [{ sequenceIndex: 0,
      event: 'sequenceFrameSaved', actualLeaderNs: 1000, file: '/phone/frame.jpg' }] }] };
  const session = service.preserveSession(config, phones, report, JSON.stringify(report), {});
  assert.equal(session.sessionDir, path.join(output, 'frames', session.id));
  assert.equal(service.loadLatestSession(config).id, session.id);
  // Simulate ADB only; exercise real report, manifest and pointer writes.
  service.runCommand = async (_command, args) => {
    if (args.includes('pull')) fs.writeFileSync(args.at(-1), 'test image');
    return { stdout: '', stderr: '', code: 0 };
  };
  const [result] = await service.transferStoredCaptures(config, [session.sessionDir]);
  const manifest = JSON.parse(fs.readFileSync(result.manifestPath, 'utf8'));
  const frame = manifest.frames[0];
  assert.equal(fs.readFileSync(path.join(session.sessionDir, frame.folder, frame.files[0].file), 'utf8'), 'test image');
  assert.equal(fs.readFileSync(path.join(output, 'latest-frames.txt'), 'utf8'), session.sessionDir);
  assert.equal(fs.existsSync(path.join(workspace, 'frames')), false);
  await assert.rejects(service.transferStoredCaptures(config, [workspace]), /metadata is unavailable/);
});

test('external output still rejects relative escapes and calibration pointers outside its root', t => {
  const { directory, workspace, output, service } = fixture(t);
  assert.throws(() => createSession(workspace, '../other', DEFAULT_CHARUCO, phones), /inside.*workspace/);
  assert.throws(() => service.preserveSession({ outputRoot: '../other' }, phones, {}, '{}', {}), /inside.*workspace/);
  assert.equal(fs.existsSync(path.join(directory, 'other')), false);
  createSession(workspace, output, DEFAULT_CHARUCO, phones);
  fs.writeFileSync(path.join(workspace, 'session.json'), '{}');
  fs.writeFileSync(path.join(output, 'calibration', 'latest-session.txt'), workspace);
  assert.equal(loadLatestSession(workspace, output), null);
  assert.throws(() => resumeSession(workspace, output, '../workspace', phones), /not found/);
});

test('Windows root-relative output resolves on the workspace drive', { skip: process.platform !== 'win32' }, t => {
  const { workspace, output, service } = fixture(t);
  const configured = output.slice(2); // Same form as \\Users\\...\\joint-study\\data.
  const session = createSession(workspace, configured, DEFAULT_CHARUCO, phones);
  assert.equal(session.directory, path.join(output, 'calibration', session.id));
  const capture = service.preserveSession({ outputRoot: configured }, phones, {}, '{}', {});
  assert.equal(capture.sessionDir, path.join(output, 'frames', capture.id));
});
