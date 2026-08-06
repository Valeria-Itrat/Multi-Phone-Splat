const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const splatViewer = fs.readFileSync(path.join(root, 'public', 'splat-viewer.js'), 'utf8');
const da3Review = fs.readFileSync(path.join(root, 'public', 'da3-review.js'), 'utf8');
const pointCloudViewer = fs.readFileSync(path.join(root, 'public', 'point-cloud-viewer.js'), 'utf8');
const processLog = fs.readFileSync(path.join(root, 'public', 'process-log.html'), 'utf8');
const participantPreview = fs.readFileSync(path.join(root, 'public', 'participant-preview.html'), 'utf8');
const workflow = fs.readFileSync(path.join(root, 'scripts', 'multi_phone_splat_workflow.ps1'), 'utf8');
const da3Runner = fs.readFileSync(path.join(root, 'scripts', 'run_da3_sequential.py'), 'utf8');
const photometricCalibrator = fs.readFileSync(path.join(root, 'scripts', 'photometric_calibrate.py'), 'utf8');
const backend = fs.readFileSync(path.join(root, 'lib', 'camerascope-capture.js'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const colmapExporter = fs.readFileSync(path.join(root, 'dynamic4d', 'colmap_export.py'), 'utf8');
const colmapTriangulator = fs.readFileSync(path.join(root, 'dynamic4d', 'colmap_triangulation.py'), 'utf8');
const official4dgs = fs.readFileSync(path.join(root, 'dynamic4d', 'official_4dgs.py'), 'utf8');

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
  for (const tab of ['splatGen', 'pseudo4dGen', 'splatReview']) assert.match(html, new RegExp(`data-splat-tab="${tab}"`));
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
  assert.match(html, /app\.js\?v=0\.2\.18/);
});

test('capture settings expose a disposable configuration review grid', () => {
  assert.match(html, /id="reviewConfigurationBtn"/);
  assert.match(html, /id="configurationReviewDialog"/);
  assert.match(html, /id="configurationReviewGrid"/);
  assert.match(app, /\/api\/configuration-review/);
  assert.match(app, /closeConfigurationReview/);
});

test('participant preview uses a dedicated non-rig phone and mirrors capture state', () => {
  assert.match(html, /id="openParticipantPreviewBtn"/);
  assert.match(html, /id="wakeParticipantPreviewBtn"/);
  assert.match(app, /participant-preview\.html/);
  assert.match(participantPreview, /id="captureLabel"/);
  assert.match(server, /ip: '192\.168\.50\.112'/);
  assert.match(server, /name: 'participant-preview'/);
  assert.match(server, /\/api\/participant-preview/);
  assert.match(server, /wakeParticipantPreview/);
  assert.match(server, /state:'capturing'/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'config', 'phone-inventory.json'), 'utf8'), /192\.168\.50\.112/);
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
  assert.match(server, /full-array-derived-profile/);
  assert.match(html, /CREATE NEW POSE PROFILE/);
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
  assert.match(html, /id="computePseudo4dBtn"/);
  assert.match(html, /GENERATE DA3 PSEUDO-4D SPLATS/);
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

test('DA3 generation selects cameras and supports calibrated or estimated poses', () => {
  for (const id of ['splatCalibrationSession', 'useCalibratedCameras', 'splatCalibrationStatus', 'splatPoseSource', 'splatCameraChoices', 'splatCameraStatus']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /useCalibratedCameras/);
  assert.match(app, /calibrationSessionId/);
  assert.match(app, /selectedDa3CameraIds/);
  assert.match(app, /cameraIds/);
  assert.match(server, /splatCalibrationSummary/);
  assert.match(server, /calibrationSummary/);
  assert.match(workflow, /CalibrationSummary/);
  assert.match(workflow, /--calibration-summary/);
  assert.match(workflow, /--camera-ids/);
  assert.match(da3Runner, /cameraFromReferenceTag/);
  assert.match(da3Runner, /cv2\.undistort/);
  assert.match(da3Runner, /extrinsics=extrinsics/);
  assert.match(da3Runner, /intrinsics=intrinsics/);
  assert.match(da3Runner, /use_ray_pose=extrinsics is None/);
  assert.match(da3Runner, /da3-reference-camera-poses\.json/);
  assert.match(da3Runner, /--camera-ids/);
});

