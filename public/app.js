let cfg;
let job;
let playing = false;
let reviewData = { frames: [] };
let reviewIndex = 0;
let splatProgress = { session: null, completed: 0, total: 0, percent: 0 };
let splatInputData = { defaultSession: null, sessions: [] };
let viewer = null;
let playbackSessions = [];
let playbackData = { session: null, frames: [] };
let playbackIndex = 0;
let playbackTimer = 0;
let playbackLoaded = false;
let colorFleet = { phones: [], mixedFields: [], total: 0, online: 0, failed: 0 };
let charucoData = { configured: {}, session: null, phones: [] };
let calibrationData = { sessions: [], job: { state: 'idle' } };
let midiAccess = null;
let midiInput = null;
let midiLearnAction = null;
let midiLastTrigger = { key: null, at: 0 };

const MIDI_STORAGE_KEY = 'synced-splat-midi-mappings-v1';
const MIDI_ACTIONS = [
  ['tab_devices', '01 Devices'],
  ['tab_calibSync', '01.1 Calib / Sync'],
  ['tab_capture', '01.2 Capture'],
  ['tab_transfer', '01.3 Transfer'],
  ['tab_frameReview', '02 Frame Review'],
  ['tab_splatGen', '03.1 Splat Gen'],
  ['tab_splatReview', '03.2 Splat Review'],
  ['charuco_new', 'New ChArUco session'],
  ['charuco_capture', 'Start / stop automatic ChArUco capture'],
  ['charuco_finish', 'Finish + transfer session'],
  ['charuco_cancel', 'Cancel ChArUco session'],
  ['workflow_stop', 'Stop active workflow']
];
let midiMappings = loadMidiMappings();

const DEFAULT_COLOR_PROCESSING = {
  awbMode: 'OFF',
  awbLock: false,
  whiteBalanceGains: [2, 1, 1, 2],
  colorCorrectionMode: 'TRANSFORM_MATRIX',
  colorCorrectionTransform: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  tonemapMode: 'CONTRAST_CURVE',
  tonemapCurveRed: [0, 0, 1, 1],
  tonemapCurveGreen: [0, 0, 1, 1],
  tonemapCurveBlue: [0, 0, 1, 1],
  tonemapGamma: 1,
  tonemapPreset: 'SRGB',
  noiseReductionMode: 'OFF',
  edgeMode: 'OFF',
  hotPixelMode: 'OFF',
  shadingMode: 'OFF'
};

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const api = async (url, options = {}) => {
  const response = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
};
const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[character]);

function toast(text) {
  const element = $('#toast');
  element.textContent = text;
  element.classList.add('show');
  setTimeout(() => element.classList.remove('show'), 3200);
}

function loadMidiMappings() {
  try { return JSON.parse(localStorage.getItem(MIDI_STORAGE_KEY) || '{}'); }
  catch { return {}; }
}

function saveMidiMappings() {
  localStorage.setItem(MIDI_STORAGE_KEY, JSON.stringify(midiMappings));
}

function midiMessageKey(data) {
  const command = data[0] & 0xf0;
  const channel = data[0] & 0x0f;
  if (command !== 0x90 && command !== 0xb0) return null;
  if (Number(data[2]) === 0) return null;
  return `${command.toString(16)}:${channel}:${Number(data[1])}`;
}

function formatMidiKey(key) {
  if (!key) return 'UNASSIGNED';
  const [command, channel, control] = key.split(':');
  return `${command === '90' ? 'NOTE' : 'CC'} / CH ${Number(channel) + 1} / ${control}`;
}

function renderMidiMappings() {
  $('#midiMappingList').innerHTML = MIDI_ACTIONS.map(([id, label]) => `
    <div class="midi-mapping-row ${midiLearnAction === id ? 'learning' : ''}">
      <strong>${esc(label)}</strong>
      <code>${esc(formatMidiKey(midiMappings[id]))}</code>
      <button type="button" data-midi-learn="${id}">${midiLearnAction === id ? 'PRESS APC BUTTON' : 'MIDI LEARN'}</button>
    </div>
  `).join('');
  $$('[data-midi-learn]').forEach(button => {
    button.onclick = () => {
      midiLearnAction = button.dataset.midiLearn;
      renderMidiMappings();
      $('#midiEventMonitor').textContent = `LEARNING / ${MIDI_ACTIONS.find(([id]) => id === midiLearnAction)?.[1] || midiLearnAction}`;
    };
  });
}

function renderMidiInputs() {
  const select = $('#midiInput');
  const inputs = midiAccess ? [...midiAccess.inputs.values()] : [];
  select.innerHTML = inputs.length
    ? inputs.map(input => `<option value="${esc(input.id)}">${esc(input.name || input.manufacturer || input.id)}</option>`).join('')
    : '<option value="">NO DEVICE</option>';
  if (midiInput && inputs.some(input => input.id === midiInput.id)) select.value = midiInput.id;
  $('#midiStatus').textContent = midiInput ? `CONNECTED / ${midiInput.name || 'MIDI INPUT'}` : midiAccess ? 'SELECT INPUT' : 'DISCONNECTED';
  $('#midiStatus').className = midiInput ? 'connected' : '';
}

function bindMidiInput(inputId) {
  if (midiInput) midiInput.onmidimessage = null;
  midiInput = midiAccess?.inputs.get(inputId) || null;
  if (midiInput) {
    midiInput.onmidimessage = handleMidiMessage;
    localStorage.setItem('synced-splat-midi-input-v1', midiInput.name || midiInput.id);
  }
  renderMidiInputs();
}

async function connectMidi() {
  if (!navigator.requestMIDIAccess) return toast('WEB MIDI IS NOT AVAILABLE IN THIS BROWSER');
  try {
    midiAccess = await navigator.requestMIDIAccess({ sysex: false });
    midiAccess.onstatechange = () => renderMidiInputs();
    const inputs = [...midiAccess.inputs.values()];
    const savedName = localStorage.getItem('synced-splat-midi-input-v1');
    const preferred = inputs.find(input => input.name === savedName) || inputs.find(input => /APC40|APC 40/i.test(input.name || '')) || inputs[0];
    if (preferred) bindMidiInput(preferred.id);
    else renderMidiInputs();
    renderMidiMappings();
    toast(preferred ? `MIDI CONNECTED / ${preferred.name}` : 'NO MIDI INPUT FOUND');
  } catch (error) {
    $('#midiStatus').textContent = 'ACCESS DENIED';
    toast(error.message);
  }
}

function handleMidiMessage(event) {
  const key = midiMessageKey(event.data);
  if (!key) return;
  $('#midiEventMonitor').textContent = `${formatMidiKey(key)} / VALUE ${Number(event.data[2])}`;
  if (midiLearnAction) {
    for (const action of Object.keys(midiMappings)) {
      if (midiMappings[action] === key) delete midiMappings[action];
    }
    midiMappings[midiLearnAction] = key;
    midiLearnAction = null;
    saveMidiMappings();
    renderMidiMappings();
    toast(`MIDI MAPPING SAVED / ${formatMidiKey(key)}`);
    return;
  }
  const now = Date.now();
  if (midiLastTrigger.key === key && now - midiLastTrigger.at < 400) return;
  midiLastTrigger = { key, at: now };
  const action = Object.keys(midiMappings).find(id => midiMappings[id] === key);
  if (action) executeMidiAction(action);
}

function executeMidiAction(action) {
  if (action.startsWith('tab_')) return switchTab(action.slice(4));
  if (action.startsWith('charuco_')) {
    switchTab('calibSync');
    switchCalibrationTab('charuco');
  }
  if (action === 'charuco_new') return startCharucoSession();
  if (action === 'charuco_capture') return captureCharucoPose();
  if (action === 'charuco_finish') return finishCharucoSession();
  if (action === 'charuco_cancel') return cancelCharucoSession(false);
  if (action === 'workflow_stop') return stopWorkflow();
}

function popOutProcessLog() {
  const dialog = $('#processLogDialog');
  if (!dialog.open) dialog.showModal();
}

function selectedPhoneCount() {
  return cfg.phones.filter(phone => phone.enabled !== false).length;
}

function updateSelectedCount() {
  const count = selectedPhoneCount();
  $('#selectedCount').textContent = count;
  $('#onlineCount').textContent = `${count} selected / ${cfg.phones.length} configured`;
  $('#capturePlanPhones').textContent = count;
  $('#capturePlanExpected').textContent = (count * (Number(cfg.frameCount) || 0)).toLocaleString();
}

function renderCameras() {
  $('#cameraGrid').innerHTML = cfg.phones.map((phone, index) => `
    <article class="cam ${phone.enabled === false ? 'excluded' : ''}" data-camera="${index}">
      <iframe title="${esc(phone.name)} WebRTC preview" data-src="${esc(phone.webrtcUrl)}" allow="autoplay; fullscreen" scrolling="no"></iframe>
      <div class="cam-noise"><span>WAITING FOR RTP / UDP ${phone.videoPort}</span></div>
      <div class="cam-top"><label class="phone-select"><input type="checkbox" data-phone-select="${index}" ${phone.enabled === false ? '' : 'checked'}><b>${esc(phone.name)}</b></label><span class="cam-dot">WAITING</span></div>
      <div class="cam-bottom"><span>${esc(phone.ip)}</span><span>${cfg.frameRate} FPS / ISO ${cfg.iso}</span></div>
    </article>
  `).join('');
  $$('[data-phone-select]').forEach(input => {
    input.onchange = () => {
      const phone = cfg.phones[Number(input.dataset.phoneSelect)];
      phone.enabled = input.checked;
      input.closest('.cam').classList.toggle('excluded', !input.checked);
      updateSelectedCount();
    };
  });
  $('#exposureMs').textContent = Number(cfg.exposureMs).toFixed(1);
  $('#iso').textContent = cfg.iso;
  $('#frameRate').textContent = cfg.frameRate;
  updateSelectedCount();
}

