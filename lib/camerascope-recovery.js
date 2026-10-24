const TRANSFER_DIR = '/storage/emulated/0/Android/data/com.explab.camera/files/CameraScope/transfer';

// A lost UDP notification does not mean the JPEG was lost. Recover only files
// whose embedded sequence index AND measured timestamp match this exact take.
function recoverMissingFrameEvents(report, result, fileNames) {
  const count = Number(report.frameCount);
  const complete = result.complete;
  const frames = result.frames || [];
  if (!complete || !Number.isInteger(count) || count < 1 ||
      complete.frameCount !== count || complete.savedFrameCount + complete.droppedFrameCount !== count ||
      !Number.isInteger(complete.savedFrameCount) || !Number.isInteger(complete.droppedFrameCount) ||
      complete.savedFrameCount < 0 || complete.droppedFrameCount < 0) return [];
  const known = new Set(frames.map(frame => Number(frame.sequenceIndex)));
  if (known.size !== frames.length || [...known].some(index => !Number.isInteger(index) || index < 0 || index >= count)) return [];
  const anchor = Number(result.ack?.targetLeaderNs ?? report.targetLeaderNs);
  const interval = Number(report.intervalNs);
  if (!Number.isSafeInteger(anchor) || !Number.isSafeInteger(interval) || interval <= 0 || !report.prefix) return [];
  const prefix = String(report.prefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${prefix}-(\\d{6})-(\\d{12,})-(\\d+)\\.jpe?g$`, 'i');
  const candidates = new Map();
  for (const fileName of new Set(fileNames)) {
    const match = pattern.exec(fileName);
    if (!match) continue;
    const sequenceIndex = Number(match[1]);
    const frameNumber = Number(match[2]);
    const actualLeaderNs = Number(match[3]);
    const targetLeaderNs = anchor + sequenceIndex * interval;
    if (known.has(sequenceIndex) || sequenceIndex >= count || !Number.isSafeInteger(frameNumber) ||
        !Number.isSafeInteger(actualLeaderNs) || !Number.isSafeInteger(targetLeaderNs) ||
        Math.abs(actualLeaderNs - targetLeaderNs) > 1_000_000) continue;
    const matches = candidates.get(sequenceIndex) || [];
    matches.push({ event: 'sequenceFrameSaved', ok: true, requestId: result.requestId,
      sequenceIndex, frameNumber, fileName, file: `${TRANSFER_DIR}/${fileName}`,
      actualLeaderNs, targetLeaderNs, targetLeaderErrorNs: actualLeaderNs - targetLeaderNs,
      recoveredFrom: 'adb-file-list', missingUdpNotification: true });
    candidates.set(sequenceIndex, matches);
  }
  if ([...candidates.values()].some(matches => matches.length !== 1)) return [];
  const recovered = [...candidates.values()].map(matches => matches[0]);
  const saved = frames.filter(frame => frame.event === 'sequenceFrameSaved').length;
  const dropped = frames.filter(frame => frame.event === 'sequenceFrameDropped').length;
  if (saved + recovered.length !== complete.savedFrameCount) return [];
  const recoveredIndices = new Set(recovered.map(frame => frame.sequenceIndex));
  for (let index = 0; index < count; index++) {
    if (!known.has(index) && !recoveredIndices.has(index)) recovered.push({
      event: 'sequenceFrameDropped', ok: false, requestId: result.requestId, sequenceIndex: index,
      targetLeaderNs: anchor + index * interval, missingUdpNotification: true,
      recoveredFrom: 'completion-counts', error: 'Phone reported a dropped frame; its UDP notification was lost'
    });
  }
  if (dropped + recovered.filter(frame => frame.event === 'sequenceFrameDropped').length !== complete.droppedFrameCount) return [];
  return recovered;
}

function sequenceCsv(report) {
  const fields = ['host', 'requestId', 'sequenceIndex', 'event', 'ok', 'targetLeaderNs', 'actualLeaderNs', 'targetLeaderErrorNs', 'frameNumber', 'fileName', 'sizeBytes', 'error', 'recoveredFrom'];
  const rows = (report.results || []).flatMap(result => (result.frames || []).map(frame => {
    const row = { host: result.host, requestId: result.requestId, ...frame };
    return fields.map(field => `"${String(row[field] ?? '').replace(/"/g, '""')}"`).join(',');
  }));
  return [fields.join(','), ...rows, ''].join('\n');
}

module.exports = { recoverMissingFrameEvents, sequenceCsv, TRANSFER_DIR };
