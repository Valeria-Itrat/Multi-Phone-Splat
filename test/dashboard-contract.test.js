const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const processLog = fs.readFileSync(path.join(root, 'public', 'process-log.html'), 'utf8');
const workflow = fs.readFileSync(path.join(root, 'scripts', 'multi_phone_splat_workflow.ps1'), 'utf8');
const da3Runner = fs.readFileSync(path.join(root, 'scripts', 'run_da3_sequential.py'), 'utf8');
const backend = fs.readFileSync(path.join(root, 'lib', 'camerascope-capture.js'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

test('dashboard exposes required phase capture controls', () => {
  for (const id of ['sessionPrefix', 'frameCountInput', 'jpegQualityInput', 'alignBeforeCapture', 'intervalDisplay', 'wakeBeforeCapture']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /data-phone-select/);
});

test('dashboard renders CameraScope timing and per-phone metrics', () => {
  for (const id of ['metricInterval', 'metricMedian', 'metricP95', 'metricMax', 'phoneMetrics']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /captureMetrics/);
  assert.match(app, /observedIntervalNs/);
  assert.match(app, /crossPhoneSpan/);
});

test('dashboard workflow includes all capture lifecycle states', () => {
  for (const state of ['preflight', 'clock_sync', 'phase_alignment', 'capture', 'processing', 'transfer', 'complete']) {
    assert.match(app, new RegExp(state));
  }
  assert.match(html, /id="stopBtn"/);
});

test('dashboard exposes three primary areas with nested device and splat workflows', () => {
  for (const tab of ['devices', 'frameReview', 'splat']) {
    assert.match(html, new RegExp(`data-tab="${tab}"`));
    assert.match(html, new RegExp(`id="${tab}"`));
  }
  for (const tab of ['calibSync', 'capture', 'transfer']) assert.match(html, new RegExp(`data-device-tab="${tab}"`));
  for (const tab of ['splatGen', 'splatReview']) assert.match(html, new RegExp(`data-splat-tab="${tab}"`));
  assert.match(app, /organizeWorkflowLayout/);
  assert.match(html, /class="operator-rail"/);
  assert.match(html, /rice-university-horizontal-blue\.svg/);
  assert.match(html, /SYNCED SPLAT CONTROL/);
  assert.match(html, /EXP LAB/);
});

test('dashboard exposes versioning and a live pop-out process log', () => {
  assert.match(html, /VERSION 0\.2/);
  assert.match(html, /id="popoutLogBtn"/);
  assert.match(html, /id="processLogDialog"/);
  assert.match(html, /OPEN SEPARATELY/);
  assert.match(app, /processLogDialog/);
  assert.match(processLog, /VERSION 0\.2/);
  assert.match(processLog, /id="processLog"/);
  assert.match(processLog, /process-log\.js\?v=0\.1/);
  assert.match(html, /app\.js\?v=0\.2/);
});

test('calibration view exposes synchronized automatic ChArUco acquisition', () => {
  for (const id of ['charucoSquaresX', 'charucoSquaresY', 'charucoSquareLength', 'charucoMarkerLength', 'charucoDictionaryName', 'charucoReferenceCamera', 'charucoAutoIntervalSec', 'startCharucoSessionBtn', 'captureCharucoPoseBtn', 'finishCharucoSessionBtn', 'cancelCharucoSessionBtn', 'charucoPoseList']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /\/api\/calibration\/charuco/);
  assert.match(app, /framesPerPose: 1/);
  assert.match(app, /autoCaptureIntervalMs/);
  assert.match(app, /\/api\/calibration\/charuco\/auto\/stop/);
  assert.match(html, /DICT_4X4_50/);
  assert.match(html, /value="2"/);
  assert.match(html, /FINISH \+ TRANSFER SESSION/);
  assert.match(backend, /calibration-transfer/);
});

test('calibration view solves transferred sessions and exposes quick camera recalibration', () => {
  for (const id of ['calibrationSessionSelect', 'aprilTagFamily', 'aprilTagSizeM', 'calibrationWorldOrigin', 'runCalibrationBtn', 'calibrationCameraQuality', 'recalibrationSessionSelect', 'recalibrationCameraSelect', 'runRecalibrationBtn', 'recalibrationOutput']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(html, /data-calibration-tab="recalibrate"/);
  assert.match(app, /\/api\/calibration\/pipeline/);
  assert.match(app, /\/api\/calibration\/solve/);
  assert.match(app, /\/api\/calibration\/recalibrate/);
  assert.match(server, /charuco_calibrate\.py/);
  assert.match(server, /'--mode', 'solve'/);
  assert.match(server, /'--mode', 'recalibrate'/);
  assert.match(server, /'--image-set'/);
  assert.match(server, /quick-array-/);
  assert.match(app, /rejectedIntrinsicViews/);
  assert.match(app, /rejectedBoardPoses/);
  assert.match(app, /aprilTagsReady/);
  assert.match(app, /INTRINSIC VIEWS/);
  assert.match(app, /EXTRINSIC POSES/);
  assert.match(app, /RE-SOLVE FOR METRICS/);
  assert.match(html, /CAPTURE ARRAY \+ RECALIBRATE/);
  assert.match(app, /readyStationaryCameraCount/);
  assert.match(html, /id="aprilTagSizeM"[^>]*value="0\.17"/);
  assert.match(html, /id="calibrationWorldOrigin"[^>]*value="APRILTAG 0"/);
});

test('splat generation can use tag0 calibrated camera geometry', () => {
  for (const id of ['splatCalibrationSession', 'useCalibratedCameras', 'splatCalibrationStatus']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /useCalibratedCameras/);
  assert.match(app, /calibrationSessionId/);
  assert.match(server, /splatCalibrationSummary/);
  assert.match(server, /calibrationSummary/);
  assert.match(workflow, /CalibrationSummary/);
  assert.match(workflow, /--calibration-summary/);
  assert.match(da3Runner, /cameraFromReferenceTag/);
  assert.match(da3Runner, /cv2\.undistort/);
  assert.match(da3Runner, /extrinsics=extrinsics/);
  assert.match(da3Runner, /intrinsics=intrinsics/);
});

test('splat generation explicitly selects capture session and frame scope', () => {
  for (const id of ['splatInputSession', 'splatFrameScope', 'splatInputFrame', 'refreshSplatInputs', 'captureSingleSplatFrame']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /\/api\/splat-inputs/);
  assert.match(app, /frameSession/);
  assert.match(app, /frameFolder/);
  assert.match(app, /capture-transfer/);
  assert.match(server, /splatInputSessions/);
  assert.match(server, /resolveSplatInput/);
  assert.match(backend, /-FrameSession/);
  assert.match(backend, /-FrameFolder/);
  assert.match(workflow, /FrameSession/);
  assert.match(workflow, /FrameFolder/);
});

test('system settings expose learnable Web MIDI controls', () => {
  for (const id of ['connectMidiBtn', 'midiInput', 'midiStatus', 'midiMappingList', 'clearMidiMappingsBtn', 'midiEventMonitor']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /requestMIDIAccess/);
  assert.match(app, /MIDI_ACTIONS/);
  assert.match(app, /charuco_capture/);
});

test('system settings expose CameraScope fleet color processing controls', () => {
  for (const id of ['awbMode', 'wbGainR', 'colorCorrectionMode', 'colorMatrix0', 'tonemapMode', 'tonemapCurveRed', 'tonemapGamma', 'tonemapPreset', 'noiseReductionMode', 'edgeMode', 'hotPixelMode', 'shadingMode', 'refreshColorBtn', 'applyColorBtn', 'resetColorBtn', 'colorLeader', 'syncAutoColorBtn', 'autoColorSearching', 'autoColorConverged', 'autoColorLocked']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /\/api\/color-processing/);
  assert.match(app, /\/api\/color-processing\/follow-leader/);
  assert.match(app, /MIXED/);
});

test('PowerShell and dashboard capture paths use CameraScope alignment with automatic interval', () => {
  const captureArgsLine = workflow.split(/\r?\n/).find(line => line.includes('$captureArgs = @("capture-sequence"'));
  assert.ok(captureArgsLine);
  assert.match(captureArgsLine, /--align-first/);
  assert.doesNotMatch(captureArgsLine, /--interval-ms/);
  assert.match(workflow, /transfer_sequence_report\.js/);
  assert.match(backend, /'--no-stream'/);
  assert.match(backend, /frame\.file/);
});