function renderCaptureControls() {
  $('#sessionPrefix').value = cfg.sessionPrefix || 'multi-phone-splat';
  $('#frameCountInput').value = cfg.frameCount || 90;
  $('#jpegQualityInput').value = cfg.jpegQuality || 90;
  $('#alignBeforeCapture').checked = cfg.alignBeforeCapture !== false;
  $('#wakeBeforeCapture').checked = Boolean(cfg.wakeBeforeCapture);
  const intervalSource = /measured/i.test(String(job?.intervalSource || '')) ? 'MEASURED' : String(job?.intervalSource || 'AUTO').toUpperCase();
  $('#intervalDisplay').textContent = job?.authoritativeIntervalNs
    ? `${(Number(job.authoritativeIntervalNs) / 1e6).toFixed(6)} MS / ${intervalSource}`
    : 'AUTO / MEASURED';
  $('#capturePlanSession').textContent = cfg.sessionPrefix || 'multi-phone-splat';
  $('#capturePlanFrames').textContent = cfg.frameCount || 90;
  $('#capturePlanPhones').textContent = selectedPhoneCount();
  $('#capturePlanExpected').textContent = (selectedPhoneCount() * (Number(cfg.frameCount) || 90)).toLocaleString();
  $('#capturePlanState').textContent = job?.state === 'running' ? job.phase : `${selectedPhoneCount()} devices armed for phase-aligned capture`;
}

function readCaptureControls() {
  cfg.sessionPrefix = $('#sessionPrefix').value.trim() || 'multi-phone-splat';
  cfg.frameCount = Math.max(1, Math.min(300, Number($('#frameCountInput').value) || 90));
  cfg.jpegQuality = Math.max(1, Math.min(100, Number($('#jpegQualityInput').value) || 90));
  cfg.alignBeforeCapture = $('#alignBeforeCapture').checked;
  cfg.wakeBeforeCapture = $('#wakeBeforeCapture').checked;
  cfg.captureKind = 'yuv-jpeg';
}

function switchSettingsTab(id) {
  $$('[data-settings-tab]').forEach(button => button.classList.toggle('active', button.dataset.settingsTab === id));
  $$('[data-settings-panel]').forEach(panel => panel.classList.toggle('active', panel.dataset.settingsPanel === id));
}

function switchCalibrationTab(id) {
  $$('[data-calibration-tab]').forEach(button => button.classList.toggle('active', button.dataset.calibrationTab === id));
  $$('[data-calibration-panel]').forEach(panel => panel.classList.toggle('active', panel.dataset.calibrationPanel === id));
  const context = { charuco: 'Synchronized board acquisition', timing: 'Leader-domain timing qualification', results: 'Intrinsics, rig poses, and fixed tag map', recalibrate: 'Single-camera pose recovery from fixed tags' };
  $('#syncIntervalState').textContent = context[id] || '';
  if (id === 'results' || id === 'recalibrate') loadCalibrationPipeline();
}

function readCharucoControls() {
  return {
    squaresX: Number($('#charucoSquaresX').value),
    squaresY: Number($('#charucoSquaresY').value),
    squareLengthM: Number($('#charucoSquareLength').value),
    markerLengthM: Number($('#charucoMarkerLength').value),
    dictionaryName: $('#charucoDictionaryName').value,
    referenceCameraId: $('#charucoReferenceCamera').value,
    framesPerPose: 1,
    autoCaptureIntervalMs: Math.round(Number($('#charucoAutoIntervalSec').value) * 1000)
  };
}

function updateCharucoSummary() {
  const value = readCharucoControls();
  $('#charucoGrid').textContent = `${value.squaresX || '-'} x ${value.squaresY || '-'}`;
  $('#charucoSquare').textContent = Number.isFinite(value.squareLengthM) ? `${Math.round(value.squareLengthM * 1000)} mm` : '-';
  $('#charucoMarker').textContent = Number.isFinite(value.markerLengthM) ? `${Math.round(value.markerLengthM * 1000)} mm` : '-';
  $('#charucoDictionary').textContent = value.dictionaryName.replace(/^DICT_/, '').replaceAll('_', ' ');
}

function renderCharucoState() {
  const configured = charucoData.configured || {};
  const session = charucoData.session;
  const phones = charucoData.phones || [];
  const fields = {
    charucoSquaresX: configured.squaresX ?? 8,
    charucoSquaresY: configured.squaresY ?? 11,
    charucoSquareLength: configured.squareLengthM ?? 0.067,
    charucoMarkerLength: configured.markerLengthM ?? 0.050,
    charucoAutoIntervalSec: Number(charucoData.autoCapture?.intervalMs || 2000) / 1000
  };
  for (const [id, value] of Object.entries(fields)) if (document.activeElement !== $(`#${id}`)) $(`#${id}`).value = value;
  $('#charucoDictionaryName').value = configured.dictionaryName || 'DICT_4X4_50';
  const reference = $('#charucoReferenceCamera');
  const currentReference = reference.value || configured.referenceCameraId;
  reference.innerHTML = phones.map(phone => `<option value="${esc(phone.id)}">${esc(phone.name)} / ${esc(phone.serial)}</option>`).join('');
  reference.value = phones.some(phone => phone.id === currentReference) ? currentReference : phones[0]?.id || '';
  updateCharucoSummary();

  const collecting = session?.status === 'collecting';
  const activeSession = ['arming', 'arm_failed', 'collecting'].includes(session?.status);
  const running = job?.state === 'running';
  const autoActive = Boolean(charucoData.autoCapture?.active);
  const poses = session?.poses || [];
  const imageCount = poses.reduce((sum, pose) => sum + Number(pose.imageCount || 0), 0);
  $('#charucoSessionStatus').textContent = session ? String(session.status).toUpperCase() : 'NO SESSION';
  $('#charucoSessionStatus').className = collecting ? 'sync-good' : session?.status === 'arm_failed' ? 'sync-bad' : session?.status === 'arming' ? 'sync-warn' : '';
  $('#charucoSessionId').textContent = session?.id || 'Awaiting session';
  $('#charucoPoseCount').textContent = `${poses.length} ${poses.length === 1 ? 'POSE' : 'POSES'}`;
  $('#charucoCameraCount').textContent = session?.cameras?.length ?? phones.length;
  $('#charucoImageCount').textContent = imageCount.toLocaleString();
  $('#charucoNextPose').textContent = String(poses.length + 1).padStart(3, '0');
  $('#startCharucoSessionBtn').disabled = activeSession || running;
  $('#captureCharucoPoseBtn').disabled = autoActive ? false : (!collecting || running);
  $('#captureCharucoPoseBtn').textContent = autoActive ? 'STOP AUTO CAPTURE' : 'RESUME AUTO CAPTURE';
  $('#captureCharucoPoseBtn').classList.toggle('danger-action', autoActive);
  $('#finishCharucoSessionBtn').disabled = !collecting || autoActive || running || !poses.length;
  $('#cancelCharucoSessionBtn').disabled = !activeSession || running;
  $$('.charuco-fields input,.charuco-fields select').forEach(control => { control.disabled = activeSession || running; });
  $('#charucoPoseList').innerHTML = poses.length ? [...poses].reverse().slice(0, 12).map(pose => `
    <div class="charuco-pose-row">
      <strong>POSE ${String(pose.index).padStart(3, '0')}</strong>
      <span>${esc(pose.frameSessionId || 'CAPTURE SESSION')}</span>
      <code>${Number(pose.imageCount || 0)} IMAGES</code>
      <b>${esc(String(pose.status || 'captured').toUpperCase())}</b>
    </div>
  `).join('') : '<p class="empty-state">No synchronized ChArUco poses captured.</p>';
}

async function loadCharucoState() {
  try {
    charucoData = await api('/api/calibration/charuco');
    renderCharucoState();
  } catch (error) {
    toast(error.message);
  }
}

async function startCharucoSession() {
  try {
    charucoData = await api('/api/calibration/charuco/session', { method: 'POST', body: JSON.stringify(readCharucoControls()) });
    renderCharucoState();
    toast(`ARMING CHARUCO SESSION ${charucoData.session.id}`);
  } catch (error) { toast(error.message); }
}

async function captureCharucoPose() {
  try {
    const active = Boolean(charucoData.autoCapture?.active);
    charucoData = await api(active ? '/api/calibration/charuco/auto/stop' : '/api/calibration/charuco/auto/start', {
      method: 'POST',
      body: JSON.stringify({ intervalMs: Math.round(Number($('#charucoAutoIntervalSec').value) * 1000) })
    });
    renderCharucoState();
    toast(active ? 'AUTOMATIC CHARUCO CAPTURE PAUSED' : 'AUTOMATIC CHARUCO CAPTURE RESUMED');
  } catch (error) { toast(error.message); }
}

async function finishCharucoSession() {
  try {
    job = await api('/api/calibration/charuco/complete', { method: 'POST', body: '{}' });
    renderJob();
    renderCharucoState();
    toast('TRANSFERRING ALL CHARUCO POSES');
  } catch (error) { toast(error.message); }
}

