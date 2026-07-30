const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const splatViewer = fs.readFileSync(path.join(root, 'public', 'splat-viewer.js'), 'utf8');
const processLog = fs.readFileSync(path.join(root, 'public', 'process-log.html'), 'utf8');
const workflow = fs.readFileSync(path.join(root, 'scripts', 'multi_phone_splat_workflow.ps1'), 'utf8');
const da3Runner = fs.readFileSync(path.join(root, 'scripts', 'run_da3_sequential.py'), 'utf8');
const photometricCalibrator = fs.readFileSync(path.join(root, 'scripts', 'photometric_calibrate.py'), 'utf8');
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

test('dashboard exposes three primary areas and three device workflow tabs', () => {
  for (const tab of ['devices', 'frameReview', 'splat']) {
    assert.match(html, new RegExp(`data-tab="${tab}"`));
    assert.match(html, new RegExp(`id="${tab}"`));
  }
  for (const section of ['calibSync', 'synchronization', 'captureTransfer', 'capture', 'transfer']) assert.match(html, new RegExp(`id="${section}"`));
  for (const tab of ['calibSync', 'synchronization', 'captureTransfer']) assert.match(html, new RegExp(`data-device-tab="${tab}"`));
  assert.match(html, /device-workflow-stack/);
  assert.match(html, /01 CALIBRATION/);
  assert.match(html, /02 SYNCHRONIZATION/);
  assert.match(html, /03 CAPTURE AND TRANSFER/);
  assert.doesNotMatch(html, /data-calibration-tab="timing"/);
  for (const tab of ['charuco', 'results', 'recalibrate']) assert.match(html, new RegExp(`data-calibration-tab="${tab}"`));
  for (const tab of ['splatGen', 'splatReview']) assert.match(html, new RegExp(`data-splat-tab="${tab}"`));
  assert.match(app, /organizeWorkflowLayout/);
  assert.match(app, /synchronizationPanelHost/);
  assert.match(app, /captureTransferPanels/);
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
  assert.match(html, /app\.js\?v=0\.2\.5/);
});

test('calibration view exposes synchronized automatic ChArUco acquisition', () => {
  for (const id of ['charucoSquaresX', 'charucoSquaresY', 'charucoSquareLength', 'charucoMarkerLength', 'charucoDictionaryName', 'charucoReferenceCamera', 'charucoAutoIntervalSec', 'charucoResumeSession', 'startCharucoSessionBtn', 'resumeCharucoSessionBtn', 'captureCharucoPoseBtn', 'finishCharucoSessionBtn', 'cancelCharucoSessionBtn', 'charucoPoseList']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /\/api\/calibration\/charuco/);
  assert.match(app, /framesPerPose: 1/);
  assert.match(app, /autoCaptureIntervalMs/);
  assert.match(app, /\/api\/calibration\/charuco\/auto\/stop/);
  assert.match(app, /\/api\/calibration\/charuco\/session\/resume/);
  assert.match(html, /DICT_4X4_50/);
  assert.match(html, /value="2"/);
  assert.match(html, /FINISH \+ TRANSFER SESSION/);
  assert.match(html, /CONTINUE SELECTED SESSION/);
  assert.match(backend, /calibration-transfer/);
  assert.match(server, /resumeCharucoCaptureSession/);
  assert.match(server, /pendingPoses/);
});

