const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { buildCalibrationSummary, outputPaths } = require('../lib/calibration-pipeline');

test('calibration pipeline builds a cam-1 summary for reconstruction', () => {
  const session = { id:'charuco-test', cameras:[{ id:'cam-1' }, { id:'cam-2' }] };
  const paths = outputPaths(path.resolve('captures', 'calibration', session.id));
  const intrinsics = { cameras:{
    'cam-1':{ solved:true, status:'ready', validViews:20, rmsReprojectionErrorPx:0.4 },
    'cam-2':{ solved:true, status:'ready', validViews:18, rmsReprojectionErrorPx:0.6 }
  } };
  const extrinsics = {
    connected:true,
    cameras:{ 'cam-1':{ solved:true, status:'ready' }, 'cam-2':{ solved:true, status:'ready' } },
    boardPoseQuality:[
      { cameraId:'cam-2', accepted:true },
      { cameraId:'cam-2', accepted:false }
    ]
  };
  const selection = { cameras:{ 'cam-1':{ rejected:[] }, 'cam-2':{ rejected:[{ poseIndex:3 }] } } };
  const summary = buildCalibrationSummary(session, paths, intrinsics, extrinsics, selection, 'cam-1');
  assert.equal(summary.status, 'ready');
  assert.equal(summary.coordinateFrame, 'camera:cam-1');
  assert.equal(summary.poseConvention, 'cameraFromReferenceCamera');
  assert.equal(summary.intrinsicsSolved, 2);
  assert.equal(summary.extrinsicsSolved, 2);
  assert.equal(summary.cameraQuality['cam-2'].rejectedIntrinsicViews, 1);
  assert.equal(summary.cameraQuality['cam-2'].acceptedBoardPoses, 1);
  assert.equal(summary.outputs.extrinsics, paths.extrinsics);
});

test('calibration summary stays provisional when a camera is unsolved', () => {
  const session = { id:'charuco-test', cameras:[{ id:'cam-1' }, { id:'cam-2' }] };
  const paths = outputPaths(path.resolve('captures', 'calibration', session.id));
  const intrinsics = { cameras:{ 'cam-1':{ solved:true }, 'cam-2':{ solved:false } } };
  const extrinsics = { connected:false, cameras:{ 'cam-1':{ solved:true }, 'cam-2':{ solved:false } } };
  const summary = buildCalibrationSummary(session, paths, intrinsics, extrinsics, { cameras:{} }, 'cam-1');
  assert.equal(summary.status, 'provisional');
  assert.equal(summary.intrinsicsSolved, 1);
  assert.equal(summary.extrinsicsSolved, 1);
});