async function cancelCharucoSession(confirmFirst = true) {
  if (confirmFirst && !window.confirm('Cancel this ChArUco session? Captured files will be kept.')) return;
  try {
    charucoData = await api('/api/calibration/charuco/cancel', { method: 'POST', body: '{}' });
    renderCharucoState();
    toast('CHARUCO CAPTURE SESSION CANCELLED');
  } catch (error) { toast(error.message); }
}

function selectedCalibrationSession(selectId = 'calibrationSessionSelect') {
  return calibrationData.sessions.find(session => session.id === $(`#${selectId}`).value) || null;
}

function renderSplatCalibrationProfiles() {
  const select = $('#splatCalibrationSession');
  const enabled = $('#useCalibratedCameras').checked;
  const current = select.value;
  const profiles = (calibrationData.sessions || []).filter(session => session.summary?.referenceTagMapped);
  select.innerHTML = profiles.length
    ? profiles.map(session => `<option value="${esc(session.id)}">${esc(session.id)} / ${esc(String(session.summary.status).toUpperCase())}</option>`).join('')
    : '<option value="">NO TAG0 CALIBRATION PROFILE</option>';
  if (profiles.some(session => session.id === current)) select.value = current;
  const selected = profiles.find(session => session.id === select.value);
  select.disabled = !enabled || !profiles.length;
  $('#splatCalibrationStatus').textContent = enabled && selected
    ? `TAG0 CALIBRATED / ${String(selected.summary.status).toUpperCase()}`
    : 'DA3 ESTIMATED';
}

function renderSplatInputs() {
  const sessionSelect = $('#splatInputSession');
  const currentSession = sessionSelect.value;
  const sessions = splatInputData.sessions || [];
  sessionSelect.innerHTML = sessions.length
    ? sessions.map(session => `<option value="${esc(session.session)}">${esc(session.session)} / ${session.frameCount} ${session.frameCount === 1 ? 'FRAME' : 'FRAMES'}</option>`).join('')
    : '<option value="">NO TRANSFERRED CAPTURE</option>';
  if (sessions.some(session => session.session === currentSession)) sessionSelect.value = currentSession;
  else if (sessions.some(session => session.session === splatInputData.defaultSession)) sessionSelect.value = splatInputData.defaultSession;

  const selected = sessions.find(session => session.session === sessionSelect.value);
  const frameSelect = $('#splatInputFrame');
  const currentFrame = frameSelect.value;
  frameSelect.innerHTML = selected?.frames?.length
    ? selected.frames.map(frame => `<option value="${esc(frame.folder)}">FRAME ${String(Number(frame.index) + 1).padStart(3, '0')} / ${frame.cameraCount} CAMERAS / ${esc(frame.folder)}</option>`).join('')
    : '<option value="">NO FRAMES</option>';
  if (selected?.frames?.some(frame => frame.folder === currentFrame)) frameSelect.value = currentFrame;
  const single = $('#splatFrameScope').value === 'single';
  frameSelect.disabled = !single || !selected;
  sessionSelect.disabled = !sessions.length;
  $('#splatInputStatus').textContent = selected
    ? single ? `SINGLE FRAME / ${selected.frames.length} AVAILABLE` : `FULL SESSION / ${selected.frames.length} FRAMES`
    : 'NO INPUT SELECTED';
}

async function loadSplatInputs() {
  try {
    splatInputData = await api('/api/splat-inputs');
    renderSplatInputs();
  } catch (error) {
    toast(error.message);
  }
}

function renderCalibrationPipeline() {
  const sessions = calibrationData.sessions || [];
  const jobState = calibrationData.job || { state: 'idle' };
  for (const id of ['calibrationSessionSelect', 'recalibrationSessionSelect']) {
    const select = $(`#${id}`);
    const current = select.value;
    const available = id === 'recalibrationSessionSelect' ? sessions.filter(session => session.summary) : sessions;
    select.innerHTML = available.length ? available.map(session => `<option value="${esc(session.id)}">${esc(session.id)} / ${session.transferredPoses} POSES</option>`).join('') : '<option value="">NO TRANSFERRED SESSION</option>';
    if (available.some(session => session.id === current)) select.value = current;
  }
  renderSplatCalibrationProfiles();
  renderCalibrationResult();
  renderRecalibrationControls();
  const running = jobState.state === 'running';
  $('#runCalibrationBtn').disabled = running || !sessions.length;
  $('#runRecalibrationBtn').disabled = running || !selectedCalibrationSession('recalibrationSessionSelect');
  $('#calibrationSolveState').textContent = jobState.mode === 'solve' ? String(jobState.state).toUpperCase() : 'IDLE';
  $('#calibrationSolveState').className = jobState.mode === 'solve' && jobState.state === 'failed' ? 'sync-bad' : running && jobState.mode === 'solve' ? 'sync-warn' : jobState.mode === 'solve' && jobState.state === 'complete' ? 'sync-good' : '';
  $('#quickRecalibrationState').textContent = jobState.mode === 'recalibrate' ? String(jobState.state).toUpperCase() : 'IDLE';
  $('#quickRecalibrationState').className = jobState.mode === 'recalibrate' && jobState.state === 'failed' ? 'sync-bad' : running && jobState.mode === 'recalibrate' ? 'sync-warn' : jobState.mode === 'recalibrate' && jobState.state === 'complete' ? 'sync-good' : '';
}

function renderCalibrationResult() {
  const session = selectedCalibrationSession();
  const summary = calibrationData.job?.mode === 'solve' && calibrationData.job?.sessionId === session?.id && calibrationData.job?.result
    ? calibrationData.job.result : session?.summary;
  $('#calibrationIntrinsicsCount').textContent = summary ? `${summary.intrinsicsSolved} / ${session.cameras.length}` : '-';
  $('#calibrationExtrinsicsCount').textContent = summary ? `${summary.extrinsicsSolved} / ${session.cameras.length}` : '-';
  $('#calibrationTagCount').textContent = summary
    ? Number.isFinite(summary.aprilTagsReady)
      ? `${summary.aprilTagsReady} / ${summary.aprilTagsMapped} READY`
      : `${summary.aprilTagsMapped} MAPPED`
    : '-';
  $('#calibrationProfileStatus').textContent = summary ? String(summary.status).toUpperCase() : 'NOT SOLVED';
  const quality = summary?.cameraQuality || {};
  const rows = Object.entries(quality);
  $('#calibrationCameraSolved').textContent = `${summary?.extrinsicsSolved || 0} / ${session?.cameras?.length || 0}`;
  $('#calibrationCameraQuality').innerHTML = rows.length ? `
    <div class="calibration-quality-header" aria-hidden="true">
      <span>CAMERA</span>
      <span>INTRINSIC VIEWS</span>
      <span>INTRINSIC RMS</span>
      <span>INTRINSICS STATUS</span>
      <span>EXTRINSIC POSES</span>
      <span>EXTRINSICS STATUS</span>
    </div>
    ${rows.map(([cameraId, item]) => `
      <div class="calibration-quality-row">
        <strong>${esc(cameraId.toUpperCase())}</strong>
        <span>${item.validViews} USED${Number.isFinite(item.rejectedIntrinsicViews) ? ` / ${item.rejectedIntrinsicViews} REJECTED` : ''}</span>
        <code>${Number.isFinite(item.rmsReprojectionErrorPx) ? `${item.rmsReprojectionErrorPx.toFixed(3)} PX` : '-'}</code>
        <b class="${item.intrinsicsStatus === 'ready' ? 'sync-good' : item.intrinsicsStatus.includes('unstable') || item.intrinsicsStatus.includes('failed') ? 'sync-bad' : 'sync-warn'}">${esc(item.intrinsicsStatus.toUpperCase())}</b>
        <span>${Number.isFinite(item.acceptedBoardPoses) ? `${item.acceptedBoardPoses} USED / ${item.rejectedBoardPoses} REJECTED` : 'RE-SOLVE FOR METRICS'}</span>
        <b class="${item.extrinsicsStatus === 'ready' ? 'sync-good' : 'sync-warn'}">${esc(item.extrinsicsStatus.toUpperCase())}</b>
      </div>`).join('')}` : '<p class="empty-state">Run calibration to inspect camera coverage and reprojection error.</p>';
  const outputs = summary?.outputs || {};
  $('#calibrationOutputs').innerHTML = Object.keys(outputs).length ? Object.entries(outputs).map(([name, file]) => `<div class="calibration-output-row"><strong>${esc(name.toUpperCase())}</strong><code title="${esc(file)}">${esc(file)}</code></div>`).join('') : `<p class="empty-state">${esc(calibrationData.job?.mode === 'solve' && calibrationData.job?.failure || 'Select a transferred session.')}</p>`;
}

