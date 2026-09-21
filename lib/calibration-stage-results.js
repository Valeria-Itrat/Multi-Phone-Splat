const number = (value, digits = 3, suffix = '') => Number.isFinite(value) ? `${value.toFixed(digits)}${suffix}` : '-';
const percent = value => number(Number.isFinite(value) ? value * 100 : null, 1, '%');

// Compact, human-readable reports keep polling independent of observation count.
function summarizeStageReport(stageId, report) {
  const cameras = Object.entries(report.cameras || {});
  const table = (columns, values, note) => ({ columns: ['Camera', ...columns], rows: cameras.map(([id, camera]) => [id, ...values(camera, id)]), note });
  switch (stageId) {
    case 'audit':
      return table(['Status', 'Views', 'Sensor coverage', 'Grid cells', 'Tilt span', 'Preliminary RMS'], camera => [
        camera.status, camera.views, percent(camera.sensorCornerHullFraction),
        Number.isFinite(camera.occupiedGridCells4x3) ? `${camera.occupiedGridCells4x3} / 12` : '-',
        number(camera.tiltDegrees?.span, 1, '°'), number(camera.preliminaryRmsPx, 3, ' px')
      ], 'Coverage and tilt describe how much of the sensor and how many board angles were observed. RMS is preliminary at this stage.');
    case 'diagnoseK1':
      return table(['Views', 'Fit RMS', 'Held-out RMS (mean)', 'Focal span X', 'Focal span Y', 'Successful splits', 'Failed splits'], camera => [
        camera.views, number(camera.baselineTrainRmsPx, 3, ' px'), number(camera.crossValidation?.heldoutViewRmsPx?.mean, 3, ' px'),
        number(camera.crossValidation?.parameters?.fx?.relativeSpanPercent, 2, '%'),
        number(camera.crossValidation?.parameters?.fy?.relativeSpanPercent, 2, '%'),
        `${camera.crossValidation?.successfulSplits ?? '-'} / ${camera.crossValidation?.requestedSplits ?? '-'}`, camera.crossValidation?.failures
      ], 'Held-out RMS measures error on observations excluded from each fit. Focal spans show how much the estimated focal length changes between subsets.');
    case 'filterK1':
      return table(['Input', 'Retained', 'Flagged', 'Rejected', 'RMS before', 'RMS after', 'Stability gate'], camera => [
        camera.inputViews, camera.acceptedViews?.length, camera.reviewViews?.length, camera.rejectedViews?.length,
        number(camera.before?.rmsPx, 3, ' px'), number(camera.after?.rmsPx, 3, ' px'),
        camera.stabilityGate?.accepted === true ? 'Accepted' : camera.stabilityGate?.accepted === false ? 'Filtering rolled back' : '-'
      ], 'Flagged observations may overlap retained views here. The next stage exports the final decisions; a failed stability gate restores the observations.');
    case 'exportSelection':
      return table(['Accepted', 'Review', 'Rejected', 'Rejected poses', 'Review poses'], camera => [
        camera.accepted?.length, camera.review?.length, camera.rejected?.length,
        (camera.rejected || []).map(row => row.poseIndex).join(', ') || '-',
        (camera.review || []).map(row => row.poseIndex).join(', ') || '-'
      ], 'Decisions apply independently to each camera and pose. Only accepted observations enter the solver; review and rejected observations are excluded.');
    case 'intrinsics':
      return table(['Status', 'Used views', 'RMS', 'Focal X', 'Focal Y', 'K1'], camera => [
        camera.status, camera.validViews, number(camera.rmsReprojectionErrorPx, 3, ' px'),
        number(camera.cameraMatrix?.[0]?.[0], 1, ' px'), number(camera.cameraMatrix?.[1]?.[1], 1, ' px'),
        number(camera.distortionCoefficients?.[0], 5)
      ], 'The intrinsic solution describes each camera’s focal length and lens distortion.');
    case 'extrinsics':
      return table(['Status', 'Accepted board poses', 'Rejected board poses', 'Bundle RMS'], (camera, id) => {
        const poses = (report.boardPoseQuality || []).filter(row => row.cameraId === id);
        return [camera.status, poses.filter(row => row.accepted).length, poses.filter(row => !row.accepted).length, number(camera.bundleAdjustmentRmsPx, 3, ' px')];
      }, report.connected ? `All cameras are connected to ${report.referenceCameraId}.` : 'The rig is disconnected. Review camera coverage and shared board poses before using this profile.');
    default:
      throw new Error('Unknown calibration stage');
  }
}

module.exports = { summarizeStageReport };
