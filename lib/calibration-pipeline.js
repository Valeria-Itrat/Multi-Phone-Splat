const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { createHash } = require('crypto');
const { summarizeStageReport } = require('./calibration-stage-results');

const STAGES = Object.freeze([
  { id: 'audit', title: 'Image geometry audit', description: 'Check board coverage and pose diversity.', output: 'audit' },
  { id: 'diagnoseK1', title: 'Intrinsic stability', description: 'Measure K1 stability on held-out observations.', output: 'diagnostic' },
  { id: 'filterK1', title: 'Observation filtering', description: 'Compare quality before and after filtering each camera.', output: 'filteredDiagnostic' },
  { id: 'exportSelection', title: 'Observation selection', description: 'Review accepted, flagged, and rejected observations.', output: 'selection' },
  { id: 'intrinsics', title: 'Solve intrinsics', description: 'Solve the lens model for each camera.', output: 'intrinsics' },
  { id: 'extrinsics', title: 'Solve rig extrinsics', description: 'Solve camera positions relative to the reference camera.', output: 'extrinsics' }
]);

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
    progress: path.join(analysis, 'calibration-progress.json'),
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
    this.activeSessionId = null;
  }

  validateInstallation() {
    if (!fs.existsSync(this.pythonExecutable)) throw new Error('Calibration Python environment is not installed');
    for (const script of Object.values(this.scripts)) {
      if (!fs.existsSync(script)) throw new Error(`Calibration stage is missing: ${path.basename(script)}`);
    }
  }

  sessionSignature(session) {
    const source = readJson(session.sessionPath);
    // Solver bookkeeping (solvedAt, needsResolve) must not invalidate the input.
    return createHash('sha256').update(JSON.stringify({
      version: 1, id: source.id, board: source.board, cameras: source.cameras,
      poses: source.poses, parameters: this.parameters
    })).digest('hex');
  }

  getProgress(session) {
    const paths = outputPaths(session.directory);
    const signature = this.sessionSignature(session);
    const fresh = {
      signature, sessionId: session.id, state: 'idle', executionMode: null,
      stages: STAGES.map(stage => ({ ...stage, state: 'pending' }))
    };
    if (!fs.existsSync(paths.progress)) return fresh;
    let saved;
    try { saved = readJson(paths.progress); } catch { return { ...fresh, invalidated: true }; }
    if (saved.signature !== signature || saved.stages?.length !== STAGES.length
      || saved.stages.some((stage, i) => stage.id !== STAGES[i].id
        || (stage.state === 'complete' && !fs.existsSync(paths[STAGES[i].output])))
      || (saved.state === 'complete' && !fs.existsSync(paths.summary))) {
      return { ...fresh, invalidated: true };
    }
    if (saved.state === 'running' && this.activeSessionId !== session.id) {
      saved.state = 'failed';
      saved.failure = 'Execution interrupted. Retry the current stage to continue.';
      // A crash can also happen after the final report, before the summary is saved.
      const interrupted = saved.stages.find(stage => stage.state !== 'complete') || saved.stages.at(-1);
      Object.assign(interrupted, { state: 'failed', failure: saved.failure, result: null });
    }
    return saved;
  }

  validateRun({ session, executionMode = 'all', restart = false, stageId } = {}) {
    if (this.activeSessionId) throw new Error('A calibration workflow is already running');
    if (!['all', 'step'].includes(executionMode)) throw new Error('Choose all or step calibration mode');
    if (typeof restart !== 'boolean') throw new Error('restart must be a boolean');
    const progress = this.getProgress(session);
    const next = restart || progress.state === 'complete' ? STAGES[0]
      : progress.stages.find(stage => stage.state !== 'complete');
    if (!next || (stageId && next.id !== stageId)) throw new Error('Calibration progress changed. Refresh before continuing.');
    this.validateInstallation();
  }

  readStageReport(session, stageId) {
    const stage = STAGES.find(item => item.id === stageId);
    const progress = this.getProgress(session);
    if (!stage || !progress.stages.some(item => item.id === stageId && item.state === 'complete')) {
      throw new Error('Complete this calibration stage before opening its report');
    }
    return readJson(outputPaths(session.directory)[stage.output]);
  }

  stageCommands(session) {
    const params = this.parameters;
    const paths = outputPaths(session.directory);
    const common = ['--session', session.sessionPath, '--min-corners', String(params.minCorners)];
    return [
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
  }

  async run({ session, executionMode = 'all', restart = false, stageId, onPhase = () => {}, onProgress = () => {} }) {
    this.validateRun({ session, executionMode, restart, stageId });
    const paths = outputPaths(session.directory);
    fs.mkdirSync(paths.calibration, { recursive: true });
    let progress = this.getProgress(session);
    if (restart || progress.state === 'complete') {
      progress = { signature: progress.signature, sessionId: session.id, stages: STAGES.map(stage => ({ ...stage, state: 'pending' })) };
    }
    const first = progress.stages.findIndex(stage => stage.state !== 'complete');
    const end = executionMode === 'step' ? first + 1 : STAGES.length;
    progress = { ...progress, state: 'running', executionMode, failure: null, invalidated: false,
      startedAt: progress.startedAt || new Date().toISOString(), completedAt: null };
    const save = () => {
      const data = JSON.stringify(progress, null, 2);
      fs.writeFileSync(`${paths.progress}.tmp`, data, 'utf8');
      fs.renameSync(`${paths.progress}.tmp`, paths.progress);
      onProgress(JSON.parse(data));
    };
    const commands = this.stageCommands(session);
    const options = { cwd: this.workspaceRoot, windowsHide: true, timeout: 15 * 60 * 1000, maxBuffer: 20 * 1024 * 1024 };
    this.activeSessionId = session.id;
    let currentStage;
    try {
      for (let index = first; index < end; index++) {
        currentStage = progress.stages[index];
        Object.assign(currentStage, { state: 'running', startedAt: new Date().toISOString(), completedAt: null, failure: null, result: null });
        save();
        const [phase, script, args] = commands[index];
        onPhase(phase);
        await this.runProcess(this.pythonExecutable, [script, ...args], options);
        if (this.sessionSignature(session) !== progress.signature) throw new Error('Session inputs changed. Restart calibration with the updated session.');
        currentStage.result = summarizeStageReport(currentStage.id, readJson(paths[currentStage.output]));
        currentStage.state = 'complete';
        currentStage.completedAt = new Date().toISOString();
        save();
      }
      let summary = null;
      if (end === STAGES.length) {
        summary = buildCalibrationSummary(
          session, paths, readJson(paths.intrinsics), readJson(paths.extrinsics), readJson(paths.selection), this.parameters.referenceCameraId
        );
        fs.writeFileSync(paths.summary, JSON.stringify(summary, null, 2), 'utf8');
        progress.state = 'complete';
        progress.completedAt = new Date().toISOString();
      } else {
        progress.state = 'paused';
      }
      save();
      return summary;
    } catch (error) {
      const failure = String(error.stderr || error.message).trim().split(/\r?\n/).slice(-3).join(' ');
      if (currentStage) Object.assign(currentStage, { state: 'failed', failure });
      Object.assign(progress, { state: 'failed', failure });
      save();
      throw error;
    } finally {
      this.activeSessionId = null;
    }
  }
}

module.exports = { CalibrationPipeline, DEFAULT_PARAMETERS, STAGES, buildCalibrationSummary, outputPaths };