function renderRecalibrationControls() {
  const session = selectedCalibrationSession('recalibrationSessionSelect');
  const cameraSelect = $('#recalibrationCameraSelect');
  const current = cameraSelect.value;
  cameraSelect.innerHTML = session?.cameras?.length ? session.cameras.map(camera => `<option value="${esc(camera.id)}">${esc((camera.name || camera.id).toUpperCase())} / ${esc(camera.serial || camera.ip)}</option>`).join('') : '<option value="">NO CALIBRATED CAMERA</option>';
  if (session?.cameras?.some(camera => camera.id === current)) cameraSelect.value = current;
  $('#recalibrationProfile').textContent = session?.id || 'NONE';
  $('#recalibrationCameraState').textContent = cameraSelect.value ? cameraSelect.value.toUpperCase() : '-';
  const result = calibrationData.job?.mode === 'recalibrate' ? calibrationData.job.result : null;
  $('#recalibrationTagCount').textContent = result?.usedTagIds?.length ?? '-';
  $('#recalibrationResultState').textContent = calibrationData.job?.mode === 'recalibrate' ? String(calibrationData.job.state).toUpperCase() : 'IDLE';
  const arrayValidation = result?.arrayValidation;
  const positionCm = Number.isFinite(result?.positionDeltaM) ? result.positionDeltaM * 100 : null;
  const rotationDeg = Number.isFinite(result?.rotationDeltaDeg) ? result.rotationDeltaDeg : null;
  const rejected = result?.rejectedTags || [];
  $('#recalibrationOutput').innerHTML = result ? `
    <div class="recalibration-result">
      <strong>${esc(result.cameraId.toUpperCase())}</strong><b>${esc(result.status.toUpperCase())}</b>
      <span>DELTA ${positionCm == null ? '-' : `${positionCm.toFixed(2)} CM`} / ${rotationDeg == null ? '-' : `${rotationDeg.toFixed(2)} DEG`}</span>
      <span>RMS ${Number.isFinite(result.rmsReprojectionErrorPx) ? `${result.rmsReprojectionErrorPx.toFixed(3)} PX` : '-'} / ${result.inlierCornerCount ?? '-'} OF ${result.totalCornerCount ?? '-'} CORNERS</span>
      <span>TAGS USED ${esc(result.usedTagIds.join(', ') || '-')} / REJECTED ${esc(rejected.map(item => item.tagId).join(', ') || '-')}</span>
      <span>ARRAY ${arrayValidation?.readyStationaryCameraCount ?? 0} / ${arrayValidation?.stationaryCameraCount ?? 0} STATIONARY CAMERAS READY</span>
      <code>${esc(result.outputPath)}</code>
    </div>
  ` : `<p class="empty-state">${esc(calibrationData.job?.mode === 'recalibrate' && calibrationData.job?.failure || 'The array capture will validate mapped tags and recover the selected camera pose.')}</p>`;
}

async function loadCalibrationPipeline() {
  try {
    calibrationData = await api('/api/calibration/pipeline');
    renderCalibrationPipeline();
  } catch (error) { toast(error.message); }
}

async function runCalibrationSolve() {
  const session = selectedCalibrationSession();
  if (!session) return toast('SELECT A TRANSFERRED CALIBRATION SESSION');
  try {
    calibrationData.job = await api('/api/calibration/solve', { method: 'POST', body: JSON.stringify({
      sessionId: session.id,
      aprilTagFamily: $('#aprilTagFamily').value,
      aprilTagSizeM: Number($('#aprilTagSizeM').value)
    }) });
    renderCalibrationPipeline();
    toast('CALIBRATION SOLVER STARTED');
  } catch (error) { toast(error.message); }
}

async function runQuickRecalibration() {
  const session = selectedCalibrationSession('recalibrationSessionSelect');
  const cameraId = $('#recalibrationCameraSelect').value;
  if (!session || !cameraId) return toast('SELECT A CALIBRATION PROFILE AND CAMERA');
  $('#runRecalibrationBtn').disabled = true;
  try {
    calibrationData.job = await api('/api/calibration/recalibrate', { method: 'POST', body: JSON.stringify({ sessionId: session.id, cameraId }) });
    await loadCalibrationPipeline();
    toast(calibrationData.job.state === 'complete' ? `${cameraId.toUpperCase()} RECALIBRATED` : calibrationData.job.failure);
  } catch (error) { toast(error.message); }
}

function colorSettings() {
  return { ...DEFAULT_COLOR_PROCESSING, ...(cfg.colorProcessing || {}) };
}

function renderColorControls(value = colorSettings()) {
  const color = { ...DEFAULT_COLOR_PROCESSING, ...value };
  for (const id of ['awbMode', 'colorCorrectionMode', 'tonemapMode', 'tonemapPreset', 'noiseReductionMode', 'edgeMode', 'hotPixelMode', 'shadingMode']) {
    $(`#${id}`).value = color[id];
  }
  ['wbGainR', 'wbGainGEven', 'wbGainGOdd', 'wbGainB'].forEach((id, index) => { $(`#${id}`).value = color.whiteBalanceGains[index]; });
  color.colorCorrectionTransform.forEach((entry, index) => { $(`#colorMatrix${index}`).value = entry; });
  for (const id of ['tonemapCurveRed', 'tonemapCurveGreen', 'tonemapCurveBlue']) $(`#${id}`).value = color[id].join(', ');
  $('#tonemapGamma').value = color.tonemapGamma;
  updateColorControlVisibility();
}

function renderColorLeaderSelector() {
  const phones = cfg.phones.filter(phone => phone.enabled !== false);
  const select = $('#colorLeader');
  select.innerHTML = phones.map(phone => `<option value="${esc(phone.id)}">${esc(phone.name)} / ${esc(phone.ip)}</option>`).join('');
  const preferred = phones.some(phone => phone.id === cfg.colorLeaderId) ? cfg.colorLeaderId : phones[0]?.id;
  if (preferred) select.value = preferred;
  $('#syncAutoColorBtn').disabled = !phones.length;
}

function renderAutoColorProgress(state = 'ready', sampling = null) {
  const order = ['searching', 'converged', 'locked'];
  const activeIndex = order.indexOf(state);
  order.forEach((name, index) => {
    const element = $(`#autoColor${name[0].toUpperCase()}${name.slice(1)}`);
    element.className = index < activeIndex || state === 'locked' ? 'complete' : index === activeIndex ? 'active' : '';
  });
  if (state === 'failed') $('#autoColorSearching').className = 'failed';
  if (!sampling) return;
  const frame = sampling.lockedFrame || sampling.convergedFrame || {};
  const timestamp = Number(frame.frameTimestampNs);
  const timestampText = Number.isFinite(timestamp) ? `${(timestamp / 1e9).toFixed(6)} S SENSOR` : 'NO SENSOR TIMESTAMP';
  $('#autoColorDetail').textContent = `FRAME ${frame.frameNumber ?? frame.captureSequenceId ?? '-'} / ${timestampText} / ${sampling.elapsedMs || 0} MS`;
}

function parseColorList(id, label) {
  const values = $(`#${id}`).value.trim().split(/[\s,]+/).filter(Boolean).map(Number);
  if (!values.length || values.some(value => !Number.isFinite(value))) throw new Error(`${label} contains an invalid number`);
  return values;
}

function readColorControls() {
  const color = {
    awbMode: $('#awbMode').value,
    awbLock: false,
    whiteBalanceGains: ['wbGainR', 'wbGainGEven', 'wbGainGOdd', 'wbGainB'].map(id => Number($(`#${id}`).value)),
    colorCorrectionMode: $('#colorCorrectionMode').value,
    colorCorrectionTransform: Array.from({ length: 9 }, (_, index) => Number($(`#colorMatrix${index}`).value)),
    tonemapMode: $('#tonemapMode').value,
    tonemapCurveRed: parseColorList('tonemapCurveRed', 'Red curve'),
    tonemapCurveGreen: parseColorList('tonemapCurveGreen', 'Green curve'),
    tonemapCurveBlue: parseColorList('tonemapCurveBlue', 'Blue curve'),
    tonemapGamma: Number($('#tonemapGamma').value),
    tonemapPreset: $('#tonemapPreset').value,
    noiseReductionMode: $('#noiseReductionMode').value,
    edgeMode: $('#edgeMode').value,
    hotPixelMode: $('#hotPixelMode').value,
    shadingMode: $('#shadingMode').value
  };
  if ([...color.whiteBalanceGains, ...color.colorCorrectionTransform, color.tonemapGamma].some(value => !Number.isFinite(value))) {
    throw new Error('Color processing contains an invalid number');
  }
  cfg.colorProcessing = color;
  return color;
}

function updateColorControlVisibility() {
  const manual = $('#awbMode').value === 'OFF';
  $('#manualWhiteBalanceGroup').classList.toggle('inactive', !manual);
  $$('#manualWhiteBalanceGroup input').forEach(input => { input.disabled = !manual; });
  $('#colorMatrixGroup').classList.toggle('mode-hidden', $('#colorCorrectionMode').value !== 'TRANSFORM_MATRIX');
  const tonemapMode = $('#tonemapMode').value;
  $('#tonemapCurveGroup').classList.toggle('mode-hidden', tonemapMode !== 'CONTRAST_CURVE');
  $('#tonemapGammaGroup').classList.toggle('mode-hidden', tonemapMode !== 'GAMMA_VALUE');
  $('#tonemapPresetGroup').classList.toggle('mode-hidden', tonemapMode !== 'PRESET_CURVE');
}

function renderColorFleet(data = colorFleet) {
  colorFleet = data;
  const status = $('#colorFleetStatus');
  status.className = '';
  status.title = '';
  if (!data.total) {
    status.textContent = 'NO PHONES SELECTED';
    status.classList.add('failed');
  } else if (!data.online) {
    status.textContent = `0 / ${data.total} ONLINE`;
    status.classList.add('failed');
  } else if (data.mixedFields?.length) {
    status.textContent = `MIXED / ${data.mixedFields.length} FIELDS`;
    status.title = `Mixed: ${data.mixedFields.join(', ')}`;
    status.classList.add('mixed');
  } else if (data.failed) {
    status.textContent = `${data.online} / ${data.total} MATCHED`;
    status.classList.add('failed');
  } else {
    status.textContent = `${data.online} / ${data.total} MATCHED`;
    status.classList.add('matched');
  }
  const phones = data.phones || [];
  $('#colorPhoneResults').innerHTML = phones.length ? phones.map(phone => {
    const detail = phone.applyError || (phone.ok
      ? `${phone.colorProcessing?.awbMode || '-'} AWB / ${phone.colorProcessing?.tonemapMode || '-'} TONEMAP`
      : phone.error || 'No response');
    const state = phone.role === 'leader' && phone.ok ? 'LEADER LOCKED'
      : phone.role === 'follower' && phone.ok ? 'FOLLOWER MATCHED'
      : phone.applied ? 'APPLIED' : phone.ok ? 'ONLINE' : 'FAILED';
    return `<div class="color-phone-row"><strong>${esc(phone.name || phone.id || phone.ip)}</strong><span>${esc(detail)}</span><b class="${phone.ok ? '' : 'failed'}">${state}</b></div>`;
  }).join('') : '<p>Read selected phones to compare their requested color state.</p>';
}