test('calibration view solves transferred sessions and exposes quick camera recalibration', () => {
  for (const id of ['calibrationSessionSelect', 'aprilTagFamily', 'aprilTagSizeM', 'calibrationWorldOrigin', 'runCalibrationBtn', 'calibrationCameraQuality', 'recalibrationSessionSelect', 'recalibrationCameraSelect', 'runRecalibrationBtn', 'recalibrationResultSelect', 'promoteRecalibrationBtn', 'recalibrationOutput', 'runFullArrayRecalibrationBtn', 'fullArrayResultSelect', 'promoteFullArrayRecalibrationBtn', 'fullArrayRecalibrationOutput']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(html, /data-calibration-tab="recalibrate"/);
  assert.match(app, /\/api\/calibration\/pipeline/);
  assert.match(app, /\/api\/calibration\/solve/);
  assert.match(app, /\/api\/calibration\/recalibrate/);
  assert.match(app, /\/api\/calibration\/recalibrate\/promote/);
  assert.match(server, /charuco_calibrate\.py/);
  assert.match(server, /'--mode', 'solve'/);
  assert.match(server, /'--mode', 'recalibrate'/);
  assert.match(server, /'--mode', 'recalibrate-array'/);
  assert.match(server, /'--image-set'/);
  assert.match(server, /quick-array-/);
  assert.match(app, /rejectedIntrinsicViews/);
  assert.match(app, /rejectedBoardPoses/);
  assert.match(app, /aprilTagsReady/);
  assert.match(app, /INTRINSIC VIEWS/);
  assert.match(app, /EXTRINSIC POSES/);
  assert.match(app, /RE-SOLVE FOR METRICS/);
  assert.match(html, /CAPTURE ARRAY \+ RECALIBRATE/);
  assert.match(html, /USE POSE FOR SPLATS/);
  assert.match(app, /readyStationaryCameraCount/);
  assert.match(app, /ACTIVE FOR SPLATS/);
  assert.match(server, /promoteQuickRecalibration/);
  assert.match(server, /promoteFullArrayRecalibration/);
  assert.match(server, /Only a READY recalibration result/);
  assert.match(server, /poseUpdateHistory/);
  assert.match(server, /extrinsics-before-/);
  assert.match(html, /id="aprilTagSizeM"[^>]*value="0\.17"/);
  assert.match(html, /id="calibrationWorldOrigin"[^>]*value="APRILTAG 0"/);
});

test('operator actions follow preparation, acquisition, and reconstruction order', () => {
  assert.doesNotMatch(html, /id="applyBtn"/);
  assert.match(html, /01 PREPARE ARRAY/);
  assert.match(html, /02 ACQUIRE DATA/);
  assert.match(html, /03 RECONSTRUCT/);
  assert.match(html, /CAPTURE \+ TRANSFER/);
  assert.match(html, /RETRY LAST TRANSFER/);
  assert.match(html, /COMPUTE SELECTED INPUT/);
});

test('capture controls accept direct ISO entry and standard sensitivity presets', () => {
  assert.match(html, /id="exposureMsInput"[^>]*type="number"[^>]*max="100"/);
  assert.match(html, /id="exposurePresets"/);
  assert.match(html, /id="isoInput"[^>]*type="number"[^>]*max="1600"/);
  assert.match(html, /id="isoPresets"/);
  assert.match(app, /const exposurePresets = \[1, 2, 4, 5, 8, 10, 16, 25, 30\]/);
  assert.match(app, /const isoPresets = \[100, 200, 400, 800, 1600\]/);
  assert.match(app, /cfg\.exposureMs = Math\.max\(0\.1, Math\.min\(100/);
  assert.match(app, /Math\.min\(1600/);
  assert.match(app, /cfg\.iso = Math\.max\(25, Math\.min\(1600/);
});

test('frame review selects any transferred volumetric capture', () => {
  assert.match(html, /id="reviewSessionSelect"/);
  assert.match(app, /\/api\/sync-frames\$\{query\}/);
  assert.match(server, /latestSyncFrames\(url\.searchParams\.get\('session'\)\)/);
  assert.doesNotMatch(app, /setInterval\(loadSplatInputs/);
  assert.match(server, /path\.basename\(sessionName\) !== sessionName/);
  assert.match(server, /splatInputSessions\(url\.searchParams\.get\('session'\)\)/);
  assert.match(app, /\/api\/splat-inputs\$\{query\}/);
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

test('splat review renders native Gaussian PLY outputs without converting the dashboard to a module', () => {
  assert.match(html, /type="importmap"/);
  assert.match(html, /id="splatCanvas" class="splat-canvas-host"/);
  assert.match(html, /<script src="\/app\.js/);
  assert.doesNotMatch(html, /type="module" src="\/app\.js/);
  assert.match(app, /LOADING GAUSSIAN PLY/);
  assert.match(app, /GAUSSIANS/);
  assert.match(server, /gs_ply', '0000\.ply/);
  assert.match(server, /format:'ply'/);
  assert.match(server, /gaussian-splats-3d\.module\.js/);
  assert.match(splatViewer, /import\('\/vendor\/gaussian-splats-3d\.module\.js'\)/);
  assert.match(splatViewer, /gpuAcceleratedSort\s*:\s*false/);
  assert.doesNotMatch(splatViewer, /gl\.POINTS/);
});

test('ColorChecker profiles are generated per camera and optionally applied before DA3', () => {
  for (const id of ['photometricSessionSelect', 'photometricIntervalSec', 'startPhotometricCaptureBtn', 'resumePhotometricCaptureBtn', 'togglePhotometricCaptureBtn', 'finishPhotometricCaptureBtn', 'runPhotometricBtn', 'photometricCameraQuality', 'splatPhotometricProfile', 'usePhotometricProfile']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /\/api\/photometric\/capture\/start/);
  assert.match(app, /\/api\/photometric\/capture\/finish/);
  assert.match(app, /\/api\/photometric\/capture\/resume/);
  assert.match(app, /\/api\/photometric\/solve/);
  assert.match(app, /photometricProfileId/);
  assert.match(server, /runPhotometricSolve/);
  assert.match(server, /photometricProfileById/);
  assert.match(server, /frameCount: 1, alignBeforeCapture: false/);
  assert.match(server, /schedulePhotometricAutoCapture/);
  assert.match(server, /pendingSamples/);
  assert.match(server, /captureService\.run\('photometric-transfer'/);
  assert.match(backend, /-PhotometricProfile/);
  assert.match(workflow, /--photometric-profile/);
  assert.match(photometricCalibrator, /cv2\.mcc\.MCC24/);
  assert.match(photometricCalibrator, /mcc24-srgb-channel-affine/);
  assert.match(da3Runner, /apply_photometric_profile/);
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

test('splat review can define the scene up direction', () => {
  assert.match(html, /id="sceneUpAxis"/);
  assert.match(html, /-Y \/ RIG DEFAULT/);
  assert.match(html, /splat-viewer\.js/);
  assert.match(app, /SPLAT_UP_AXIS_STORAGE_KEY/);
  assert.match(app, /viewer\?\.setUpAxis/);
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