test('splat review renders native Gaussian PLY outputs without converting the dashboard to a module', () => {
  assert.match(html, /splat-viewer\.js\?v=0\.2\.6/);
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
  assert.match(splatViewer, /this\.sceneKey===nextSceneKey/);
  assert.match(app, /viewSide: String\(playbackData\.session/);
  assert.match(splatViewer, /if\(hadScene&&!preserveView\)await this\.viewer\.removeSplatScenes/);
  assert.match(splatViewer, /if\(hadScene&&preserveView\)\{/);
  assert.match(splatViewer, /await this\.viewer\.removeSplatScenes\(\[0\],false\)/);
  assert.match(splatViewer, /fetch\(url,\{cache:'force-cache'\}\)/);
  assert.doesNotMatch(splatViewer, /gl\.POINTS/);
  assert.match(html, /id="pseudo4dNotice"/);
  assert.match(server, /PSEUDO-4D DEMO \/ DA3 SPLATS PER FRAME/);
  assert.match(server, /buildStabilization/);
  assert.match(app, /canonicalCenter: playbackData\.canonicalCenter/);
  assert.match(splatViewer, /enableOptionalEffects:true/);
  assert.match(splatViewer, /newScene\.opacity=Math\.sqrt\(amount\)/);
  assert.match(html, /id="splatDensity"/);
  assert.match(splatViewer, /setSplatScale\(density\)/);
});

test('ColorChecker profiles remain available independently from DA3 reconstruction', () => {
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
  assert.doesNotMatch(backend, /-PhotometricProfile/);
  assert.doesNotMatch(workflow, /--photometric-profile/);
  assert.match(photometricCalibrator, /cv2\.mcc\.MCC24/);
  assert.match(photometricCalibrator, /mcc24-srgb-channel-affine/);
  assert.doesNotMatch(da3Runner, /apply_photometric_profile/);
  assert.doesNotMatch(da3Runner, /gs_video/);
  assert.match(da3Runner, /export_to_gs_ply\(prediction/);
});

test('DA3 review uses an independent smooth temporal free-view player', () => {
  for (const id of ['da3Review', 'da3ReviewCanvas', 'da3ReviewSession', 'da3ReviewRate', 'da3ReviewTimeline', 'da3ReviewPlay', 'da3ReviewReset']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(html, /da3-review\.js\?v=0\.1\.0/);
  assert.match(splatViewer, /this\.transitionMs/);
  assert.match(da3Review, /transitionMs:320/);
  assert.match(da3Review, /BUFFERING \+ CROSS-FADING NEXT FRAME/);
  assert.match(da3Review, /prefetchLimit:10/);
  assert.match(da3Review, /for\(let offset=1;offset<=10;offset\+\+\)/);
  assert.match(splatViewer, /URL\.createObjectURL/);
  assert.doesNotMatch(da3Review, /elapsedFrames/);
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

test('official HUST 4DGaussians workflow exports calibrated COLMAP data', () => {
  for (const id of ['dynamic4dDynamicSession', 'dynamic4dCalibration', 'dynamic4dRunSelect', 'dynamic4dCameraSelection', 'dynamic4dIncludedCameraCount', 'dynamic4dSyncLimit', 'prepareDynamic4d', 'segmentDynamic4d', 'dynamic4dSegmentationDifference', 'dynamic4dSegmentationFlow', 'dynamic4dSegmentationMinimumArea', 'dynamic4dSegmentationStatus', 'initializeDynamic4dCanonical', 'dynamic4dCanonicalFrame', 'dynamic4dMinimumPoints', 'dynamic4dValidationCamera', 'trainDynamic4d', 'dynamic4dIterations', 'dynamic4dDownscale', 'dynamic4dMaskWeight', 'dynamic4dRequireMasks', 'dynamic4dGeometry', 'dynamic4dDynamicSync', 'dynamic4dDatasetStatus', 'dynamic4dStaticStatus', 'dynamic4dDynamicStatus']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /\/api\/dynamic4d\/run/);
  assert.match(app, /excludedCameraIds/);
  assert.match(app, /pipeline === 'full-scene-4dgs'/);
  assert.ok((html.match(/data-tooltip=/g) || []).length >= 15);
  assert.match(html, /class="dynamic4d-step"/);
  assert.match(html, /class="compact-actions"/);
  assert.match(html, /HUST 4DGaussians \/ HexPlane/);
  assert.match(html, /BUILD COLMAP DATASET/);
  assert.match(html, /TRAIN OFFICIAL 4DGS/);
  assert.match(html, /id="dynamic4dHoldOutValidation"/);
  assert.match(html, /id="exportDynamic4dTimeline"/);
  assert.match(server, /temporalPlyDirectory/);
  assert.match(server, /dynamicTemporalVariants/);
  assert.match(server, /iterations:String\(report\.iterations\)/);
  assert.match(official4dgs, /gaussian_pertimestamp_iteration_/);
  assert.match(colmapExporter, /initUndistortRectifyMap/);
  assert.match(official4dgs, /dynamic-report-\{iterations\}/);
  assert.match(official4dgs, /official-multipleview-quality/);
  assert.match(official4dgs, /dataloader=False.*batch_size=4/);
  assert.match(official4dgs, /no_do=False, no_dshs=False/);
  assert.match(server, /dynamicStale/);
  assert.match(server, /function runDynamic4d/);
  assert.match(server, /candidate\.hasDataset && candidate\.dynamicSession === dynamic\.session\.session/);
  assert.match(server, /function dynamic4dRunData/);
  assert.match(server, /path\.join\(input\.sessionPath, 'frame-manifest\.json'\)/);
  assert.match(server, /DYNAMIC4D_SCRIPT/);
  assert.match(server, /serveDynamic4dStaticFile/);
  assert.match(server, /serveDynamic4dDynamicFile/);
  assert.match(server, /\/api\/dynamic4d\/cuda-info/);
  assert.match(server, /\/api\/dynamic4d\/cuda-render/);
  assert.match(server, /serve_official_4dgs_renderer\.py/);
  assert.match(app, /viewerMode === 'cuda'/);
  assert.match(html, /cuda-splat-viewer\.js/);
  assert.match(server, /dynamic:\$\{run\.runId\}/);
  assert.match(server, /COLMAP DATASET DIAGNOSTIC/);
  assert.doesNotMatch(html, /CAPTURE EMPTY RIG|DIFF TEST|DIFF ALL|dynamic4dBackgroundSession/);
  assert.doesNotMatch(app, /captureDynamic4dBackground|testDynamic4dMask|generateDynamic4dMasks|showDynamic4dFrame/);
  assert.doesNotMatch(server, /\/api\/dynamic4d\/(background|preview)|mask-preview|visual-hull|foreground-static/);
  assert.match(html, /GENERATE DYNAMIC MASKS/);
  assert.match(app, /runDynamic4d\('segment'\)/);
  assert.match(server, /Generic dynamic-region segmentation/);
  assert.match(server, /serveDynamic4dMaskReviewFile/);
  assert.match(html, /id="dynamic4dMaskReviewCanvas"/);
  assert.match(app, /drawDynamicMaskReview/);
  assert.match(colmapExporter, /dynamic_masks/);
  assert.match(official4dgs, /MASKED_TRAINER/);
  assert.match(fs.readFileSync(path.join(root, 'scripts', 'train_official_4dgs_masked.py'), 'utf8'), /weights_only=False/);
  assert.match(colmapExporter, /cameras\.txt/);
  assert.match(colmapExporter, /images\.txt/);
  assert.match(colmapTriangulator, /points3D\.txt/);
  assert.match(colmapExporter, /worldToCamera\/COLMAP/);
  assert.match(colmapExporter, /triangulate_fixed_poses/);
  assert.doesNotMatch(colmapExporter, /read_gaussian_ply|source_ply/);
  assert.match(colmapTriangulator, /fix_existing_frames\s*=\s*True/);
  assert.match(colmapTriangulator, /triangulate_points/);
  assert.match(colmapTriangulator, /write_rig/);
  assert.match(colmapTriangulator, /write_frame/);
  assert.match(colmapTriangulator, /reprojectionErrorPx/);
  assert.match(colmapTriangulator, /triangulationAngleDeg/);
  assert.match(colmapTriangulator, /cheiralityFailureRatio/);
  assert.match(html, /dynamic4dColmapQuality/);
  assert.match(html, /PRE-TRAINING QUALITY GATE/);
  assert.match(app, /renderColmapQuality/);
  assert.match(server, /COLMAP quality is/);
  assert.match(app, /qualityStatus === 'rejected'/);
  assert.doesNotMatch(server, /function da3CanonicalPly|canonicalPly\s*:/);
  assert.match(pointCloudViewer, /PLYLoader/);
  assert.match(pointCloudViewer, /addCameras/);
  assert.match(app, /viewerMode === 'point-cloud'/);
  assert.match(official4dgs, /hustvl\/4DGaussians/);
  assert.doesNotMatch(official4dgs, /gsplat/);
  assert.doesNotMatch(html, /id="runHuman4dBtn"/);
  assert.doesNotMatch(html, /id="skeletonCanvas"/);
  // Paused Human4D code remains available without occupying the active UI.
  assert.match(server, /function runHuman4d/);
  assert.match(server, /function human4dSkeletonData/);
  assert.match(server, /function runHuman4dBody/);
  assert.match(server, /HUMAN4D_SCRIPT/);
  assert.match(html, /id="human4dPython"/);
  assert.match(html, /id="official4dgsRoot"/);
  assert.match(html, /id="official4dgsPython"/);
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