async function loadColorFleet() {
  const button = $('#refreshColorBtn');
  button.disabled = true;
  $('#colorFleetStatus').textContent = 'READING';
  $('#colorFleetStatus').className = '';
  try {
    renderColorFleet(await api('/api/color-processing'));
  } catch (error) {
    $('#colorFleetStatus').textContent = 'READ FAILED';
    $('#colorFleetStatus').className = 'failed';
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

async function applyColorFleet() {
  const button = $('#applyColorBtn');
  try {
    const value = readColorControls();
    button.disabled = true;
    button.textContent = 'APPLYING TO SELECTED PHONES';
    const result = await api('/api/color-processing/apply', { method: 'POST', body: JSON.stringify({ value }) });
    cfg.colorProcessing = result.configured;
    renderColorControls();
    renderColorFleet(result);
    const applied = result.phones.filter(phone => phone.applied).length;
    toast(`${applied}/${result.total} PHONES ACCEPTED COLOR CONFIGURATION`);
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
    button.textContent = 'APPLY TO SELECTED PHONES';
  }
}

async function resetColorFleet() {
  const button = $('#resetColorBtn');
  try {
    button.disabled = true;
    button.textContent = 'RESETTING SELECTED PHONES';
    const result = await api('/api/color-processing/reset', { method: 'POST', body: '{}' });
    cfg.colorProcessing = result.configured;
    renderColorControls();
    renderColorFleet(result);
    toast(`${result.phones.filter(phone => phone.applied).length}/${result.total} PHONES RESET TO CAMERASCOPE DEFAULTS`);
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
    button.textContent = 'RESET CAMERASCOPE DEFAULTS';
  }
}

async function syncAutomaticColor() {
  const button = $('#syncAutoColorBtn');
  const leaderId = $('#colorLeader').value;
  if (!leaderId) return toast('SELECT AN ENABLED LEADER PHONE');
  try {
    button.disabled = true;
    button.textContent = 'SAMPLING LEADER';
    $('#autoColorDetail').textContent = 'WAITING FOR CAMERASCOPE AWB CONVERGENCE';
    renderAutoColorProgress('searching');
    const result = await api('/api/color-processing/follow-leader', {
      method: 'POST',
      body: JSON.stringify({ leaderId, timeoutMs: 8000 })
    });
    cfg.colorLeaderId = result.leader.id;
    cfg.colorProcessing = result.configured;
    renderColorControls(result.configured);
    renderColorFleet(result);
    renderAutoColorProgress('locked', result.sampling);
    const matched = result.phones.filter(phone => phone.ok).length;
    toast(`${matched}/${result.total} PHONES MATCHED TO ${result.leader.name}`);
  } catch (error) {
    renderAutoColorProgress('failed');
    $('#autoColorDetail').textContent = error.message.toUpperCase();
    toast(error.message);
  } finally {
    button.disabled = false;
    button.textContent = 'SYNC AUTOMATIC COLOR';
  }
}

function settings() {
  $('#pcIp').value = cfg.pcIp;
  $('#outputRoot').value = cfg.outputRoot;
  $('#cameraScopeRoot').value = cfg.cameraScopeRoot;
  $('#pythonExecutable').value = cfg.pythonExecutable || 'python';
  $('#adbExecutable').value = cfg.adbExecutable || 'adb';
  $('#phoneSettings').innerHTML = cfg.phones.map((phone, index) => `
    <div class="phone-row">
      <label class="phone-enabled"><input type="checkbox" data-p="enabled" data-i="${index}" ${phone.enabled === false ? '' : 'checked'}></label>
      <label><input aria-label="Camera name" data-p="name" data-i="${index}" value="${esc(phone.name)}"></label>
      <label><input aria-label="IP address" data-p="ip" data-i="${index}" value="${esc(phone.ip)}"></label>
      <label><input aria-label="ADB serial" data-p="serial" data-i="${index}" value="${esc(phone.serial || '')}"></label>
    </div>
  `).join('');
  renderColorControls();
  renderColorLeaderSelector();
  renderAutoColorProgress('ready');
  renderMidiInputs();
  renderMidiMappings();
  $('#autoColorDetail').textContent = 'READY';
  switchSettingsTab('general');
  $('#settings').showModal();
  loadColorFleet();
}

async function relaunchPhones() {
  const button = $('#wakeBtn');
  const old = button.textContent;
  button.disabled = true;
  button.textContent = 'RESTARTING SELECTED PHONES';
  try {
    readCaptureControls();
    await api('/api/config', { method: 'PUT', body: JSON.stringify(cfg) });
    const result = await api('/api/phones/relaunch', { method: 'POST', body: '{}' });
    toast(`${result.ok}/${result.requested} CAMERASCOPE APPS RUNNING`);
    pollGateway();
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
    button.textContent = old;
  }
}

async function changeCamera() {
  const facing = $('#cameraFacing').value;
  cfg.cameraFacing = facing;
  try {
    const result = await api('/api/phones/camera', { method: 'POST', body: JSON.stringify({ facing }) });
    toast(`${result.ok}/${selectedPhoneCount()} PHONES USING ${facing.toUpperCase()} CAMERA`);
  } catch (error) {
    toast(error.message);
  }
}

async function startGateway() {
  try {
    const gateway = await api('/api/gateway/start', { method: 'POST', body: '{}' });
    $('#gatewayBtn').textContent = 'RESTART PHONE STREAMS';
    $('#gatewayBtn').classList.add('live');
    toast(`PHONE STREAMS REQUESTED / ${gateway.routes.length} ROUTES`);
    pollGateway();
  } catch (error) {
    toast(error.message);
  }
}

async function pollGateway() {
  try {
    const gateway = await api('/api/gateway');
    let live = 0;
    gateway.routes.forEach((route, index) => {
      const card = $(`.cam[data-camera="${index}"]`);
      const frame = card?.querySelector('iframe');
      const status = card?.querySelector('.cam-dot');
      if (route.ready) {
        live += 1;
        if (frame && !frame.dataset.connected) {
          frame.src = frame.dataset.src;
          frame.dataset.connected = 'true';
        }
        card?.classList.add('streaming');
        if (status) status.textContent = 'LIVE';
      } else {
        if (frame?.dataset.connected) {
          frame.removeAttribute('src');
          delete frame.dataset.connected;
        }
        card?.classList.remove('streaming');
        if (status) status.textContent = 'WAITING';
      }
    });
    $('#onlineCount').textContent = `${live} live / ${selectedPhoneCount()} selected`;
    if (gateway.running) $('#gatewayBtn').classList.add('live');
  } catch {}
}

async function save() {
  readCaptureControls();
  try { readColorControls(); } catch (error) { toast(error.message); switchSettingsTab('color'); return; }
  cfg.pcIp = $('#pcIp').value.trim();
  cfg.outputRoot = $('#outputRoot').value.trim();
  cfg.cameraScopeRoot = $('#cameraScopeRoot').value.trim();
  cfg.pythonExecutable = $('#pythonExecutable').value.trim() || 'python';
  cfg.adbExecutable = $('#adbExecutable').value.trim() || 'adb';
  cfg.colorLeaderId = $('#colorLeader').value || cfg.colorLeaderId;
  $$('[data-p]').forEach(element => {
    cfg.phones[Number(element.dataset.i)][element.dataset.p] = element.type === 'checkbox' ? element.checked : element.value.trim();
  });
  cfg = await api('/api/config', { method: 'PUT', body: JSON.stringify(cfg) });
  renderCameras();
  renderCaptureControls();
  $('#settings').close();
  toast('CONFIGURATION SAVED');
}

async function run(mode, stayOnCapture = false) {
  try {
    readCaptureControls();
    if (!selectedPhoneCount() && mode !== 'compute') throw new Error('Select at least one phone');
    cfg = await api('/api/config', { method: 'PUT', body: JSON.stringify(cfg) });
    const useCalibratedCameras = (mode === 'compute' || mode === 'full') && $('#useCalibratedCameras').checked;
    const selectedFrameSession = mode === 'compute' ? $('#splatInputSession').value : null;
    if (mode === 'compute' && !selectedFrameSession) throw new Error('Select a transferred capture session');
    const selectedFrame = mode === 'compute' && $('#splatFrameScope').value === 'single'
      ? $('#splatInputFrame').value
      : null;
    job = await api('/api/run', {
      method: 'POST',
      body: JSON.stringify({
        mode,
        useCalibratedCameras,
        calibrationSessionId: useCalibratedCameras ? $('#splatCalibrationSession').value : null,
        frameSession: selectedFrameSession,
        frameFolder: selectedFrame
      })
    });
    renderJob();
    const messages = {
      apply: 'APPLYING CAMERA CONFIGURATION', sync: 'REFRESHING CLOCK SYNCHRONIZATION',
      capture: 'PHASE-ALIGNED CAPTURE STARTED', transfer: 'ADB TRANSFER STARTED',
      'capture-transfer': 'CAPTURING AND TRANSFERRING ONE FRAME',
      compute: 'GAUSSIAN SPLAT COMPUTE STARTED', full: 'FULL WORKFLOW STARTED'
    };
    toast(messages[mode]);
    if (!stayOnCapture) switchTab('splatGen');
  } catch (error) {
    toast(error.message);
  }
}

async function stopWorkflow() {
  try {
    await api('/api/stop', { method: 'POST', body: '{}' });
    toast('STOP REQUESTED');
  } catch (error) {
    toast(error.message);
  }
}

function syncClass(ms) {
  const value = Math.abs(ms);
  return value <= 0.1 ? 'sync-good' : value <= 1 ? 'sync-warn' : 'sync-bad';
}

function renderSyncReview() {
  const frames = reviewData.frames || [];
  if (!frames.length) {
    $('#reviewPosition').textContent = 'NO FRAMES';
    $('#reviewSession').textContent = reviewData.message || 'Transfer a capture to begin review';
    $('#reviewLeader').textContent = '-';
    $('#reviewSpread').textContent = '-';
    $('#reviewPrev').disabled = true;
    $('#reviewNext').disabled = true;
    $('#reviewScrubber').max = 0;
    $('#reviewScrubber').value = 0;
    $('#syncReviewGrid').innerHTML = '<div class="review-empty">No synchronized frame folders found yet.</div>';
    return;
  }
  reviewIndex = Math.max(0, Math.min(reviewIndex, frames.length - 1));
  const frame = frames[reviewIndex];
  const leader = Number(frame.groupedLeaderNs);
  const files = [...(frame.files || [])].sort((a, b) => Number(String(a.device).replace(/\D/g, '')) - Number(String(b.device).replace(/\D/g, '')));
  $('#reviewPosition').textContent = `FRAME ${String(reviewIndex + 1).padStart(6, '0')} / ${String(frames.length).padStart(6, '0')}`;
  $('#reviewSession').textContent = `${reviewData.session} / ${reviewData.intervalNs ? (Number(reviewData.intervalNs) / 1e6).toFixed(6) + ' ms' : 'interval unavailable'}`;
  $('#reviewLeader').textContent = String(frame.groupedLeaderNs);
  $('#reviewSpread').textContent = `${(Number(frame.spreadNs || 0) / 1e6).toFixed(3)} ms / ${Number(frame.droppedCount || 0)} dropped`;
  $('#reviewPrev').disabled = reviewIndex === 0;
  $('#reviewNext').disabled = reviewIndex === frames.length - 1;
  $('#reviewScrubber').max = Math.max(0, frames.length - 1);
  $('#reviewScrubber').value = reviewIndex;
  $('#syncReviewGrid').innerHTML = files.map(file => {
    const missing = file.dropped || file.actualLeaderNs == null;
    const deltaMs = missing ? null : (Number(file.actualLeaderNs) - leader) / 1e6;
    const image = file.viewable
      ? `<img src="${esc(file.url)}" alt="${esc(file.device)} synchronized frame" loading="eager">`
      : `<div class="sync-frame-missing">${file.transferFailed ? 'TRANSFER FAILED' : missing ? 'FRAME DROPPED' : 'PREVIEW UNAVAILABLE'}</div>`;
    const offset = missing ? (file.transferFailed ? 'TRANSFER FAILED' : 'DROPPED') : `${deltaMs >= 0 ? '+' : ''}${deltaMs.toFixed(3)} ms`;
    const detail = missing ? (file.error || 'No frame saved') : file.actualLeaderNs;
    return `<article class="sync-frame-card"><div class="sync-frame-image">${image}</div><div class="sync-frame-head"><strong>${esc(String(file.device).toUpperCase())}</strong><span class="${missing ? 'sync-bad' : syncClass(deltaMs)}">${offset}</span></div><div class="sync-frame-time"><code>${esc(detail)}</code><small>${missing ? 'NO FILE' : `FRAME ${esc(file.frameNumber)}`}</small></div></article>`;
  }).join('');
}

async function loadSyncReview() {
  try {
    reviewData = await api('/api/sync-frames');
    reviewIndex = Math.min(reviewIndex, Math.max(0, (reviewData.frames?.length || 1) - 1));
    renderSyncReview();
    renderTransferView();
  } catch (error) {
    reviewData = { frames: [], message: error.message };
    renderSyncReview();
    renderTransferView();
    toast(error.message);
  }
}

function showReviewFrame(index) {
  reviewIndex = index;
  renderSyncReview();
}

function organizeWorkflowLayout() {
  const groups = [
    { host: '#deviceWorkflowPanels', ids: ['calibSync', 'capture', 'transfer'], active: 'calibSync' },
    { host: '#splatWorkflowPanels', ids: ['splatGen', 'splatReview'], active: 'splatGen' }
  ];
  for (const group of groups) {
    const host = $(group.host);
    for (const id of group.ids) {
      const panel = $(`#${id}`);
      panel.classList.remove('view', 'active');
      panel.classList.add('workflow-subview');
      panel.classList.toggle('active', id === group.active);
      host.appendChild(panel);
    }
  }
}

function switchDeviceTab(id) {
  $$('[data-device-tab]').forEach(button => button.classList.toggle('active', button.dataset.deviceTab === id));
  $$('#deviceWorkflowPanels > .workflow-subview').forEach(panel => panel.classList.toggle('active', panel.id === id));
  if (id === 'calibSync') loadCharucoState();
  if (id === 'transfer') loadSyncReview();
}

function switchSplatTab(id) {
  $$('[data-splat-tab]').forEach(button => button.classList.toggle('active', button.dataset.splatTab === id));
  $$('#splatWorkflowPanels > .workflow-subview').forEach(panel => panel.classList.toggle('active', panel.id === id));
  if (id === 'splatReview') {
    resizeCanvas();
    if (!playbackLoaded) initPlayback();
  }
}

function switchTab(id) {
  const deviceTabs = ['calibSync', 'capture', 'transfer'];
  const splatTabs = ['splatGen', 'splatReview'];
  const topLevel = deviceTabs.includes(id) ? 'devices' : splatTabs.includes(id) ? 'splat' : id;
  $$('.tab').forEach(button => button.classList.toggle('active', button.dataset.tab === topLevel));
  $$('.workspace > .view').forEach(view => view.classList.toggle('active', view.id === topLevel));
  if (deviceTabs.includes(id)) switchDeviceTab(id);
  if (splatTabs.includes(id)) switchSplatTab(id);
  if (topLevel === 'frameReview') loadSyncReview();
}

function formatElapsed(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${String(minutes).padStart(2, '0')}:${rest.toFixed(1).padStart(4, '0')}`;
}

function renderElapsed() {
  if (!job) return;
  const end = job.completedAt ? new Date(job.completedAt).getTime() : Date.now();
  const start = job.startedAt ? new Date(job.startedAt).getTime() : end;
  $('#captureElapsed').textContent = formatElapsed(Math.max(0, (end - start) / 1000));
  $('#dialogLogElapsed').textContent = $('#captureElapsed').textContent;
  $('#captureProgress').style.width = `${Math.max(0, Math.min(100, job.progress || 0))}%`;
}

function nsMetric(value) {
  return value == null ? '-' : `${(Number(value) / 1e6).toFixed(3)} ms`;
}

function renderCaptureMetrics() {
  const metrics = job?.captureMetrics;
  $('#captureMetrics').hidden = !metrics;
  if (!metrics) return;
  $('#metricInterval').textContent = metrics.intervalNs == null ? '-' : `${(Number(metrics.intervalNs) / 1e6).toFixed(6)} ms`;
  $('#metricMedian').textContent = nsMetric(metrics.crossPhoneSpan?.medianNs);
  $('#metricP95').textContent = nsMetric(metrics.crossPhoneSpan?.p95Ns);
  $('#metricMax').textContent = nsMetric(metrics.crossPhoneSpan?.maxNs);
  $('#phoneMetrics').innerHTML = (metrics.perPhone || []).map(phone => `
    <div class="phone-metric-row">
      <span>${esc(phone.host)}<small>${esc(phone.serial || '')}</small></span>
      <strong>${phone.saved}</strong>
      <strong>${phone.dropped}</strong>
      <code>${phone.observedIntervalNs == null ? '-' : (Number(phone.observedIntervalNs) / 1e6).toFixed(6) + ' ms'}</code>
      <span class="${phone.ok ? 'sync-good' : 'sync-bad'}">${phone.ok ? 'COMPLETE' : esc(phone.error || 'FAILED')}</span>
    </div>
  `).join('');
}

function renderCalibrationView() {
  const metrics = job?.captureMetrics;
  const intervalNs = job?.authoritativeIntervalNs ?? metrics?.intervalNs;
  $('#calibInterval').textContent = intervalNs == null ? 'AUTO' : `${(Number(intervalNs) / 1e6).toFixed(6)} ms`;
  $('#calibMedian').textContent = nsMetric(metrics?.crossPhoneSpan?.medianNs);
  $('#calibP95').textContent = nsMetric(metrics?.crossPhoneSpan?.p95Ns);
  $('#calibMax').textContent = nsMetric(metrics?.crossPhoneSpan?.maxNs);
  if ($('[data-calibration-tab="timing"]')?.classList.contains('active')) {
    $('#syncIntervalState').textContent = intervalNs == null
      ? 'Awaiting measured interval'
      : `${String(job?.intervalSource || 'measured').toUpperCase()} timing interval in leader clock domain`;
  }

  const checks = job?.preflight?.length
    ? job.preflight
    : (metrics?.perPhone || []).map(phone => ({ host: phone.host, serial: phone.serial, ok: phone.ok, error: phone.error }));
  const ready = checks.filter(check => check.ok).length;
  $('#preflightCount').textContent = checks.length ? `${ready} / ${checks.length} READY` : 'NOT RUN';
  $('#calibrationDevices').innerHTML = checks.length
    ? checks.map(check => `<div class="diagnostic-row"><b>${esc(check.host || 'UNKNOWN DEVICE')}</b><span>${esc(check.serial || 'CameraScope')}</span><em class="${check.ok ? 'sync-good' : 'sync-bad'}">${check.ok ? 'READY' : esc(check.error || 'FAILED')}</em></div>`).join('')
    : '<p class="empty-state">Run Sync Array to measure clocks and qualify the selected devices.</p>';

  const syncIds = new Set(['preflight', 'clock_sync', 'phase_alignment']);
  const workflow = (job?.workflow || []).filter(stage => syncIds.has(stage.id));
  const stages = workflow.length ? workflow : [
    { id: 'preflight', label: 'Preflight', status: 'pending' },
    { id: 'clock_sync', label: 'Clock synchronization', status: 'pending' },
    { id: 'phase_alignment', label: 'Phase alignment', status: 'pending' }
  ];
  const details = {
    preflight: 'Verify CameraScope state and device connectivity',
    clock_sync: 'Refresh leader-to-phone clock transforms',
    phase_alignment: 'Measure interval and schedule a shared phase anchor'
  };
  $('#syncPipeline').innerHTML = stages.map((stage, index) => `<div class="sync-step ${esc(stage.status)} ${stage.status === 'complete' ? 'on' : ''}"><span>${String(index + 1).padStart(2, '0')}</span><div><strong>${esc(stage.label)}</strong><small>${esc(details[stage.id] || 'Array synchronization stage')}</small></div><b>${esc(String(stage.status).toUpperCase())}</b></div>`).join('');
  const active = stages.find(stage => stage.status === 'running' || stage.status === 'failed');
  $('#syncStageState').textContent = active ? String(active.status).toUpperCase() : stages.every(stage => stage.status === 'complete') ? 'COMPLETE' : 'IDLE';
}

function renderTransferView() {
  const transfer = job?.transfer;
  const completed = Number(transfer?.completed || 0);
  const total = Number(transfer?.total || 0);
  const failed = Array.isArray(transfer?.failed) ? transfer.failed.length : Number(transfer?.failed || 0);
  const percent = total ? Math.round((completed / total) * 100) : 0;
  const session = job?.session || reviewData?.session || '-';
  $('#transferCompleted').textContent = `${completed} / ${total}`;
  $('#transferFailed').textContent = failed.toLocaleString();
  $('#transferSession').textContent = session;
  $('#transferPercent').textContent = `${percent}%`;
  $('#transferProgress').style.width = `${Math.max(0, Math.min(100, percent))}%`;
  $('#transferState').textContent = job?.state === 'running' && String(job?.phase || '').toLowerCase().includes('transfer')
    ? job.phase
    : total ? `${completed} of ${total} files ingested` : 'No transfer running';

  const frameGroups = reviewData?.frames?.length || 0;
  $('#transferDetail').innerHTML = total || frameGroups
    ? [
      ['SESSION DIRECTORY', session],
      ['FILES INGESTED', `${completed} / ${total}`],
      ['SYNCHRONIZED FRAME GROUPS', frameGroups.toLocaleString()],
      ['TRANSFER FAILURES', failed ? `${failed} REQUIRES REVIEW` : 'NONE']
    ].map(([label, value], index) => `<div class="transfer-row"><span>${esc(label)}</span><b class="${index === 3 && failed ? 'sync-bad' : ''}">${esc(value)}</b></div>`).join('')
    : '<p class="empty-state">Start Transfer Files after capture to ingest the synchronized frame sequence.</p>';
}

function renderSplatProgress() {
  const { completed, total } = splatProgress;
  $('#splatCounts').textContent = total ? `${completed} / ${total}` : '- / -';
  if (!playbackLoaded) $('#frameCount').textContent = total ? `${completed} / ${total} splat frames ready` : '0 splat frames ready';
}

async function pollSplatProgress() {
  try {
    const splats = await api('/api/splats');
    if (splats.progress) splatProgress = splats.progress;
    renderSplatProgress();
  } catch {}
}

function initPipeline(workflow = job?.workflow) {
  const stages = workflow?.length ? workflow : [
    ['preflight', 'Preflight'], ['clock_sync', 'Clock sync'], ['phase_alignment', 'Phase alignment'],
    ['capture', 'Capture'], ['processing', 'Processing'], ['transfer', 'Transfer'], ['reconstruct', 'Reconstruct'], ['complete', 'Complete']
  ].map(([id, label]) => ({ id, label, status: 'pending' }));
  $('#pipeline').innerHTML = stages.map((stage, index) => `<div class="stage ${stage.status === 'running' || stage.status === 'complete' ? 'on' : ''} ${esc(stage.status)}"><span class="num">${String(index + 1).padStart(2, '0')}</span><b>${esc(stage.label)}</b><small>${esc(String(stage.status).toUpperCase())}</small></div>`).join('');
}

function renderJob() {
  if (!job) return;
  const text = job.logs?.length ? job.logs.map(item => `[${new Date(item.time).toLocaleTimeString()}] ${item.text}`).join('\n') : 'Ready for configuration or synchronization.';
  $('#jobState').textContent = job.state.toUpperCase();
  $('#logs').textContent = text;
  $('#logs').scrollTop = $('#logs').scrollHeight;
  $('#captureJobState').textContent = job.state.toUpperCase();
  $('#capturePhase').textContent = job.failure || job.phase;
  $('#sequenceCounts').textContent = job.sequenceSaved == null ? '- / -' : `${job.sequenceSaved} / ${job.sequenceDropped}${job.sequenceExpected ? ` / ${job.sequenceExpected} expected` : ''}`;
  $('#captureLogs').textContent = text;
  $('#captureLogs').scrollTop = $('#captureLogs').scrollHeight;
  $('#dialogLogState').textContent = job.state.toUpperCase();
  $('#dialogLogState').className = job.state.toLowerCase();
  $('#dialogLogPhase').textContent = job.failure || job.phase;
  $('#dialogProcessLogs').textContent = text;
  $('#dialogProcessLogs').scrollTop = $('#dialogProcessLogs').scrollHeight;
  $('.capture-status').classList.toggle('complete', job.state === 'complete');
  $('.capture-status').classList.toggle('failed', job.state === 'failed');
  $$('#applyBtn,#syncBtn,#captureBtn,#transferBtn,#computeBtn,#fullRunBtn').forEach(button => { button.disabled = job.state === 'running'; });
  $('#stopBtn').disabled = job.state !== 'running';
  initPipeline(job.workflow);
  renderCaptureMetrics();
  renderCalibrationView();
  renderCharucoState();
  renderTransferView();
  renderCaptureControls();
  renderSplatProgress();
  renderElapsed();
}

function resizeCanvas() { viewer?.resize(); }
function playbackTime(index) {
  const seconds = index / Number(cfg?.frameRate || 30);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${String(minutes).padStart(2, '0')}:${rest.toFixed(3).padStart(6, '0')}`;
}

async function loadPlaybackSession(session) {
  playing = false;
  clearTimeout(playbackTimer);
  $('#playBtn').textContent = 'PLAY';
  $('#playbackStatus').textContent = 'LOADING SPLAT SESSION';
  $('#viewerEmpty').classList.remove('hidden');
  $('#viewerEmpty').textContent = 'LOADING SPLAT SESSION';
  playbackData = await api(`/api/playback-frames?session=${encodeURIComponent(session)}`);
  playbackIndex = 0;
  const frames = playbackData.frames || [];
  $('#timeline').max = Math.max(0, frames.length - 1);
  $('#timeline').value = 0;
  $('#currentTime').textContent = playbackTime(0);
  $('#totalTime').textContent = playbackTime(Math.max(0, frames.length - 1));
  $('#frameCount').textContent = `${frames.length} / ${playbackData.total || frames.length} splat frames ready`;
  if (!frames.length) {
    $('#playbackScene').textContent = `${session} / NO FRAMES`;
    $('#playbackStatus').textContent = 'NO COMPLETED GLB FRAMES';
    $('#viewerEmpty').textContent = 'NO COMPLETED GLB FRAMES IN THIS SESSION';
    return;
  }
  await showPlaybackFrame(0);
}

async function refreshPlaybackSessions(preferredSession) {
  const button = $('#refreshSplats');
  button.disabled = true;
  try {
    const data = await api('/api/playback-sessions');
    playbackSessions = data.sessions || [];
    const select = $('#splatSession');
    const previous = preferredSession || select.value;
    select.innerHTML = playbackSessions.map(item => `<option value="${esc(item.session)}">${esc(item.session)} / ${item.available}/${item.total} frames</option>`).join('');
    if (!playbackSessions.length) {
      playbackData = { session: null, frames: [] };
      select.innerHTML = '<option value="">NO SPLAT SESSIONS FOUND</option>';
      select.disabled = true;
      $('#frameCount').textContent = '0 splat frames ready';
      $('#playbackStatus').textContent = 'NO COMPLETED GLB FRAMES';
      $('#viewerEmpty').classList.remove('hidden');
      $('#viewerEmpty').textContent = 'SELECT OR GENERATE A SPLAT SESSION';
      return;
    }
    select.disabled = false;
    const chosen = playbackSessions.some(item => item.session === previous) ? previous : data.defaultSession;
    select.value = chosen;
    await loadPlaybackSession(chosen);
  } finally {
    button.disabled = false;
  }
}

async function initPlayback() {
  try {
    if (!viewer) viewer = new SplatViewer($('#splatCanvas'));
    playbackLoaded = true;
    await refreshPlaybackSessions();
  } catch (error) {
    $('#playbackStatus').textContent = 'VIEWER ERROR';
    $('#viewerEmpty').textContent = error.message;
    toast(error.message);
  }
}

async function showPlaybackFrame(index) {
  const frames = playbackData.frames || [];
  if (!frames.length || !viewer) return;
  playbackIndex = Math.max(0, Math.min(index, frames.length - 1));
  const frame = frames[playbackIndex];
  const player = $('.player');
  $('#timeline').value = playbackIndex;
  $('#currentTime').textContent = playbackTime(playbackIndex);
  $('#playbackScene').textContent = `${playbackData.session} / FRAME ${String(frame.index + 1).padStart(6, '0')} / ${String(playbackData.total || frames.length).padStart(6, '0')}`;
  $('#playbackStatus').textContent = 'LOADING GLB POINT CLOUD';
  player.classList.add('loading');
  try {
    const applied = await viewer.load(frame.url);
    if (!applied) return;
    $('#viewerEmpty').classList.add('hidden');
    $('#playbackStatus').textContent = `${viewer.count.toLocaleString()} POINTS${frame.groupedLeaderNs == null ? '' : ` / LEADER ${frame.groupedLeaderNs}`}`;
    viewer.prefetch(frames[playbackIndex + 1]?.url);
  } catch (error) {
    $('#viewerEmpty').classList.remove('hidden');
    $('#viewerEmpty').textContent = error.message;
    $('#playbackStatus').textContent = 'FRAME LOAD FAILED';
  } finally {
    player.classList.remove('loading');
  }
}

async function advancePlayback() {
  if (!playing) return;
  if (playbackIndex >= playbackData.frames.length - 1) {
    playing = false;
    $('#playBtn').textContent = 'PLAY';
    return;
  }
  await showPlaybackFrame(playbackIndex + 1);
  if (playing) playbackTimer = setTimeout(advancePlayback, 125);
}

function togglePlayback() {
  if (!playbackData.frames.length) return;
  playing = !playing;
  $('#playBtn').textContent = playing ? 'PAUSE' : 'PLAY';
  clearTimeout(playbackTimer);
  if (playing) {
    if (playbackIndex >= playbackData.frames.length - 1) playbackIndex = -1;
    advancePlayback();
  }
}

async function boot() {
  cfg = await api('/api/config');
  job = await api('/api/job');
  organizeWorkflowLayout();
  renderCameras();
  renderCaptureControls();
  renderJob();
  $('#cameraFacing').value = cfg.cameraFacing || 'rear';
  $('#captureKind').value = 'yuv-jpeg';
  $$('.tab').forEach(button => { button.onclick = () => switchTab(button.dataset.tab); });
  $$('[data-device-tab]').forEach(button => { button.onclick = () => switchDeviceTab(button.dataset.deviceTab); });
  $$('[data-splat-tab]').forEach(button => { button.onclick = () => switchSplatTab(button.dataset.splatTab); });
  $('#settingsBtn').onclick = settings;
  $('#popoutLogBtn').onclick = popOutProcessLog;
  $('#closeProcessLogBtn').onclick = () => $('#processLogDialog').close();
  $('#saveSettings').onclick = save;
  $$('[data-settings-tab]').forEach(button => { button.onclick = () => switchSettingsTab(button.dataset.settingsTab); });
  $$('[data-calibration-tab]').forEach(button => { button.onclick = () => switchCalibrationTab(button.dataset.calibrationTab); });
  $('#startCharucoSessionBtn').onclick = startCharucoSession;
  $('#captureCharucoPoseBtn').onclick = captureCharucoPose;
  $('#finishCharucoSessionBtn').onclick = finishCharucoSession;
  $('#cancelCharucoSessionBtn').onclick = cancelCharucoSession;
  $('#runCalibrationBtn').onclick = runCalibrationSolve;
  $('#runRecalibrationBtn').onclick = runQuickRecalibration;
  $('#calibrationSessionSelect').onchange = renderCalibrationResult;
  $('#recalibrationSessionSelect').onchange = renderRecalibrationControls;
  $('#recalibrationCameraSelect').onchange = renderRecalibrationControls;
  $('#splatCalibrationSession').onchange = renderSplatCalibrationProfiles;
  $('#useCalibratedCameras').onchange = renderSplatCalibrationProfiles;
  $('#splatInputSession').onchange = renderSplatInputs;
  $('#splatFrameScope').onchange = renderSplatInputs;
  $('#splatInputFrame').onchange = renderSplatInputs;
  $('#refreshSplatInputs').onclick = loadSplatInputs;
  $('#captureSingleSplatFrame').onclick = () => run('capture-transfer', true);
  $('#connectMidiBtn').onclick = connectMidi;
  $('#midiInput').onchange = event => bindMidiInput(event.target.value);
  $('#clearMidiMappingsBtn').onclick = () => {
    midiMappings = {};
    midiLearnAction = null;
    saveMidiMappings();
    renderMidiMappings();
    toast('MIDI MAPPINGS CLEARED');
  };
  $$('.charuco-fields input,.charuco-fields select').forEach(control => { control.oninput = updateCharucoSummary; });
  $('#refreshColorBtn').onclick = loadColorFleet;
  $('#applyColorBtn').onclick = applyColorFleet;
  $('#resetColorBtn').onclick = resetColorFleet;
  $('#syncAutoColorBtn').onclick = syncAutomaticColor;
  for (const id of ['awbMode', 'colorCorrectionMode', 'tonemapMode']) $(`#${id}`).onchange = updateColorControlVisibility;
  $('#gatewayBtn').onclick = startGateway;
  $('#wakeBtn').onclick = relaunchPhones;
  $('#cameraFacing').onchange = changeCamera;
  $('#applyBtn').onclick = () => run('apply', true);
  $('#syncBtn').onclick = () => run('sync', true);
  $('#captureBtn').onclick = () => run('capture', true);
  $('#transferBtn').onclick = () => run('transfer', true);
  $('#computeBtn').onclick = () => run('compute', true);
  $('#fullRunBtn').onclick = () => run('full');
  $('#stopBtn').onclick = stopWorkflow;
  $('#refreshReview').onclick = loadSyncReview;
  $('#reviewPrev').onclick = () => showReviewFrame(reviewIndex - 1);
  $('#reviewNext').onclick = () => showReviewFrame(reviewIndex + 1);
  $('#reviewScrubber').oninput = event => showReviewFrame(Number(event.target.value));
  window.addEventListener('keydown', event => {
    if (!$('#frameReview').classList.contains('active')) return;
    if (event.key === 'ArrowLeft' && reviewIndex > 0) showReviewFrame(reviewIndex - 1);
    if (event.key === 'ArrowRight' && reviewIndex < (reviewData.frames?.length || 0) - 1) showReviewFrame(reviewIndex + 1);
  });
  $('#sessionPrefix').oninput = event => {
    $('#capturePlanSession').textContent = event.target.value.trim() || 'multi-phone-splat';
  };
  $('#frameCountInput').oninput = event => {
    const frames = Math.max(1, Math.min(300, Number(event.target.value) || 1));
    $('#capturePlanFrames').textContent = frames;
    $('#capturePlanExpected').textContent = (selectedPhoneCount() * frames).toLocaleString();
  };
  $$('[data-step]').forEach(button => {
    button.onclick = () => {
      const key = button.dataset.step;
      const direction = Number(button.dataset.dir);
      const step = key === 'exposureMs' ? 0.5 : key === 'iso' ? 25 : 1;
      cfg[key] = Math.max(key === 'iso' ? 25 : 1, Number(cfg[key]) + direction * step);
      renderCameras();
    };
  });
  $('#splatSession').onchange = event => loadPlaybackSession(event.target.value).catch(error => toast(error.message));
  $('#refreshSplats').onclick = () => refreshPlaybackSessions($('#splatSession').value).catch(error => toast(error.message));
  $('#playBtn').onclick = togglePlayback;
  $('#timeline').oninput = event => showPlaybackFrame(Number(event.target.value));
  $('#resetViewBtn').onclick = () => viewer?.reset();
  window.onresize = resizeCanvas;
  setInterval(async () => {
    try {
      job = await api('/api/job');
      renderJob();
    } catch {}
  }, 800);
  setInterval(renderElapsed, 100);
  await loadSyncReview();
  await loadCharucoState();
  await loadCalibrationPipeline();
  await loadSplatInputs();
  await pollSplatProgress();
  setInterval(pollSplatProgress, 1500);
  setInterval(loadCharucoState, 2000);
  setInterval(loadCalibrationPipeline, 2000);
  setInterval(loadSplatInputs, 2000);
  try {
    const gateway = await api('/api/gateway');
    if (gateway.running) {
      $('#gatewayBtn').textContent = 'CONNECT PHONE STREAMS';
      $('#gatewayBtn').classList.add('live');
    }
  } catch {}
  pollGateway();
  setInterval(pollGateway, 2000);
  setInterval(() => { $('#clock').textContent = new Date().toLocaleTimeString('en-US', { hour12: false }); }, 1000);
}

boot().catch(error => toast(error.message));
