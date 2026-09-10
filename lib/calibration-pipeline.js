const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const DEFAULT_PARAMETERS = Object.freeze({
  referenceCameraId: 'cam-1',
  minCorners: 9,
  stabilitySplits: 40,
  trainFraction: 0.70,
  stabilitySeed: 20260903,
  absoluteThresholdPx: 1.2,
  sigma: 3.0,
  maxRejectFraction: 0.15,
  filterIterations: 3,
  maxPnpRmsPx: 2.0,
  maxPairTranslationM: 0.05,
  maxPairRotationDeg: 5.0
});

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function calibrationScripts(workspaceRoot) {
  const directory = path.join(workspaceRoot, 'scripts', 'calibration');
  return {
    audit: path.join(directory, '00_audit_observation_geometry.py'),
    diagnoseK1: path.join(directory, '01_diagnose_k1_model.py'),
    filterK1: path.join(directory, '01_filter_k1_observations.py'),
    exportSelection: path.join(directory, '02_export_k1_selection.py'),
    intrinsics: path.join(directory, '01_calibrate_intrinsics.py'),
    extrinsics: path.join(directory, '02_calibrate_extrinsics.py')
  };
}

function outputPaths(sessionDirectory) {
  const analysis = path.join(sessionDirectory, 'analysis');
  const calibration = path.join(analysis, 'calibration-k1-filtered');
  return {
    analysis,
    calibration,
    audit: path.join(analysis, 'observation-geometry-audit.json'),
    diagnostic: path.join(analysis, 'intrinsic-k1-diagnostic.json'),
    filteredDiagnostic: path.join(analysis, 'intrinsic-k1-filtered-diagnostic.json'),
    selection: path.join(analysis, 'intrinsic-k1-observation-selection.json'),
    intrinsics: path.join(calibration, 'intrinsics.json'),
    extrinsics: path.join(calibration, 'extrinsics-camera-frame.json'),
    summary: path.join(calibration, 'calibration-summary.json')
  };
}

function buildCalibrationSummary(session, paths, intrinsics, extrinsics, selection, referenceCameraId) {
  const cameraIds = session.cameras.map(camera => camera.id);
  const cameraQuality = Object.fromEntries(cameraIds.map(cameraId => {
    const intrinsic = intrinsics.cameras?.[cameraId] || {};
    const extrinsic = extrinsics.cameras?.[cameraId] || {};
    const decisions = selection.cameras?.[cameraId] || {};
    const boardRows = (extrinsics.boardPoseQuality || []).filter(row => row.cameraId === cameraId);
    return [cameraId, {
      validViews: intrinsic.validViews || 0,
      rejectedIntrinsicViews: (decisions.rejected || []).length,
      rmsReprojectionErrorPx: intrinsic.rmsReprojectionErrorPx ?? null,
      intrinsicsStatus: intrinsic.status || 'unavailable',
      extrinsicsStatus: extrinsic.status || 'unavailable',
      acceptedBoardPoses: boardRows.filter(row => row.accepted).length,
      rejectedBoardPoses: boardRows.filter(row => !row.accepted).length
    }];
  }));
  return {
    schemaVersion: 2,
    createdAt: new Date().toISOString(),
    sessionId: session.id,
    status: extrinsics.connected && cameraIds.every(id => intrinsics.cameras?.[id]?.solved) ? 'ready' : 'provisional',
    referenceCameraId,
    coordinateFrame: `camera:${referenceCameraId}`,
    poseConvention: 'cameraFromReferenceCamera',
    intrinsicsSolved: cameraIds.filter(id => intrinsics.cameras?.[id]?.solved).length,
    extrinsicsSolved: cameraIds.filter(id => extrinsics.cameras?.[id]?.solved).length,
    cameraQuality,
    outputs: {
      audit: paths.audit,
      diagnostic: paths.diagnostic,
      filteredDiagnostic: paths.filteredDiagnostic,
      selection: paths.selection,
      intrinsics: paths.intrinsics,
      extrinsics: paths.extrinsics,
      summary: paths.summary
    }
  };
}

class CalibrationPipeline {
  constructor({ workspaceRoot, pythonExecutable, parameters = {}, runProcess } = {}) {
    if (!workspaceRoot || !pythonExecutable) throw new Error('workspaceRoot and pythonExecutable are required');
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.pythonExecutable = path.resolve(pythonExecutable);
    this.parameters = { ...DEFAULT_PARAMETERS, ...parameters };
    this.scripts = calibrationScripts(this.workspaceRoot);
    this.runProcess = runProcess || promisify(execFile);
  }

  validateInstallation() {
    if (!fs.existsSync(this.pythonExecutable)) throw new Error('Calibration Python environment is not installed');
    for (const script of Object.values(this.scripts)) {
      if (!fs.existsSync(script)) throw new Error(`Calibration stage is missing: ${path.basename(script)}`);
    }
  }

  async run({ session, onPhase = () => {} }) {
    this.validateInstallation();
    const params = this.parameters;
    const paths = outputPaths(session.directory);
    fs.mkdirSync(paths.calibration, { recursive: true });
    const common = ['--session', session.sessionPath, '--min-corners', String(params.minCorners)];
    const stages = [
      ['Stage 1/6: auditing ChArUco observation geometry', this.scripts.audit,
        [...common, '--output', paths.audit]],
      ['Stage 2/6: diagnosing K1 intrinsic stability', this.scripts.diagnoseK1,
        [...common, '--splits', String(params.stabilitySplits), '--train-fraction', String(params.trainFraction), '--seed', String(params.stabilitySeed), '--output', paths.diagnostic]],
      ['Stage 3/6: filtering observations per camera and pose', this.scripts.filterK1,
        [...common, '--absolute-threshold-px', String(params.absoluteThresholdPx), '--sigma', String(params.sigma), '--max-reject-fraction', String(params.maxRejectFraction), '--iterations', String(params.filterIterations), '--output', paths.filteredDiagnostic]],
      ['Stage 4/6: exporting the accepted observation selection', this.scripts.exportSelection,
        ['--diagnostic', paths.filteredDiagnostic, '--output', paths.selection]],
      ['Stage 5/6: solving filtered K1 intrinsics', this.scripts.intrinsics,
        [...common, '--selection', paths.selection, '--model', 'pinhole_k1', '--output', paths.intrinsics]],
      [`Stage 6/6: solving rig extrinsics relative to ${params.referenceCameraId}`, this.scripts.extrinsics,
        [...common, '--intrinsics', paths.intrinsics, '--selection', paths.selection, '--reference-camera', params.referenceCameraId,
          '--max-pnp-rms-px', String(params.maxPnpRmsPx), '--max-pair-translation-m', String(params.maxPairTranslationM),
          '--max-pair-rotation-deg', String(params.maxPairRotationDeg), '--output', paths.extrinsics]]
    ];
    const options = { cwd: this.workspaceRoot, windowsHide: true, timeout: 15 * 60 * 1000, maxBuffer: 20 * 1024 * 1024 };
    for (const [phase, script, args] of stages) {
      onPhase(phase);
      await this.runProcess(this.pythonExecutable, [script, ...args], options);
    }
    const summary = buildCalibrationSummary(
      session, paths, readJson(paths.intrinsics), readJson(paths.extrinsics), readJson(paths.selection), params.referenceCameraId
    );
    fs.writeFileSync(paths.summary, JSON.stringify(summary, null, 2), 'utf8');
    return summary;
  }
}

module.exports = { CalibrationPipeline, DEFAULT_PARAMETERS, buildCalibrationSummary, outputPaths };
