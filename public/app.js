window.__dashboardAppLoaded = true;
let cfg;
let job;
let playing = false;
let reviewData = { frames: [] };
let reviewIndex = 0;
let splatProgress = { session: null, completed: 0, total: 0, percent: 0 };
let splatInputData = { defaultSession: null, sessions: [] };
let viewer = null;
let da3Review = null;
let pointViewer = null;
let cudaViewer = null;
let activePlaybackViewer = null;
let playbackSessions = [];
let playbackData = { session: null, frames: [] };
let playbackIndex = 0;
let playbackTimer = 0;
let playbackLoaded = false;
let lastPlaybackProgressCompleted = -1;
let lastIndexedJobCompletion = null;
let colorFleet = { phones: [], mixedFields: [], total: 0, online: 0, failed: 0 };
let charucoData = { configured: {}, session: null, phones: [] };
const dirtyCharucoControls = new Set();
let calibrationData = { sessions: [], job: { state: 'idle' } };
let skeletonRuns = [];
let skeletonData = { frames: [] };
let skeletonViewer = null;
let skeletonIndex = 0;
let skeletonPlaying = false;
let skeletonTimer = 0;
let bodyVisible = false;
let dynamic4dData = { sessions: [], calibrationProfiles: [], runs: [] };
let dynamic4dRunData = { run: null, audit: null, dataset: null, staticReport: null, hullReport: null, dynamicReport: null };
let dynamicMaskReviewToken = 0;
let dynamic4dFrameIndex = 0;
let playbackStartedAt = 0;
let playbackStartIndex = 0;
let midiAccess = null;
let midiInput = null;
let midiLearnAction = null;
let midiLastTrigger = { key: null, at: 0 };
let configurationReviewToken = null;

const MIDI_STORAGE_KEY = 'synced-splat-midi-mappings-v1';
const SPLAT_UP_AXIS_STORAGE_KEY = 'synced-splat-scene-up-axis-v1';
const SPLAT_DENSITY_STORAGE_KEY = 'synced-splat-pseudo4d-density-v1';
const MIDI_ACTIONS = [
  ['tab_devices', '01 Devices'],
  ['tab_calibSync', '01.1 Calibration'],
  ['tab_synchronization', '01.2 Synchronization'],
  ['tab_capture', '01.3 Capture and Transfer'],
  ['tab_transfer', '01.3 Capture and Transfer (legacy)'],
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
  cfg.exposureMs = Math.max(0.1, Math.min(100, Number(cfg.exposureMs) || 8));
  cfg.iso = Math.max(25, Math.min(1600, Math.round(Number(cfg.iso) || 100)));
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
  $('#exposureMsInput').value = Number(cfg.exposureMs).toFixed(1).replace(/\.0$/, '');
  $('#isoInput').value = cfg.iso;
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
  cfg.exposureMs = Math.max(0.1, Math.min(100, Number($('#exposureMsInput').value) || Number(cfg.exposureMs) || 8));
  $('#exposureMsInput').value = Number(cfg.exposureMs).toFixed(1).replace(/\.0$/, '');
  cfg.iso = Math.max(25, Math.min(1600, Math.round(Number($('#isoInput').value) || Number(cfg.iso) || 100)));
  $('#isoInput').value = cfg.iso;
  cfg.alignBeforeCapture = $('#alignBeforeCapture').checked;
  cfg.wakeBeforeCapture = $('#wakeBeforeCapture').checked;
  cfg.captureKind = 'yuv-jpeg';
}

function switchSettingsTab(id) {
  $$('[data-settings-tab]').forEach(button => button.classList.toggle('active', button.dataset.settingsTab === id));
  $$('[data-settings-panel]').forEach(panel => panel.classList.toggle('active', panel.dataset.settingsPanel === id));
}

function switchCalibrationTab(id) {
  $$('#calibSync [data-calibration-tab]').forEach(button => button.classList.toggle('active', button.dataset.calibrationTab === id));
  $$('#calibSync [data-calibration-panel]').forEach(panel => panel.classList.toggle('active', panel.dataset.calibrationPanel === id));
  const context = { charuco: 'Synchronized board acquisition', results: 'Intrinsics, rig poses, and fixed tag map', recalibrate: 'Single-camera pose recovery from fixed tags' };
  $('#calibrationContext').textContent = context[id] || '';
  if (id === 'results' || id === 'recalibrate') loadCalibrationPipeline();
}

function openParticipantPreview() {
  const width = Math.max(900, Math.min(1600, screen.availWidth));
  const height = Math.max(600, Math.min(1000, screen.availHeight));
  const preview = window.open('/participant-preview.html', 'rig-participant-preview', `popup=yes,width=${width},height=${height},left=40,top=40`);
  if (!preview) toast('ALLOW POP-UPS TO OPEN THE PARTICIPANT WINDOW');
  else preview.focus();
}

async function wakeParticipantPreview(button = $('#wakeParticipantPreviewBtn')) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'WAKING PHONE...';
  try {
    await api('/api/participant-preview/wake', { method:'POST', body:'{}' });
    toast('PARTICIPANT PREVIEW PHONE IS AWAKE');
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; button.textContent = original; }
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
    batchPoseCount: Math.max(1, Math.min(300, Number($('#charucoBatchPoseCount').value) || 20)),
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
    charucoAutoIntervalSec: Number(charucoData.autoCapture?.intervalMs || 2000) / 1000,
    charucoBatchPoseCount: Number(charucoData.autoCapture?.poseCount || 20)
  };
  for (const [id, value] of Object.entries(fields)) {
    const control = $(`#${id}`);
    if (!dirtyCharucoControls.has(id) && document.activeElement !== control) control.value = value;
  }
  if (!dirtyCharucoControls.has('charucoDictionaryName')) {
    $('#charucoDictionaryName').value = configured.dictionaryName || 'DICT_4X4_50';
  }
  const reference = $('#charucoReferenceCamera');
  const currentReference = reference.value || configured.referenceCameraId;
  reference.innerHTML = phones.map(phone => `<option value="${esc(phone.id)}">${esc(phone.name)} / ${esc(phone.serial)}</option>`).join('');
  reference.value = phones.some(phone => phone.id === currentReference) ? currentReference : phones[0]?.id || '';
  const resumeSelect = $('#charucoResumeSession');
  const currentResumeSession = resumeSelect.value;
  const resumableSessions = charucoData.resumableSessions || [];
  resumeSelect.innerHTML = resumableSessions.length ? resumableSessions.map(item => `
    <option value="${esc(item.id)}">${esc(item.id)} / ${item.poseCount} POSES${item.status === 'cancelled' ? ' / CANCELLED' : ''}${item.needsResolve ? ' / NEEDS RE-SOLVE' : ''}</option>
  `).join('') : '<option value="">NO SAVED SESSION</option>';
  if (resumableSessions.some(item => item.id === currentResumeSession)) resumeSelect.value = currentResumeSession;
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
  $('#resumeCharucoSessionBtn').disabled = activeSession || running || !resumeSelect.value;
  $('#captureCharucoPoseBtn').disabled = true;
  $('#captureCharucoPoseBtn').textContent = autoActive || running ? 'POSE CAPTURE CYCLE RUNNING' : 'POSE SEQUENCE COMPLETE';
  $('#captureCharucoPoseBtn').classList.remove('danger-action');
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
    dirtyCharucoControls.clear();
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

async function resumeCharucoSession() {
  const sessionId = $('#charucoResumeSession').value;
  if (!sessionId) return toast('SELECT A COMPLETED CHARUCO SESSION');
  if (!window.confirm(`Continue ${sessionId}?\n\nExisting images will be retained. Only newly captured poses will be transferred.`)) return;
  try {
    charucoData = await api('/api/calibration/charuco/session/resume', {
      method: 'POST',
      body: JSON.stringify({
        sessionId,
        autoCaptureIntervalMs: Math.round(Number($('#charucoAutoIntervalSec').value) * 1000),
        batchPoseCount: Math.max(1, Math.min(300, Number($('#charucoBatchPoseCount').value) || 20))
      })
    });
    dirtyCharucoControls.clear();
    renderCharucoState();
    toast(`REOPENING CHARUCO SESSION ${sessionId}`);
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
  const enabled = $('#splatPoseSource').value === 'calibrated';
  $('#useCalibratedCameras').checked = enabled;
  const current = select.value;
  const profiles = (calibrationData.sessions || []).filter(session => session.summary?.referenceTagMapped);
  select.innerHTML = profiles.length
    ? profiles.map(session => {
      const updates = Object.keys(session.summary.activePoseUpdates || {}).length;
      return `<option value="${esc(session.id)}">${esc(session.id)} / ${session.needsResolve ? 'NEEDS RE-SOLVE' : esc(String(session.summary.status).toUpperCase())}${updates ? ` / ${updates} UPDATED POSE${updates === 1 ? '' : 'S'}` : ''}</option>`;
    }).join('')
    : '<option value="">NO TAG0 CALIBRATION PROFILE</option>';
  if (profiles.some(session => session.id === current)) select.value = current;
  const selected = profiles.find(session => session.id === select.value);
  select.disabled = !enabled || !profiles.length;
  const updateCount = Object.keys(selected?.summary?.activePoseUpdates || {}).length;
  $('#splatCalibrationStatus').textContent = enabled && selected
    ? `TAG0 CALIBRATED / ${selected.needsResolve ? 'NEEDS RE-SOLVE' : String(selected.summary.status).toUpperCase()}${updateCount ? ` / ${updateCount} POSE UPDATED` : ''}`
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

  const reviewSessionSelect = $('#reviewSessionSelect');
  const currentReviewSession = reviewSessionSelect.value;
  reviewSessionSelect.innerHTML = sessions.length
    ? sessions.map(session => `<option value="${esc(session.session)}">${esc(session.session)} / ${session.frameCount} ${session.frameCount === 1 ? 'FRAME' : 'FRAMES'}</option>`).join('')
    : '<option value="">NO TRANSFERRED CAPTURE</option>';
  if (sessions.some(session => session.session === currentReviewSession)) reviewSessionSelect.value = currentReviewSession;
  else if (sessions.some(session => session.session === splatInputData.defaultSession)) reviewSessionSelect.value = splatInputData.defaultSession;
  reviewSessionSelect.disabled = !sessions.length;

  const selected = sessions.find(session => session.session === sessionSelect.value);
  renderDa3CameraChoices(selected);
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

async function loadSplatInputs(session = $('#splatInputSession')?.value || null) {
  try {
    const query = session ? `?session=${encodeURIComponent(session)}` : '';
    splatInputData = await api(`/api/splat-inputs${query}`);
    renderSplatInputs();
  } catch (error) {
    toast(error.message);
  }
}

function renderCalibrationPipeline() {
  const sessions = calibrationData.sessions || [];
  const jobState = calibrationData.job || { state: 'idle' };
  for (const id of ['calibrationSessionSelect', 'recalibrationSessionSelect', 'validationSessionSelect', 'selectiveRecalibrationSession', 'rebuildTagMapSessionSelect']) {
    const select = $(`#${id}`);
    const current = select.value;
    const available = ['recalibrationSessionSelect', 'validationSessionSelect', 'selectiveRecalibrationSession', 'rebuildTagMapSessionSelect'].includes(id) ? sessions.filter(session => session.summary) : sessions;
    select.innerHTML = available.length ? available.map(session => `<option value="${esc(session.id)}">${esc(session.id)} / ${session.transferredPoses} POSES${session.needsResolve ? ' / NEEDS RE-SOLVE' : ''}</option>`).join('') : '<option value="">NO TRANSFERRED SESSION</option>';
    if (available.some(session => session.id === current)) select.value = current;
  }
  renderSplatCalibrationProfiles();
  renderCalibrationResult();
  renderRecalibrationControls();
  renderFullArrayRecalibrationControls();
  renderCalibrationValidation();
  renderSelectiveRecalibration();
  renderTagMapRebuild();
  const running = jobState.state === 'running';
  $('#runCalibrationBtn').disabled = running || job?.state === 'running' || !sessions.length || selectedCalibrationSession()?.status !== 'captured';
  $('#runRecalibrationBtn').disabled = running || !selectedCalibrationSession('recalibrationSessionSelect');
  $('#runFullArrayRecalibrationBtn').disabled = running || !selectedCalibrationSession('recalibrationSessionSelect');
  $('#validateCalibrationBtn').disabled = running || !selectedCalibrationSession('validationSessionSelect');
  $('#runSelectiveRecalibrationBtn').disabled = running || !selectedCalibrationSession('selectiveRecalibrationSession') || !$$('#selectiveRecalibrationCameras input:checked').length;
  $('#calibrationSolveState').textContent = jobState.mode === 'solve' ? String(jobState.state).toUpperCase() : 'IDLE';
  $('#calibrationSolveState').className = jobState.mode === 'solve' && jobState.state === 'failed' ? 'sync-bad' : running && jobState.mode === 'solve' ? 'sync-warn' : jobState.mode === 'solve' && jobState.state === 'complete' ? 'sync-good' : '';
  $('#quickRecalibrationState').textContent = jobState.mode === 'recalibrate' ? String(jobState.state).toUpperCase() : 'IDLE';
  $('#quickRecalibrationState').className = jobState.mode === 'recalibrate' && jobState.state === 'failed' ? 'sync-bad' : running && jobState.mode === 'recalibrate' ? 'sync-warn' : jobState.mode === 'recalibrate' && jobState.state === 'complete' ? 'sync-good' : '';
  $('#fullArrayRecalibrationState').textContent = jobState.mode === 'recalibrate-array' ? String(jobState.state).toUpperCase() : 'IDLE';
  $('#fullArrayRecalibrationState').className = jobState.mode === 'recalibrate-array' && jobState.state === 'failed' ? 'sync-bad' : running && jobState.mode === 'recalibrate-array' ? 'sync-warn' : jobState.mode === 'recalibrate-array' && jobState.state === 'complete' ? 'sync-good' : '';
}

function renderSelectiveRecalibration() {
  const session = selectedCalibrationSession('selectiveRecalibrationSession');
  const container = $('#selectiveRecalibrationCameras');
  const previous = new Map($$('#selectiveRecalibrationCameras input').map(input => [input.value, input.checked]));
  container.innerHTML = session?.cameras?.length ? session.cameras.map(camera => `
    <label><input type="checkbox" value="${esc(camera.id)}" ${previous.get(camera.id) ? 'checked' : ''}><span>${esc(camera.id.toUpperCase())}</span></label>
  `).join('') : '<p class="empty-state">NO CALIBRATED CAMERAS</p>';
  const updateSelection = () => {
    const count = $$('#selectiveRecalibrationCameras input:checked').length;
    $('#selectiveRecalibrationCount').textContent = String(count);
    $('#runSelectiveRecalibrationBtn').disabled = calibrationData.job?.state === 'running' || !session || count === 0;
  };
  $$('#selectiveRecalibrationCameras input').forEach(input => { input.onchange = updateSelection; });
  updateSelection();
  const active = calibrationData.job?.mode === 'recalibrate-selected' && calibrationData.job?.sessionId === session?.id;
  const result = active ? calibrationData.job.result : null;
  const state = active ? String(calibrationData.job.state).toUpperCase() : 'IDLE';
  $('#selectiveRecalibrationBase').textContent = session?.id || 'NONE';
  $('#selectiveRecalibrationState').textContent = state;
  $('#selectiveRecalibrationState').className = state === 'FAILED' ? 'sync-bad' : state === 'RUNNING' ? 'sync-warn' : state === 'COMPLETE' ? 'sync-good' : '';
  $('#selectiveRecalibrationResultState').textContent = result ? String(result.status).toUpperCase() : 'NOT RUN';
  $('#selectiveRecalibrationResultState').className = result?.status === 'ready' ? 'sync-good' : result ? 'sync-bad' : '';
  $('#selectiveRecalibrationOutputState').textContent = result?.derivedSessionId || (result ? 'BASE UNCHANGED' : 'NEW PROFILE');
  const rows = result ? Object.entries(result.cameras || {}) : [];
  $('#selectiveRecalibrationResults').innerHTML = rows.length ? `
    <div class="full-array-quality-header" aria-hidden="true"><span>CAMERA</span><span>SOURCE</span><span>TAGS</span><span>RMS</span><span>DELTA</span><span>STATUS</span></div>
    ${rows.map(([cameraId, camera]) => `
      <div class="full-array-quality-row">
        <strong>${esc(cameraId.toUpperCase())}</strong>
        <span>${camera.status === 'retained' ? 'BASE PROFILE' : 'NEW CAPTURE'}</span>
        <span>${camera.usedTagIds?.length ?? '-'}</span>
        <code>${Number.isFinite(camera.rmsReprojectionErrorPx) ? `${camera.rmsReprojectionErrorPx.toFixed(3)} PX` : '-'}</code>
        <span>${Number.isFinite(camera.positionDeltaM) ? `${(camera.positionDeltaM * 100).toFixed(1)} CM / ${camera.rotationDeltaDeg.toFixed(1)} DEG` : '-'}</span>
        <b class="${['ready', 'retained'].includes(camera.status) ? 'sync-good' : 'sync-bad'}">${esc(String(camera.failure || camera.status).toUpperCase())}</b>
      </div>`).join('')}
  ` : `<p class="empty-state">${esc(active && calibrationData.job.failure || 'Select moved cameras and keep at least half of the unchanged cameras viewing the fixed AprilTags.')}</p>`;
}

function deselectAllPhones() {
  cfg.phones.forEach(phone => { phone.enabled = false; });
  $$('[data-phone-select]').forEach(input => {
    input.checked = false;
    input.closest('.cam')?.classList.add('excluded');
  });
  updateSelectedCount();
  toast('ALL PHONES DESELECTED / SELECT ONE CAMERA TO RELAUNCH');
}

function renderTagMapRebuild() {
  const session = selectedCalibrationSession('rebuildTagMapSessionSelect');
  const active = calibrationData.job?.mode === 'rebuild-tag-map' && calibrationData.job?.sessionId === session?.id;
  const result = active ? calibrationData.job.result : null;
  const state = active ? String(calibrationData.job.state).toUpperCase() : 'IDLE';
  $('#rebuildTagMapState').textContent = state;
  $('#rebuildTagMapState').className = state === 'FAILED' ? 'sync-bad' : state === 'RUNNING' ? 'sync-warn' : state === 'COMPLETE' ? 'sync-good' : '';
  $('#rebuildTagMapResultState').textContent = result ? String(result.status).toUpperCase() : 'NOT RUN';
  $('#rebuildTagMapResultState').className = result?.status === 'ready' ? 'sync-good' : result ? 'sync-warn' : '';
  $('#rebuildTagMapBtn').disabled = calibrationData.job?.state === 'running' || !session;
  $('#rebuildTagMapResult').innerHTML = result ? `<div class="recalibration-result">
    <strong>${esc(result.derivedSessionId || 'CANDIDATE REJECTED')}</strong>
    <b class="${result.status === 'ready' ? 'sync-good' : 'sync-warn'}">${esc(String(result.status).toUpperCase())}</b>
    <span>${result.aprilTagsReady ?? 0} OF ${result.aprilTagsMapped ?? 0} TAGS READY</span>
    <span>WORLD ${esc(String(result.coordinateFrame || '-').toUpperCase())}</span>
  </div>` : `<p class="empty-state">${esc(active && calibrationData.job.failure || 'The new profile is accepted only when it contains a robust multiview reference tag.')}</p>`;
}

function renderCalibrationValidation() {
  const session = selectedCalibrationSession('validationSessionSelect');
  const result = calibrationData.job?.mode === 'validate' && calibrationData.job?.sessionId === session?.id
    ? calibrationData.job.result : session?.validations?.[0];
  const state = calibrationData.job?.mode === 'validate' ? String(calibrationData.job.state).toUpperCase() : 'IDLE';
  $('#validationProfile').textContent = session?.id || 'NONE';
  $('#calibrationValidationState').textContent = state;
  $('#calibrationValidationState').className = state === 'FAILED' ? 'sync-bad' : state === 'RUNNING' ? 'sync-warn' : state === 'COMPLETE' ? 'sync-good' : '';
  $('#validationPassCount').textContent = result ? `${result.passCameraCount} / ${result.cameraCount}` : '-';
  const threshold = Number(result?.passThresholdRmsPx ?? $('#validationPassRmsPx').value ?? 1.5);
  $('#validationThresholdSummary').textContent = `${threshold.toFixed(1)} PX`;
  $('#validationResultState').textContent = result ? String(result.status).toUpperCase() : 'NOT RUN';
  $('#validationOverallState').textContent = result ? String(result.status).toUpperCase() : 'NOT RUN';
  $('#validationOverallState').className = result?.status === 'pass' ? 'sync-good' : result ? 'sync-bad' : '';
  const rows = Object.entries(result?.cameras || {});
  $('#validationCameraQuality').innerHTML = rows.length ? `
    <div class="full-array-quality-header" aria-hidden="true"><span>CAMERA</span><span>READY / DETECTED</span><span>RMS</span><span>IMAGE</span><span>STATUS</span></div>
    ${rows.map(([cameraId, camera]) => `
      <div class="full-array-quality-row">
        <strong>${esc(cameraId.toUpperCase())}</strong>
        <span title="READY: ${esc((camera.readyMappedTagIds || []).join(', ') || 'NONE')} / DETECTED: ${esc((camera.detectedTagIds || []).join(', ') || 'NONE')}">${camera.mappedTagsSeen ?? 0} / ${camera.detectedTagsSeen ?? camera.mappedTagsSeen ?? 0}</span>
        <code>${Number.isFinite(camera.rmsReprojectionErrorPx) ? `${camera.rmsReprojectionErrorPx.toFixed(3)} PX` : '-'}</code>
        <span title="${esc(camera.imagePath || '')}">${camera.imagePath ? 'CAPTURED' : '-'}</span>
        <b class="${camera.status === 'pass' ? 'sync-good' : 'sync-bad'}">${esc(String(camera.status).toUpperCase())}</b>
      </div>`).join('')}
  ` : `<p class="empty-state">${esc(calibrationData.job?.mode === 'validate' && calibrationData.job?.failure || 'Run validation with the fixed AprilTags visible to every phone.')}</p>`;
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
  $('#calibrationProfileStatus').textContent = session?.needsResolve ? 'NEEDS RE-SOLVE' : summary ? String(summary.status).toUpperCase() : 'NOT SOLVED';
  $('#calibrationWorldOrigin').value = summary?.coordinateFrame ? String(summary.coordinateFrame).toUpperCase() : 'AUTO / TAG 0 PREFERRED';
  $('#runCalibrationBtn').textContent = session?.needsResolve ? `RE-SOLVE WITH ${session.transferredPoses} POSES` : 'GENERATE CALIBRATION PROFILE';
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
  const solveFailure = calibrationData.job?.mode === 'solve' && calibrationData.job?.sessionId === session?.id && calibrationData.job?.state === 'failed'
    ? calibrationData.job.failure : null;
  $('#calibrationOutputs').innerHTML = solveFailure
    ? `<div class="recalibration-result"><b class="sync-bad">CALIBRATION FAILED</b><span>${esc(calibrationData.job.phase || 'Solver failed')}</span><code>${esc(solveFailure)}</code></div>`
    : Object.keys(outputs).length ? Object.entries(outputs).map(([name, file]) => `<div class="calibration-output-row"><strong>${esc(name.toUpperCase())}</strong><code title="${esc(file)}">${esc(file)}</code></div>`).join('') : '<p class="empty-state">Select a transferred session.</p>';
}

function renderRecalibrationControls() {
  const session = selectedCalibrationSession('recalibrationSessionSelect');
  const cameraSelect = $('#recalibrationCameraSelect');
  const current = cameraSelect.value;
  cameraSelect.innerHTML = session?.cameras?.length ? session.cameras.map(camera => `<option value="${esc(camera.id)}">${esc((camera.name || camera.id).toUpperCase())} / ${esc(camera.serial || camera.ip)}</option>`).join('') : '<option value="">NO CALIBRATED CAMERA</option>';
  if (session?.cameras?.some(camera => camera.id === current)) cameraSelect.value = current;
  $('#recalibrationProfile').textContent = session?.id || 'NONE';
  $('#recalibrationCameraState').textContent = cameraSelect.value ? cameraSelect.value.toUpperCase() : '-';
  const resultSelect = $('#recalibrationResultSelect');
  const currentResult = resultSelect.value;
  const candidates = (session?.recalibrations || []).filter(result => result.cameraId === cameraSelect.value);
  resultSelect.innerHTML = candidates.length ? candidates.map(result => `
    <option value="${esc(result.fileName)}">${esc(new Date(result.createdAt).toLocaleString())} / ${esc(String(result.status).toUpperCase())}${result.active ? ' / ACTIVE' : ''}</option>
  `).join('') : '<option value="">NO RECALIBRATION RESULTS</option>';
  if (candidates.some(result => result.fileName === currentResult)) resultSelect.value = currentResult;
  const result = candidates.find(item => item.fileName === resultSelect.value) || null;
  $('#recalibrationTagCount').textContent = result?.usedTagIds?.length ?? '-';
  $('#recalibrationResultState').textContent = calibrationData.job?.mode === 'recalibrate' ? String(calibrationData.job.state).toUpperCase() : 'IDLE';
  const positionCm = Number.isFinite(result?.positionDeltaM) ? result.positionDeltaM * 100 : null;
  const rotationDeg = Number.isFinite(result?.rotationDeltaDeg) ? result.rotationDeltaDeg : null;
  const rejected = result?.rejectedTags || [];
  const active = Boolean(result?.derivedSessionId);
  $('#recalibrationActiveState').textContent = active ? 'ACTIVE FOR SPLATS' : result ? 'CANDIDATE' : 'NOT ACTIVE';
  $('#recalibrationActiveState').className = active ? 'sync-good' : result ? 'sync-warn' : '';
  $('#promoteRecalibrationBtn').disabled = !result || result.status !== 'ready' || active || calibrationData.job?.state === 'running';
  $('#promoteRecalibrationBtn').textContent = active ? 'POSE ACTIVE FOR SPLATS' : 'USE POSE FOR SPLATS';
  $('#recalibrationOutput').innerHTML = result ? `
    <div class="recalibration-result">
      <strong>${esc(result.cameraId.toUpperCase())}</strong><b class="${result.status === 'ready' ? 'sync-good' : 'sync-warn'}">${esc(result.status.toUpperCase())}</b>
      <span>DELTA ${positionCm == null ? '-' : `${positionCm.toFixed(2)} CM`} / ${rotationDeg == null ? '-' : `${rotationDeg.toFixed(2)} DEG`}</span>
      <span>RMS ${Number.isFinite(result.rmsReprojectionErrorPx) ? `${result.rmsReprojectionErrorPx.toFixed(3)} PX` : '-'} / ${result.inlierCornerCount ?? '-'} OF ${result.totalCornerCount ?? '-'} CORNERS</span>
      <span>TAGS USED ${esc(result.usedTagIds.join(', ') || '-')} / REJECTED ${esc(rejected.map(item => item.tagId).join(', ') || '-')}</span>
      <span>ARRAY ${result.readyStationaryCameraCount ?? 0} / ${result.stationaryCameraCount ?? 0} STATIONARY CAMERAS READY</span>
      <span>PROFILE STATE ${active ? 'THIS POSE IS USED BY SPLAT GEN' : 'BASE EXTRINSIC IS STILL ACTIVE'}</span>
      <code>${esc(result.outputPath)}</code>
    </div>
  ` : `<p class="empty-state">${esc(calibrationData.job?.mode === 'recalibrate' && calibrationData.job?.failure || 'The array capture will validate mapped tags and recover the selected camera pose.')}</p>`;
}

function renderFullArrayRecalibrationControls() {
  const session = selectedCalibrationSession('recalibrationSessionSelect');
  const candidates = session?.fullArrayRecalibrations || [];
  const select = $('#fullArrayResultSelect');
  const current = select.value;
  select.innerHTML = candidates.length ? candidates.map(result => `
    <option value="${esc(result.id)}">${esc(new Date(result.createdAt).toLocaleString())} / ${result.readyCameraCount} OF ${result.cameraCount} READY${result.active ? ' / ACTIVE' : ''}</option>
  `).join('') : '<option value="">NO FULL-ARRAY RESULTS</option>';
  if (candidates.some(result => result.id === current)) select.value = current;
  const result = candidates.find(item => item.id === select.value) || null;
  const active = Boolean(result?.active);
  $('#fullArrayCameraCount').value = session?.cameras?.length ? `${session.cameras.length} / ALL REQUIRED` : '-';
  $('#fullArrayActiveState').textContent = active ? `CREATED / ${result.derivedSessionId}` : result ? `${result.readyCameraCount} / ${result.cameraCount} READY` : 'NOT CREATED';
  $('#fullArrayActiveState').className = active ? 'sync-good' : result?.status === 'ready' ? 'sync-good' : result ? 'sync-warn' : '';
  $('#promoteFullArrayRecalibrationBtn').disabled = !result || result.status !== 'ready' || active || calibrationData.job?.state === 'running';
  $('#promoteFullArrayRecalibrationBtn').textContent = active ? 'DERIVED PROFILE CREATED' : 'CREATE NEW POSE PROFILE';
  const rows = Object.entries(result?.cameras || {});
  $('#fullArrayRecalibrationOutput').innerHTML = rows.length ? `
    <div class="full-array-quality-header" aria-hidden="true"><span>CAMERA</span><span>DETECTED</span><span>USED</span><span>RMS</span><span>DELTA</span><span>STATUS</span></div>
    ${rows.map(([cameraId, camera]) => `
      <div class="full-array-quality-row">
        <strong>${esc(cameraId.toUpperCase())}</strong>
        <span title="${esc((camera.detectedTagIds || []).join(', ') || 'NONE')}">${camera.detectedTagIds?.length || 0}</span>
        <span title="${esc((camera.usedTagIds || []).join(', ') || 'NONE')}">${camera.usedTagIds?.length || 0}</span>
        <code>${Number.isFinite(camera.rmsReprojectionErrorPx) ? `${camera.rmsReprojectionErrorPx.toFixed(3)} PX` : '-'}</code>
        <span>${Number.isFinite(camera.positionDeltaM) ? `${(camera.positionDeltaM * 100).toFixed(1)} CM` : '-'} / ${Number.isFinite(camera.rotationDeltaDeg) ? `${camera.rotationDeltaDeg.toFixed(1)} DEG` : '-'}</span>
        <b class="${camera.status === 'ready' ? 'sync-good' : camera.status === 'failed' ? 'sync-bad' : 'sync-warn'}" title="${esc(camera.failure || '')}">${esc(String(camera.failure || camera.status).toUpperCase())}</b>
      </div>`).join('')}
  ` : `<p class="empty-state">${esc(calibrationData.job?.mode === 'recalibrate-array' && calibrationData.job?.failure || 'Capture one synchronized image from every camera with the fixed AprilTags visible.')}</p>`;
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

async function validateCalibration() {
  const session = selectedCalibrationSession('validationSessionSelect');
  if (!session) return toast('SELECT A CALIBRATION PROFILE');
  $('#validateCalibrationBtn').disabled = true;
  try {
    calibrationData.job = await api('/api/calibration/validate', { method:'POST', body:JSON.stringify({
      sessionId:session.id,
      passRmsPx:Number($('#validationPassRmsPx').value)
    }) });
    await loadCalibrationPipeline();
    const result = calibrationData.job.result;
    toast(result ? `VALIDATION ${String(result.status).toUpperCase()}: ${result.passCameraCount} OF ${result.cameraCount} CAMERAS PASSED` : calibrationData.job.failure);
  } catch (error) { toast(error.message); }
}

async function runSelectiveRecalibration() {
  const session = selectedCalibrationSession('selectiveRecalibrationSession');
  const cameraIds = $$('#selectiveRecalibrationCameras input:checked').map(input => input.value);
  if (!session || !cameraIds.length) return toast('SELECT A BASE PROFILE AND AT LEAST ONE CAMERA');
  if (!window.confirm(`Capture all ${session.cameras.length} cameras and recalculate only ${cameraIds.join(', ')}?\n\nA new calibration profile will be created. ${session.id} will not be modified.`)) return;
  $('#runSelectiveRecalibrationBtn').disabled = true;
  try {
    calibrationData.job = await api('/api/calibration/recalibrate-selected', { method:'POST', body:JSON.stringify({ sessionId:session.id, cameraIds }) });
    await loadCalibrationPipeline();
    const result = calibrationData.job.result;
    toast(result?.status === 'ready' ? `CREATED ${result.derivedSessionId}` : result ? 'RECALIBRATION REJECTED; BASE PROFILE UNCHANGED' : calibrationData.job.failure);
  } catch (error) { toast(error.message); }
}

async function rebuildTagMap() {
  const session = selectedCalibrationSession('rebuildTagMapSessionSelect');
  if (!session) return toast('SELECT A BASE CALIBRATION PROFILE');
  if (!window.confirm(`Rebuild the tag map from a fresh all-camera capture?\n\nCheck exposure in every preview first. Intrinsics, ChArUco extrinsics, and ${session.id} will remain unchanged.`)) return;
  $('#rebuildTagMapBtn').disabled = true;
  try {
    calibrationData.job = await api('/api/calibration/rebuild-tag-map', { method:'POST', body:JSON.stringify({
      sessionId:session.id,
      aprilTagSizeM:Number($('#rebuildTagMapSizeM').value),
      tagSizeOverrides:$('#rebuildTagSizeOverrides').value
    }) });
    await loadCalibrationPipeline();
    const result = calibrationData.job.result;
    toast(result?.status === 'ready' ? `CREATED ${result.derivedSessionId}` : result ? 'TAG MAP REJECTED; BASE PROFILE UNCHANGED' : calibrationData.job.failure);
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

async function promoteQuickRecalibration() {
  const session = selectedCalibrationSession('recalibrationSessionSelect');
  const result = (session?.recalibrations || []).find(item => item.fileName === $('#recalibrationResultSelect').value);
  if (!session || !result) return toast('SELECT A RECALIBRATION RESULT');
  const positionCm = Number.isFinite(result.positionDeltaM) ? (result.positionDeltaM * 100).toFixed(2) : '-';
  const rotationDeg = Number.isFinite(result.rotationDeltaDeg) ? result.rotationDeltaDeg.toFixed(2) : '-';
  if (!window.confirm(`Use this ${result.cameraId.toUpperCase()} pose for future splats?\n\nRMS: ${Number(result.rmsReprojectionErrorPx).toFixed(3)} px\nDelta: ${positionCm} cm / ${rotationDeg} deg\n\nThe current extrinsics file will be backed up first.`)) return;
  $('#promoteRecalibrationBtn').disabled = true;
  try {
    await api('/api/calibration/recalibrate/promote', {
      method: 'POST',
      body: JSON.stringify({ sessionId: session.id, resultFile: result.fileName })
    });
    await loadCalibrationPipeline();
    toast(`${result.cameraId.toUpperCase()} POSE IS NOW ACTIVE FOR SPLATS`);
  } catch (error) { toast(error.message); }
}

async function runFullArrayRecalibration() {
  const session = selectedCalibrationSession('recalibrationSessionSelect');
  if (!session) return toast('SELECT A CALIBRATION PROFILE');
  if (!window.confirm(`Recalculate all ${session.cameras.length} camera poses from the fixed AprilTag map?\n\nImages are captured independently; no time synchronization is required. The base intrinsics and profile remain unchanged.`)) return;
  $('#runFullArrayRecalibrationBtn').disabled = true;
  try {
    calibrationData.job = await api('/api/calibration/recalibrate-array', { method: 'POST', body: JSON.stringify({ sessionId: session.id }) });
    await loadCalibrationPipeline();
    toast(calibrationData.job.state === 'complete' ? `${calibrationData.job.result.readyCameraCount} OF ${calibrationData.job.result.cameraCount} CAMERAS READY` : calibrationData.job.failure);
  } catch (error) { toast(error.message); }
}

async function promoteFullArrayRecalibration() {
  const session = selectedCalibrationSession('recalibrationSessionSelect');
  const result = (session?.fullArrayRecalibrations || []).find(item => item.id === $('#fullArrayResultSelect').value);
  if (!session || !result) return toast('SELECT A FULL-ARRAY RESULT');
  if (!window.confirm(`Create a new calibration profile with these ${result.cameraCount} poses?\n\nIntrinsics and the AprilTag map will be copied from ${session.id}. The base profile will not be modified.`)) return;
  $('#promoteFullArrayRecalibrationBtn').disabled = true;
  try {
    await api('/api/calibration/recalibrate-array/promote', { method: 'POST', body: JSON.stringify({ sessionId: session.id, resultId: result.id }) });
    await loadCalibrationPipeline();
    toast('NEW CALIBRATION PROFILE CREATED; BASE PROFILE UNCHANGED');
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
  $('#human4dPython').value = cfg.human4dPython || cfg.pythonExecutable || 'python';
  $('#official4dgsRoot').value = cfg.official4dgsRoot || '';
  $('#official4dgsPython').value = cfg.official4dgsPython || '';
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

function selectedDa3CameraIds() {
  return $$('#splatCameraChoices input[type="checkbox"]:checked').map(input => input.value);
}

function renderDa3CameraChoices(session) {
  const holder = $('#splatCameraChoices');
  const previous = new Set(selectedDa3CameraIds());
  const cameraIds = session?.cameraIds || [];
  holder.innerHTML = cameraIds.length
    ? cameraIds.map(cameraId => `<label><input type="checkbox" value="${esc(cameraId)}" ${!previous.size || previous.has(cameraId) ? 'checked' : ''}>${esc(cameraId)}</label>`).join('')
    : '<span>NO CAMERAS AVAILABLE</span>';
  const update = () => {
    const count = selectedDa3CameraIds().length;
    $('#splatCameraStatus').textContent = `${count}/${cameraIds.length} SELECTED · MINIMUM 2`;
  };
  $$('#splatCameraChoices input').forEach(input => { input.onchange = update; });
  update();
}

async function closeConfigurationReview() {
  const dialog = $('#configurationReviewDialog');
  const token = configurationReviewToken;
  configurationReviewToken = null;
  $('#configurationReviewOkBtn').disabled = true;
  if (dialog.open) dialog.close();
  if (token) {
    try { await api('/api/configuration-review', { method:'DELETE', body:JSON.stringify({ token }) }); }
    catch (error) { toast(`TEMPORARY IMAGE CLEANUP FAILED / ${error.message}`); }
  }
}

async function reviewConfiguration() {
  const button = $('#reviewConfigurationBtn');
  const dialog = $('#configurationReviewDialog');
  readCaptureControls();
  button.disabled = true;
  button.textContent = 'CAPTURING REVIEW...';
  $('#configurationReviewGrid').innerHTML = '<div class="configuration-review-loading">CAPTURING CAMERAS...</div>';
  $('#configurationReviewOkBtn').disabled = true;
  dialog.showModal();
  try {
    cfg = await api('/api/config', { method:'PUT', body:JSON.stringify(cfg) });
    const review = await api('/api/configuration-review', { method:'POST', body:'{}' });
    configurationReviewToken = review.token;
    const ready = review.images.filter(image => image.ok).length;
    $('#configurationReviewSummary').textContent = `${ready}/${review.images.length} images captured independently / ISO ${cfg.iso} / ${cfg.exposureMs} ms / ${String(cfg.cameraFacing).toUpperCase()} camera`;
    $('#configurationReviewGrid').innerHTML = review.images.map(image => image.ok
      ? `<article class="configuration-review-card"><img src="${esc(image.url)}" alt="${esc(image.name)} configuration review"><strong>${esc(image.name)} / ${esc(image.ip)}</strong></article>`
      : `<article class="configuration-review-card failed"><div><strong>${esc(image.name)}</strong><br>${esc(image.error || 'CAPTURE FAILED')}</div></article>`
    ).join('');
    $('#configurationReviewOkBtn').disabled = false;
  } catch (error) {
    $('#configurationReviewGrid').innerHTML = `<div class="configuration-review-loading">${esc(error.message)}</div>`;
    $('#configurationReviewOkBtn').disabled = false;
  } finally {
    button.disabled = false;
    button.textContent = 'REVIEW CONFIGURATION';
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
    const now = Date.now();
    const disconnectGraceMs = 10000;
    let live = 0;
    gateway.routes.forEach((route, index) => {
      const card = $(`.cam[data-camera="${index}"]`);
      const frame = card?.querySelector('iframe');
      const status = card?.querySelector('.cam-dot');
      if (route.ready) {
        live += 1;
        if (frame) delete frame.dataset.missingSince;
        if (frame && !frame.dataset.connected) {
          frame.src = frame.dataset.src;
          frame.dataset.connected = 'true';
        }
        card?.classList.add('streaming');
        if (status) status.textContent = 'LIVE';
      } else {
        const missingSince = Number(frame?.dataset.missingSince || now);
        if (frame && !frame.dataset.missingSince) frame.dataset.missingSince = String(now);
        const withinGracePeriod = Boolean(frame?.dataset.connected) && now - missingSince < disconnectGraceMs;
        if (frame?.dataset.connected && !withinGracePeriod) {
          frame.removeAttribute('src');
          delete frame.dataset.connected;
        }
        card?.classList.toggle('streaming', withinGracePeriod);
        if (status) status.textContent = withinGracePeriod ? 'RECONNECTING' : 'WAITING';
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
  cfg.human4dPython = $('#human4dPython').value.trim() || cfg.pythonExecutable;
  cfg.official4dgsRoot = $('#official4dgsRoot').value.trim();
  cfg.official4dgsPython = $('#official4dgsPython').value.trim();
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

async function run(mode, stayOnCapture = false, options = {}) {
  try {
    readCaptureControls();
    if (!selectedPhoneCount() && mode !== 'compute') throw new Error('Select at least one phone');
    cfg = await api('/api/config', { method: 'PUT', body: JSON.stringify(cfg) });
    const useCalibratedCameras = mode === 'compute' ? $('#splatPoseSource').value === 'calibrated' : mode === 'full';
    const selectedFrameSession = mode === 'compute' ? $('#splatInputSession').value : null;
    if (mode === 'compute' && !selectedFrameSession) throw new Error('Select a transferred capture session');
    const cameraIds = mode === 'compute' ? selectedDa3CameraIds() : [];
    if (mode === 'compute' && cameraIds.length < 2) throw new Error('Select at least two cameras for DA3');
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
        frameFolder: selectedFrame,
        cameraIds,
        ...options
      })
    });
    renderJob();
    const messages = {
      apply: 'APPLYING CAMERA CONFIGURATION', sync: 'REFRESHING CLOCK SYNCHRONIZATION',
      capture: 'PHASE-ALIGNED CAPTURE STARTED', transfer: 'ADB TRANSFER STARTED',
      'capture-transfer': options.singleFrame ? 'CAPTURING AND TRANSFERRING ONE FRAME' : 'CAPTURING AND TRANSFERRING SEQUENCE',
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
    $('#stopBtn').disabled = true;
    await api('/api/stop', { method: 'POST', body: '{}' });
    job = await api('/api/job');
    toast('WORKFLOW STOPPED');
  } catch (error) {
    toast(error.message);
  } finally {
    renderJob();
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

async function loadSyncReview(session = $('#reviewSessionSelect')?.value || null) {
  try {
    const query = session ? `?session=${encodeURIComponent(session)}` : '';
    reviewData = await api(`/api/sync-frames${query}`);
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
  const deviceHost = $('#deviceWorkflowPanels');
  for (const id of ['calibSync', 'synchronization', 'captureTransfer']) {
    const panel = $(`#${id}`);
    panel.classList.remove('view', 'active');
    panel.classList.add('workflow-subview');
    panel.classList.toggle('active', id === 'calibSync');
    deviceHost.appendChild(panel);
  }
  const timingPanel = $('[data-calibration-panel="timing"]');
  timingPanel.classList.add('active');
  $('#synchronizationPanelHost').appendChild(timingPanel);
  for (const id of ['capture', 'transfer']) {
    const panel = $(`#${id}`);
    panel.classList.remove('view', 'active');
    panel.classList.add('workflow-subview', 'active');
    $('#captureTransferPanels').appendChild(panel);
  }
  const splatHost = $('#splatWorkflowPanels');
  for (const id of ['splatGen', 'pseudo4dGen', 'da3Review', 'splatReview']) {
    const panel = $(`#${id}`);
    panel.classList.remove('view', 'active');
    panel.classList.add('workflow-subview');
    panel.classList.toggle('active', id === 'splatGen');
    splatHost.appendChild(panel);
  }
}

async function runHuman4d() {
  try {
    const frameSession = $('#splatInputSession').value;
    const calibrationSessionId = $('#splatCalibrationSession').value;
    if (!frameSession) throw new Error('Select a transferred capture session');
    if (!calibrationSessionId) throw new Error('Select a Tag 0 calibration profile');
    job = await api('/api/human4d/run', {
      method: 'POST',
      body: JSON.stringify({
        frameSession,
        calibrationSessionId,
        frameStart: Number($('#human4dFrameStart').value) || 0,
        frameCount: Math.max(1, Number($('#human4dFrameCount').value) || 1),
        frameStride: Math.max(1, Number($('#human4dFrameStride').value) || 1),
        stages: ['prepare', 'perception', 'triangulate']
      })
    });
    renderJob();
    toast('HUMAN4D MULTIVIEW PIPELINE STARTED');
  } catch (error) { toast(error.message); }
}

async function loadHuman4dState() {
  try {
    const state = await api('/api/human4d');
    skeletonRuns = (state.runs || []).filter(run => run.stages?.triangulate?.status === 'complete');
    const select = $('#skeletonRunSelect');
    const previous = select.value;
    select.innerHTML = skeletonRuns.length
      ? skeletonRuns.map(run => `<option value="${esc(run.runId)}">${esc(run.runId)} / ${esc(run.stages.triangulate.frameCount || 0)} FRAMES${run.stages?.body?.status === 'complete' ? ' / BODY READY' : ''}</option>`).join('')
      : '<option value="">NO TRIANGULATED RUN</option>';
    const preferred = skeletonRuns.some(run => run.runId === previous) ? previous : skeletonRuns[0]?.runId;
    if (preferred) select.value = preferred;
    const latest = state.runs?.[0];
    if (latest && job?.mode !== 'human4d') $('#human4dOutput').textContent = latest.runId;
    if (preferred && skeletonData.run?.runId !== preferred) await loadSkeletonRun(preferred);
  } catch {}
}

function dynamic4dSyncLabel(sync) {
  if (!sync) return { text: 'NOT AUDITED', className: '' };
  const maximum = Number(sync.maximumObservedSpreadMs || 0).toFixed(3);
  return sync.violationCount
    ? { text: `FAIL / ${sync.violationCount} FRAMES / ${maximum} MS`, className: 'sync-bad' }
    : { text: `PASS / ${maximum} MS MAX`, className: 'sync-good' };
}

function renderDynamic4dCameraSelection() {
  const container = $('#dynamic4dCameraSelection');
  const sessionName = $('#dynamic4dDynamicSession').value;
  const session = (dynamic4dData.sessions || []).find(item => item.session === sessionName);
  const cameraIds = session?.cameraIds || [];
  const sameSession = container.dataset.session === sessionName;
  const previous = sameSession
    ? new Map($$('#dynamic4dCameraSelection input').map(input => [input.value, input.checked]))
    : new Map();
  container.dataset.session = sessionName;
  container.innerHTML = cameraIds.map(cameraId => `
    <label><input type="checkbox" value="${esc(cameraId)}" ${previous.get(cameraId) === false ? '' : 'checked'}><span>${esc(cameraId.toUpperCase())}</span></label>
  `).join('') || '<span>NO CAMERA METADATA</span>';
  const updateCount = () => {
    const included = $$('#dynamic4dCameraSelection input:checked').length;
    $('#dynamic4dIncludedCameraCount').textContent = `${included} INCLUDED / ${cameraIds.length - included} EXCLUDED`;
  };
  $$('#dynamic4dCameraSelection input').forEach(input => { input.onchange = updateCount; });
  updateCount();
}

function renderDynamic4dRun() {
  const { run, audit, dataset, staticReport, dynamicReport } = dynamic4dRunData;
  const geometry = audit?.geometry || null;
  const dynamicSync = dynamic4dSyncLabel(audit?.dynamic?.synchronization);
  $('#dynamic4dState').textContent = run ? String(run.status || 'ready').toUpperCase() : 'READY';
  $('#dynamic4dGeometry').textContent = geometry ? `PASS / ${geometry.cameraCount} CAMERAS / TAG0` : 'NOT PREPARED';
  $('#dynamic4dGeometry').className = geometry ? 'sync-good' : '';
  $('#dynamic4dDynamicSync').textContent = dynamicSync.text;
  $('#dynamic4dDynamicSync').className = dynamicSync.className;
  $('#dynamic4dDatasetStatus').textContent = dataset ? `READY / ${dataset.frameCount} FRAMES / FULL RGB` : 'NOT PREPARED';
  $('#dynamic4dDatasetStatus').className = dataset ? 'sync-good' : '';
  const segmentation = dataset?.dynamicSegmentation;
  $('#dynamic4dSegmentationStatus').textContent = segmentation
    ? `${String(segmentation.status).toUpperCase()} / ${(Number(segmentation.meanCoverage || 0) * 100).toFixed(1)}% COVERAGE`
    : 'NOT GENERATED';
  $('#dynamic4dSegmentationStatus').className = segmentation ? segmentation.status === 'complete' ? 'sync-good' : 'sync-warn' : '';
  configureDynamicMaskReview();
  const colmapPoseMode = staticReport?.initializationBackend === 'pycolmap/refined-pose-triangulation' ? 'REFINED-POSE' : staticReport?.initializationBackend === 'pycolmap/fixed-pose-triangulation' ? 'FIXED-POSE' : null;
  renderColmapQuality(staticReport?.triangulation || null);
  $('#dynamic4dStaticStatus').textContent = colmapPoseMode
    ? `COLMAP ${colmapPoseMode} / ${staticReport.initialPointCount} POINTS / ${Number(staticReport.triangulation.meanReprojectionErrorPx).toFixed(2)} PX`
    : staticReport ? `LEGACY DA3 INIT / ${staticReport.initialPointCount} POINTS / REBUILD REQUIRED` : 'NOT EXPORTED';
  const qualityStatus = staticReport?.triangulation?.quality?.status;
  $('#dynamic4dStaticStatus').className = colmapPoseMode ? qualityStatus === 'ready' ? 'sync-good' : qualityStatus === 'rejected' ? 'sync-bad' : 'sync-warn' : staticReport ? 'sync-bad' : '';
  $('#dynamic4dDynamicStatus').textContent = dynamicReport
    ? run?.dynamicStale ? `STALE / COLMAP DATASET CHANGED / RETRAIN REQUIRED` : `READY / OFFICIAL HEXPLANE / ${dynamicReport.iterations} ITERATIONS${dynamicReport.validation?.test ? ` / ${Number(dynamicReport.validation.test).toFixed(2)} DB` : ''}`
    : 'NOT TRAINED';
  $('#dynamic4dDynamicStatus').className = dynamicReport ? run?.dynamicStale ? 'sync-bad' : 'sync-good' : '';
  const cameraIds = dataset?.cameraIds || audit?.dynamic?.cameraIds || [];
  const validationSelect = $('#dynamic4dValidationCamera');
  const previousValidation = validationSelect.value;
  const fallbackValidation = cameraIds.at(-1) || cfg.phones.filter(phone => phone.enabled !== false).at(-1)?.id || cfg.phones.at(-1)?.id || 'cam-1';
  validationSelect.innerHTML = cameraIds.length
    ? cameraIds.map(cameraId => `<option value="${esc(cameraId)}">${esc(cameraId.toUpperCase())}</option>`).join('')
    : `<option value="${esc(fallbackValidation)}">${esc(fallbackValidation.toUpperCase())}</option>`;
  validationSelect.value = cameraIds.includes(previousValidation) ? previousValidation : fallbackValidation;
  updateDynamic4dRunActions();
}

function configureDynamicMaskReview() {
  const panel = $('#dynamic4dMaskReview');
  const dataset = dynamic4dRunData?.dataset;
  const frames = (dataset?.frames || []).filter(frame => frame.views?.some(view => view.dynamicMask));
  panel.hidden = !frames.length;
  if (!frames.length) return;
  const camera = $('#dynamic4dMaskReviewCamera');
  const previous = camera.value;
  const cameraIds = [...new Set(frames.flatMap(frame => frame.views.filter(view => view.dynamicMask).map(view => view.cameraId)))];
  camera.innerHTML = cameraIds.map(id => `<option value="${esc(id)}">${esc(id.toUpperCase())}</option>`).join('');
  if (cameraIds.includes(previous)) camera.value = previous;
  const timeline = $('#dynamic4dMaskReviewFrame');
  timeline.max = Math.max(0, frames.length - 1);
  timeline.value = Math.min(Number(timeline.value) || 0, frames.length - 1);
  drawDynamicMaskReview();
}

async function drawDynamicMaskReview() {
  const dataset = dynamic4dRunData?.dataset;
  const runId = dynamic4dRunData?.run?.runId;
  const cameraId = $('#dynamic4dMaskReviewCamera')?.value;
  const candidates = (dataset?.frames || []).filter(frame => frame.views?.some(view => view.cameraId === cameraId && view.dynamicMask));
  const frame = candidates[Math.min(Number($('#dynamic4dMaskReviewFrame')?.value) || 0, Math.max(candidates.length - 1, 0))];
  if (!runId || !cameraId || !frame) return;
  const token = ++dynamicMaskReviewToken;
  const query = new URLSearchParams({run:runId,frame:String(frame.frameIndex),camera:cameraId});
  const load = kind => new Promise((resolve,reject) => { const image=new Image(); image.onload=()=>resolve(image); image.onerror=reject; image.src=`/api/dynamic4d/mask-review-file?${query}&kind=${kind}&v=${Date.now()}`; });
  try {
    const [source, mask] = await Promise.all([load('image'), load('mask')]);
    if (token !== dynamicMaskReviewToken) return;
    const canvas = $('#dynamic4dMaskReviewCanvas');
    canvas.width = source.naturalWidth; canvas.height = source.naturalHeight;
    const context = canvas.getContext('2d');
    context.drawImage(source,0,0);
    const scratch = document.createElement('canvas'); scratch.width=canvas.width; scratch.height=canvas.height;
    const scratchContext=scratch.getContext('2d'); scratchContext.drawImage(mask,0,0,canvas.width,canvas.height);
    const pixels=scratchContext.getImageData(0,0,canvas.width,canvas.height).data;
    const overlay=context.createImageData(canvas.width,canvas.height);
    let selected=0;
    for(let index=0;index<pixels.length;index+=4){ const alpha=pixels[index]; if(alpha>8){ overlay.data[index]=255; overlay.data[index+1]=35; overlay.data[index+2]=35; overlay.data[index+3]=Math.round(alpha*.58); selected++; } }
    scratchContext.putImageData(overlay,0,0);
    context.drawImage(scratch,0,0);
    $('#dynamic4dMaskReviewLabel').textContent=`FRAME ${frame.frameIndex} / ${cameraId.toUpperCase()} / ${(selected/(canvas.width*canvas.height)*100).toFixed(1)}%`;
    $('#dynamic4dMaskReviewEmpty').hidden=true;
  } catch { $('#dynamic4dMaskReviewEmpty').hidden=false; }
}

function metricValue(value, unit = '') {
  if (!Number.isFinite(Number(value))) return '-';
  if (unit === 'ratio') return `${(Number(value) * 100).toFixed(1)}%`;
  return `${Number(value).toFixed(unit === 'px' || unit === 'deg' ? 2 : 1)}${unit === 'px' ? ' PX' : unit === 'deg' ? '°' : unit === 'views' ? ' VIEWS' : unit === 'links' ? ' LINKS' : ''}`;
}

function qualityClass(status) { return status === 'pass' || status === 'ready' ? 'sync-good' : status === 'fail' || status === 'rejected' ? 'sync-bad' : 'sync-warn'; }

function renderColmapQuality(triangulation) {
  const panel = $('#dynamic4dColmapQuality');
  const quality = triangulation?.quality;
  panel.hidden = !quality;
  if (!quality) return;
  $('#dynamic4dQualityVerdict').textContent = quality.status.toUpperCase();
  $('#dynamic4dQualityVerdict').className = qualityClass(quality.status);
  $('#dynamic4dQualitySummary').textContent = quality.summary;
  $('#dynamic4dQualityChecks').innerHTML = (quality.checks || []).map(check => `<div><span>${esc(check.label.toUpperCase())}</span><b class="${qualityClass(check.status)}">${metricValue(check.value, check.unit)} / ${esc(check.status.toUpperCase())}</b></div>`).join('');
  $('#dynamic4dCameraMetrics').innerHTML = (triangulation.perCamera || []).map(camera => `<tr><td>${esc(camera.imageName.replace(/^f\d+_/, '').replace(/\.[^.]+$/, '').toUpperCase())}</td><td>${Number(camera.pointCount).toLocaleString()}</td><td>${metricValue(camera.reprojectionErrorPx?.median, 'px')}</td><td class="${qualityClass(camera.reprojectionErrorPx?.p95 <= 3 ? 'pass' : camera.reprojectionErrorPx?.p95 <= 5 ? 'warn' : 'fail')}">${metricValue(camera.reprojectionErrorPx?.p95, 'px')}</td><td>${metricValue(camera.reprojectionErrorPx?.within4PxRatio, 'ratio')}</td><td>${metricValue(camera.imageGridCoverageRatio, 'ratio')}</td><td>${metricValue(camera.cheiralityFailureRatio, 'ratio')}</td></tr>`).join('');
  $('#dynamic4dPairMetrics').innerHTML = (triangulation.perCameraPair || []).map(pair => { const status = pair.sharedPointCount >= 20 && pair.triangulationAngleDeg?.median >= 2 ? 'pass' : pair.sharedPointCount >= 8 && pair.triangulationAngleDeg?.median >= 1 ? 'warn' : 'fail'; return `<tr><td>${esc(`${pair.leftCamera.toUpperCase()} ↔ ${pair.rightCamera.toUpperCase()}`)}</td><td>${Number(pair.sharedPointCount).toLocaleString()}</td><td>${metricValue(pair.triangulationAngleDeg?.median, 'deg')}</td><td>${metricValue(pair.triangulationAngleDeg?.p10, 'deg')}</td><td class="${qualityClass(status)}">${status.toUpperCase()}</td></tr>`; }).join('');
}

async function loadDynamic4dRun(runId) {
  if (!runId) {
    dynamic4dRunData = { run: null, audit: null, dataset: null, staticReport: null, dynamicReport: null };
    renderDynamic4dRun();
    return;
  }
  try {
    dynamic4dRunData = await api(`/api/dynamic4d/run?run=${encodeURIComponent(runId)}`);
    renderDynamic4dRun();
  } catch (error) { toast(error.message); }
}

function updateDynamic4dRunActions() {
  const unavailable = job?.state === 'running' || !$('#dynamic4dRunSelect')?.value;
  $('#segmentDynamic4d').disabled = unavailable;
  $('#initializeDynamic4dCanonical').disabled = unavailable;
  $('#exportDynamic4dTimeline').disabled = unavailable;
  const qualityStatus = dynamic4dRunData?.staticReport?.triangulation?.quality?.status;
  const qualityBlocksTraining = !qualityStatus || qualityStatus === 'rejected';
  $('#trainDynamic4d').disabled = unavailable || (!$('#dynamic4dQualityOverride')?.checked && qualityBlocksTraining);
  $('#trainDynamic4d').title = qualityStatus === 'ready'
    ? 'Train the official model and export one deformable Gaussian PLY for every timestamp'
    : qualityStatus === 'warning'
      ? 'COLMAP has non-blocking quality warnings; training is allowed'
      : 'COLMAP is REJECTED, or unavailable. Enable TRAIN ANYWAY only for a diagnostic run';
}

async function loadDynamic4dState(preferredRunId = $('#dynamic4dRunSelect')?.value || null) {
  try {
    dynamic4dData = await api('/api/dynamic4d');
    const sessions = dynamic4dData.sessions || [];
    const dynamicSelect = $('#dynamic4dDynamicSession');
    const previousSession = dynamicSelect.value;
    const dynamicSessions = sessions.filter(session => !/^empty-rig(?:-|$)/i.test(session.session));
    dynamicSelect.innerHTML = dynamicSessions.length
      ? dynamicSessions.map(session => `<option value="${esc(session.session)}">${esc(session.session)} / ${session.frameCount} ${session.frameCount === 1 ? 'FRAME' : 'FRAMES'}</option>`).join('')
      : '<option value="">NO TRANSFERRED SESSION</option>';
    if (dynamicSessions.some(session => session.session === previousSession)) dynamicSelect.value = previousSession;
    renderDynamic4dCameraSelection();
    const calibrationSelect = $('#dynamic4dCalibration');
    const previousCalibration = calibrationSelect.value || $('#splatCalibrationSession').value;
    const profiles = dynamic4dData.calibrationProfiles || [];
    calibrationSelect.innerHTML = profiles.length
      ? profiles.map(profile => `<option value="${esc(profile.id)}">${esc(profile.id)} / ${esc(String(profile.summary?.status || '').toUpperCase())}</option>`).join('')
      : '<option value="">NO TAG0 CALIBRATION</option>';
    if (profiles.some(profile => profile.id === previousCalibration)) calibrationSelect.value = previousCalibration;

    const runSelect = $('#dynamic4dRunSelect');
    const runs = (dynamic4dData.runs || []).filter(run => run.pipeline === 'full-scene-4dgs');
    runSelect.innerHTML = runs.length
      ? runs.map(run => `<option value="${esc(run.runId)}">${esc(run.dynamicSession || run.runId)} / ${run.dynamicStale ? 'RETRAIN REQUIRED' : run.hasDynamic ? 'OFFICIAL HEXPLANE' : run.hasStatic ? 'COLMAP READY' : run.hasDataset ? 'RGB READY' : String(run.status).toUpperCase()}</option>`).join('')
      : '<option value="">NO PREPARED RUN</option>';
    runSelect.disabled = !runs.length;
    const selectedRunId = runs.some(run => run.runId === preferredRunId) ? preferredRunId : runs[0]?.runId;
    if (selectedRunId) runSelect.value = selectedRunId;
    updateDynamic4dRunActions();
    await loadDynamic4dRun(selectedRunId || '');
  } catch (error) { toast(error.message); }
}

function dynamic4dRequest(command) {
  return {
    command,
    runId: ['segment', 'static', 'dynamic', 'export'].includes(command) ? $('#dynamic4dRunSelect').value || null : null,
    dynamicSession: $('#dynamic4dDynamicSession').value,
    calibrationSessionId: $('#dynamic4dCalibration').value,
    excludedCameraIds: $$('#dynamic4dCameraSelection input:not(:checked)').map(input => input.value),
    maximumFrameSpreadMs: Number($('#dynamic4dSyncLimit').value),
    canonicalFrameIndex: Number($('#dynamic4dCanonicalFrame').value),
    validationCameraId: $('#dynamic4dValidationCamera').value,
    holdOutValidationCamera: $('#dynamic4dHoldOutValidation').checked,
    minimumTriangulatedPoints: Number($('#dynamic4dMinimumPoints').value),
    colmapPoseMode: $('#dynamic4dColmapPoseMode').value,
    dynamicIterations: Number($('#dynamic4dIterations').value),
    dynamicDownscale: Number($('#dynamic4dDownscale').value)
    , segmentationDifferenceThreshold: Number($('#dynamic4dSegmentationDifference').value)
    , segmentationFlowThreshold: Number($('#dynamic4dSegmentationFlow').value)
    , segmentationMinimumArea: Number($('#dynamic4dSegmentationMinimumArea').value)
    , dynamicMaskWeight: Number($('#dynamic4dMaskWeight').value)
    , requireDynamicMasks: $('#dynamic4dRequireMasks').checked
    , qualityOverride: $('#dynamic4dQualityOverride').checked
  };
}

async function runDynamic4d(command) {
  try {
    job = await api('/api/dynamic4d/run', { method: 'POST', body: JSON.stringify(dynamic4dRequest(command)) });
    renderJob();
    $('#dynamic4dState').textContent = 'RUNNING';
    toast(command === 'prepare' ? 'FULL-SCENE DATASET PREPARATION STARTED' : command === 'segment' ? 'DYNAMIC-REGION SEGMENTATION STARTED' : command === 'static' ? 'COLMAP TEMPORAL EXPORT STARTED' : command === 'dynamic' ? 'OFFICIAL HUST 4DGAUSSIANS TRAINING STARTED' : 'DATASET AUDIT STARTED');
  } catch (error) { toast(error.message); }
}

function skeletonFrameStats(frame) {
  const joints = Object.values(frame?.joints || {});
  const average = key => joints.length ? joints.reduce((sum, joint) => sum + Number(joint[key] || 0), 0) / joints.length : 0;
  return { joints: joints.length, error: average('reprojectionErrorPx'), support: average('inlierCount') };
}

function showSkeletonFrame(index) {
  const frames = skeletonData.frames || [];
  if (!frames.length) return;
  skeletonIndex = Math.max(0, Math.min(Number(index) || 0, frames.length - 1));
  const frame = skeletonViewer?.setFrame(skeletonIndex) || frames[skeletonIndex];
  const stats = skeletonFrameStats(frame);
  $('#skeletonTimeline').value = skeletonIndex;
  $('#skeletonFrameLabel').textContent = `FRAME ${String(skeletonIndex + 1).padStart(3, '0')} / ${String(frames.length).padStart(3, '0')}`;
  $('#skeletonJointCount').textContent = `${stats.joints} / 17`;
  $('#skeletonError').textContent = stats.joints ? `${stats.error.toFixed(2)} PX` : '- PX';
  $('#skeletonSupport').textContent = stats.joints ? `${stats.support.toFixed(2)} VIEWS` : '- VIEWS';
  $('#skeletonSourceFrame').textContent = frame?.sourceFrameIndex == null ? '-' : String(frame.sourceFrameIndex).padStart(6, '0');
}

async function loadSkeletonRun(runId) {
  if (!runId) return;
  skeletonPlaying = false;
  clearTimeout(skeletonTimer);
  $('#skeletonPlay').textContent = 'PLAY';
  $('#skeletonViewerEmpty').classList.remove('hidden');
  $('#skeletonViewerEmpty').textContent = 'LOADING TRIANGULATED SKELETON';
  try {
    skeletonData = await api(`/api/human4d/skeletons?run=${encodeURIComponent(runId)}`);
    if (!skeletonViewer) skeletonViewer = new window.SkeletonViewer($('#skeletonCanvas'));
    await skeletonViewer.load(skeletonData);
    skeletonIndex = 0;
    $('#skeletonTimeline').max = Math.max(0, skeletonData.frames.length - 1);
    $('#skeletonViewerEmpty').classList.toggle('hidden', Boolean(skeletonData.frames.length));
    showSkeletonFrame(0);
    const run = skeletonRuns.find(item => item.runId === runId);
    if (run?.stages?.body?.status === 'complete') await loadBodyRun(runId);
    else {
      skeletonViewer.clearBody();
      bodyVisible = false;
      $('#toggleBodyMesh').disabled = true;
      $('#toggleBodyMesh').textContent = 'SHOW BODY';
      $('#bodyFitError').textContent = 'NOT FIT';
    }
  } catch (error) {
    $('#skeletonViewerEmpty').textContent = error.message;
    toast(error.message);
  }
}

async function loadBodyRun(runId) {
  const metadata = await api(`/api/human4d/body-metadata?run=${encodeURIComponent(runId)}`);
  $('#skeletonViewerEmpty').classList.remove('hidden');
  $('#skeletonViewerEmpty').textContent = 'LOADING FITTED BODY MESH';
  await skeletonViewer.loadBody(metadata, runId);
  bodyVisible = true;
  $('#toggleBodyMesh').disabled = false;
  $('#toggleBodyMesh').textContent = 'HIDE BODY';
  $('#bodyFitError').textContent = `${(Number(metadata.metrics?.meanJointErrorM || 0) * 100).toFixed(2)} CM`;
  $('#skeletonViewerEmpty').classList.add('hidden');
}

async function fitAnnyBody() {
  const runId = $('#skeletonRunSelect').value;
  if (!runId) return toast('SELECT A TRIANGULATED HUMAN4D RUN');
  try {
    job = await api('/api/human4d/body', { method: 'POST', body: JSON.stringify({ runId }) });
    renderJob();
    toast('ANNY BODY FIT STARTED');
  } catch (error) { toast(error.message); }
}

function toggleBodyMesh() {
  bodyVisible = !bodyVisible;
  skeletonViewer?.setBodyVisible(bodyVisible);
  $('#toggleBodyMesh').textContent = bodyVisible ? 'HIDE BODY' : 'SHOW BODY';
}

function advanceSkeleton() {
  if (!skeletonPlaying) return;
  const frames = skeletonData.frames || [];
  if (!frames.length) return toggleSkeletonPlayback();
  showSkeletonFrame((skeletonIndex + 1) % frames.length);
  skeletonTimer = setTimeout(advanceSkeleton, 1000 / Number(cfg?.frameRate || 30));
}

function toggleSkeletonPlayback() {
  skeletonPlaying = !skeletonPlaying;
  $('#skeletonPlay').textContent = skeletonPlaying ? 'PAUSE' : 'PLAY';
  clearTimeout(skeletonTimer);
  if (skeletonPlaying) advanceSkeleton();
}

function switchDeviceTab(id) {
  $$('[data-device-tab]').forEach(button => button.classList.toggle('active', button.dataset.deviceTab === id));
  $$('#deviceWorkflowPanels > .workflow-subview').forEach(panel => panel.classList.toggle('active', panel.id === id));
  if (id === 'calibSync') loadCharucoState();
  if (id === 'captureTransfer') loadSyncReview();
}

function switchSplatTab(id) {
  $$('[data-splat-tab]').forEach(button => button.classList.toggle('active', button.dataset.splatTab === id));
  $$('#splatWorkflowPanels > .workflow-subview').forEach(panel => panel.classList.toggle('active', panel.id === id));
  if (id === 'splatReview') {
    resizeCanvas();
    if (!playbackLoaded) initPlayback();
  }
  if (id === 'da3Review') {
    if (!da3Review) da3Review = new window.Da3ReviewController();
    da3Review.initialize().catch(error => toast(error.message));
  }
}

function switchTab(id) {
  if (id === 'capture' || id === 'transfer') id = 'captureTransfer';
  const deviceTabs = ['calibSync', 'synchronization', 'captureTransfer'];
  const splatTabs = ['splatGen', 'pseudo4dGen', 'da3Review', 'splatReview'];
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
  const session = job?.session || splatInputData.defaultSession || '-';
  $('#transferCompleted').textContent = `${completed} / ${total}`;
  $('#transferFailed').textContent = failed.toLocaleString();
  $('#transferSession').textContent = session;
  $('#transferPercent').textContent = `${percent}%`;
  $('#transferProgress').style.width = `${Math.max(0, Math.min(100, percent))}%`;
  $('#transferState').textContent = job?.state === 'running' && String(job?.phase || '').toLowerCase().includes('transfer')
    ? job.phase
    : total ? `${completed} of ${total} files ingested` : 'No transfer running';

  const frameGroups = (splatInputData.sessions || []).find(item => item.session === session)?.frameCount || 0;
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
    const completed = Number(splatProgress.completed ?? -1);
    if (playbackLoaded && completed !== lastPlaybackProgressCompleted && !viewer?.loading) {
      lastPlaybackProgressCompleted = completed;
      await refreshPlaybackSessions($('#splatSession').value);
    }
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
  $$('#syncBtn,#captureBtn,#transferBtn,#computeBtn,#computePseudo4dBtn,#fullRunBtn,#prepareDynamic4d,#initializeDynamic4dCanonical,#trainDynamic4d,#exportDynamic4dTimeline').forEach(button => { button.disabled = job.state === 'running'; });
  updateDynamic4dRunActions();
  $('#stopBtn').disabled = job.state !== 'running';
  if (job.mode === 'dynamic4d') $('#dynamic4dState').textContent = job.state.toUpperCase();
  initPipeline(job.workflow);
  renderCaptureMetrics();
  renderCalibrationView();
  renderCharucoState();
  renderTransferView();
  renderCaptureControls();
  renderSplatProgress();
  renderElapsed();
}

function resizeCanvas() { viewer?.resize(); da3Review?.resize(); pointViewer?.resize(); cudaViewer?.resize(); }
function playbackTime(index) {
  const seconds = index / Number(cfg?.frameRate || 30);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${String(minutes).padStart(2, '0')}:${rest.toFixed(3).padStart(6, '0')}`;
}

function playbackFrameDurationMs() {
  return 1000 / Math.max(1, Number(cfg?.frameRate || 30));
}

async function loadPlaybackSession(session) {
  playing = false;
  clearTimeout(playbackTimer);
  $('#playBtn').textContent = 'PLAY';
  $('#playbackStatus').textContent = 'LOADING SPLAT SESSION';
  $('#viewerEmpty').classList.remove('hidden');
  $('#viewerEmpty').textContent = 'LOADING SPLAT SESSION';
  playbackData = await api(`/api/playback-frames?session=${encodeURIComponent(session)}`);
  $('#pseudo4dNotice').classList.toggle('hidden', !playbackData.demo);
  $('#splatDensity').disabled = !playbackData.demo;
  viewer?.setDensity(playbackData.demo ? Number($('#splatDensity').value) / 100 : 1);
  playbackIndex = 0;
  const frames = playbackData.frames || [];
  $('#timeline').max = Math.max(0, frames.length - 1);
  $('#timeline').value = 0;
  $('#currentTime').textContent = playbackTime(0);
  $('#totalTime').textContent = playbackTime(Math.max(0, frames.length - 1));
  $('#frameCount').textContent = `${frames.length} / ${playbackData.total || frames.length} splat frames ready`;
  if (!frames.length) {
    $('#playbackScene').textContent = `${session} / NO FRAMES`;
    $('#playbackStatus').textContent = 'NO GAUSSIAN PLY FRAMES';
    $('#viewerEmpty').textContent = 'NO GAUSSIAN PLY FRAMES IN THIS SESSION';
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
    select.innerHTML = playbackSessions.map(item => `<option value="${esc(item.session)}">${esc(item.label || item.session)} / ${item.available}/${item.total} frames</option>`).join('');
    if (!playbackSessions.length) {
      playbackData = { session: null, frames: [] };
      select.innerHTML = '<option value="">NO SPLAT SESSIONS FOUND</option>';
      select.disabled = true;
      $('#frameCount').textContent = '0 splat frames ready';
      $('#playbackStatus').textContent = 'NO GAUSSIAN PLY FRAMES';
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
    if (!viewer) {
      viewer = new SplatViewer($('#splatCanvas'));
      viewer.setUpAxis($('#sceneUpAxis').value);
    }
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
  const pointCloudMode = frame.viewerMode === 'point-cloud';
  const cudaMode = frame.viewerMode === 'cuda';
  if (pointCloudMode && !pointViewer) {
    pointViewer = new PointCloudViewer($('#splatCanvas'));
    pointViewer.setUpAxis($('#sceneUpAxis').value);
  }
  if (cudaMode && !cudaViewer) cudaViewer = new CudaSplatViewer($('#splatCanvas'));
  viewer.setVisible(!pointCloudMode && !cudaMode);
  pointViewer?.setVisible(pointCloudMode);
  cudaViewer?.setVisible(cudaMode);
  activePlaybackViewer = pointCloudMode ? pointViewer : cudaMode ? cudaViewer : viewer;
  $('#playbackStatus').textContent = pointCloudMode ? 'LOADING COLMAP DIAGNOSTIC' : cudaMode ? 'RENDERING OFFICIAL CUDA FRAME' : 'LOADING GAUSSIAN PLY';
  player.classList.add('loading');
  try {
    const applied = await activePlaybackViewer.load(frame.url, {
      sceneKey: playbackData.session,
      diagnosticUrl: frame.diagnosticUrl,
      run: frame.runId,
      iterations: frame.iterations,
      time: frame.time,
      transform: frame.transform,
      canonicalCenter: playbackData.canonicalCenter,
      canonicalExtent: playbackData.canonicalExtent,
      // DA3 predicts its Gaussian field in the source camera's +Z direction.
      viewSide: String(playbackData.session || '').startsWith('dynamic:') ? 1 : -1
    });
    if (!applied) return;
    $('#viewerEmpty').classList.add('hidden');
    $('#playbackStatus').textContent = pointCloudMode
      ? `${activePlaybackViewer.count.toLocaleString()} TRIANGULATED POINTS / ${activePlaybackViewer.cameraCount} FIXED CAMERAS${activePlaybackViewer.metrics ? ` / ${Number(activePlaybackViewer.metrics.meanReprojectionErrorPx).toFixed(2)} PX RMS` : ' / LEGACY INIT'}`
      : cudaMode ? `${activePlaybackViewer.count.toLocaleString()} GAUSSIANS / OFFICIAL CUDA / FREE VIEW`
      : playbackData.demo ? `${activePlaybackViewer.count.toLocaleString()} GAUSSIANS / PSEUDO-4D STABILIZED / FREE VIEW`
      : `${activePlaybackViewer.count.toLocaleString()} GAUSSIANS${frame.groupedLeaderNs == null ? '' : ` / LEADER ${frame.groupedLeaderNs}`}`;
    if (!pointCloudMode&&!cudaMode) for(let offset=1;offset<=3;offset++) viewer.prefetch(frames[playbackIndex + offset]?.url);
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
  const elapsedFrames = Math.floor((performance.now() - playbackStartedAt) / playbackFrameDurationMs());
  const nextIndex = Math.max(playbackIndex + 1, playbackStartIndex + elapsedFrames);
  await showPlaybackFrame(Math.min(nextIndex, playbackData.frames.length - 1));
  if (playing) {
    const dueAt = playbackStartedAt + (playbackIndex - playbackStartIndex + 1) * playbackFrameDurationMs();
    playbackTimer = setTimeout(advancePlayback, Math.max(0, dueAt - performance.now()));
  }
}

function togglePlayback() {
  if (!playbackData.frames.length) return;
  playing = !playing;
  $('#playBtn').textContent = playing ? 'PAUSE' : 'PLAY';
  clearTimeout(playbackTimer);
  if (playing) {
    if (playbackIndex >= playbackData.frames.length - 1) playbackIndex = -1;
    playbackStartIndex = playbackIndex + 1;
    playbackStartedAt = performance.now();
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
  $('#reviewConfigurationBtn').onclick = reviewConfiguration;
  $('#configurationReviewOkBtn').onclick = closeConfigurationReview;
  $('#configurationReviewDialog').addEventListener('cancel', event => { event.preventDefault(); closeConfigurationReview(); });
  $('#popoutLogBtn').onclick = popOutProcessLog;
  $('#openParticipantPreviewBtn').onclick = openParticipantPreview;
  $('#wakeParticipantPreviewBtn').onclick = () => wakeParticipantPreview();
  $('#closeProcessLogBtn').onclick = () => $('#processLogDialog').close();
  $('#saveSettings').onclick = save;
  $$('[data-settings-tab]').forEach(button => { button.onclick = () => switchSettingsTab(button.dataset.settingsTab); });
  $$('[data-calibration-tab]').forEach(button => { button.onclick = () => switchCalibrationTab(button.dataset.calibrationTab); });
  $('#startCharucoSessionBtn').onclick = startCharucoSession;
  $('#resumeCharucoSessionBtn').onclick = resumeCharucoSession;
  $('#captureCharucoPoseBtn').onclick = captureCharucoPose;
  $('#finishCharucoSessionBtn').onclick = finishCharucoSession;
  $('#cancelCharucoSessionBtn').onclick = cancelCharucoSession;
  $('#runCalibrationBtn').onclick = runCalibrationSolve;
  $('#validateCalibrationBtn').onclick = validateCalibration;
  $('#runSelectiveRecalibrationBtn').onclick = runSelectiveRecalibration;
  $('#rebuildTagMapBtn').onclick = rebuildTagMap;
  $('#runRecalibrationBtn').onclick = runQuickRecalibration;
  $('#promoteRecalibrationBtn').onclick = promoteQuickRecalibration;
  $('#runFullArrayRecalibrationBtn').onclick = runFullArrayRecalibration;
  $('#promoteFullArrayRecalibrationBtn').onclick = promoteFullArrayRecalibration;
  $('#calibrationSessionSelect').onchange = renderCalibrationResult;
  $('#validationSessionSelect').onchange = renderCalibrationValidation;
  $('#selectiveRecalibrationSession').onchange = renderSelectiveRecalibration;
  $('#rebuildTagMapSessionSelect').onchange = renderTagMapRebuild;
  $('#validationPassRmsPx').oninput = renderCalibrationValidation;
  $('#recalibrationSessionSelect').onchange = () => { renderRecalibrationControls(); renderFullArrayRecalibrationControls(); };
  $('#recalibrationCameraSelect').onchange = renderRecalibrationControls;
  $('#recalibrationResultSelect').onchange = renderRecalibrationControls;
  $('#fullArrayResultSelect').onchange = renderFullArrayRecalibrationControls;
  $('#splatCalibrationSession').onchange = renderSplatCalibrationProfiles;
  $('#splatPoseSource').onchange = renderSplatCalibrationProfiles;
  $('#splatInputSession').onchange = event => loadSplatInputs(event.target.value);
  $('#splatFrameScope').onchange = renderSplatInputs;
  $('#splatInputFrame').onchange = renderSplatInputs;
  $('#refreshSplatInputs').onclick = () => loadSplatInputs();
  $('#captureSingleSplatFrame').onclick = () => run('capture-transfer', true, { singleFrame: true });
  $('#refreshDynamic4d').onclick = () => loadDynamic4dState();
  $('#prepareDynamic4d').onclick = () => runDynamic4d('prepare');
  $('#segmentDynamic4d').onclick = () => runDynamic4d('segment');
  $('#dynamic4dMaskReviewCamera').onchange = drawDynamicMaskReview;
  $('#dynamic4dMaskReviewFrame').oninput = drawDynamicMaskReview;
  $('#initializeDynamic4dCanonical').onclick = () => runDynamic4d('static');
  $('#trainDynamic4d').onclick = () => runDynamic4d('dynamic');
  $('#exportDynamic4dTimeline').onclick = () => runDynamic4d('export');
  $('#dynamic4dRunSelect').onchange = event => loadDynamic4dRun(event.target.value);
  $('#dynamic4dQualityOverride').onchange = updateDynamic4dRunActions;
  $('#dynamic4dDynamicSession').onchange = renderDynamic4dCameraSelection;
  $('#connectMidiBtn').onclick = connectMidi;
  $('#midiInput').onchange = event => bindMidiInput(event.target.value);
  $('#clearMidiMappingsBtn').onclick = () => {
    midiMappings = {};
    midiLearnAction = null;
    saveMidiMappings();
    renderMidiMappings();
    toast('MIDI MAPPINGS CLEARED');
  };
  $$('.charuco-fields input,.charuco-fields select').forEach(control => {
    control.oninput = () => {
      dirtyCharucoControls.add(control.id);
      updateCharucoSummary();
    };
  });
  $('#refreshColorBtn').onclick = loadColorFleet;
  $('#applyColorBtn').onclick = applyColorFleet;
  $('#resetColorBtn').onclick = resetColorFleet;
  $('#syncAutoColorBtn').onclick = syncAutomaticColor;
  for (const id of ['awbMode', 'colorCorrectionMode', 'tonemapMode']) $(`#${id}`).onchange = updateColorControlVisibility;
  $('#gatewayBtn').onclick = startGateway;
  $('#deselectAllPhonesBtn').onclick = deselectAllPhones;
  $('#wakeBtn').onclick = relaunchPhones;
  $('#cameraFacing').onchange = changeCamera;
  $('#syncBtn').onclick = () => run('sync', true);
  $('#captureBtn').onclick = () => run('capture-transfer', true);
  $('#transferBtn').onclick = () => run('transfer', true);
  $('#computeBtn').onclick = () => run('compute', true);
  $('#computePseudo4dBtn').onclick = () => run('compute', true);
  $('#fullRunBtn').onclick = () => run('full');
  $('#stopBtn').onclick = stopWorkflow;
  $('#refreshReview').onclick = () => loadSyncReview();
  $('#reviewSessionSelect').onchange = event => {
    reviewIndex = 0;
    loadSyncReview(event.target.value);
  };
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
      cfg[key] = Math.max(1, Number(cfg[key]) + direction);
      renderCameras();
    };
  });
  const exposurePresets = [1, 2, 4, 5, 8, 10, 16, 25, 30];
  $('#exposureMsInput').oninput = event => {
    const value = Number(event.target.value);
    if (Number.isFinite(value) && value >= 0.1 && value <= 100) cfg.exposureMs = value;
  };
  $('#exposureMsInput').onchange = () => {
    readCaptureControls();
    renderCameras();
  };
  $$('[data-exposure-step]').forEach(button => {
    button.onclick = () => {
      const current = Number($('#exposureMsInput').value) || Number(cfg.exposureMs) || 8;
      const direction = Number(button.dataset.exposureStep);
      const next = direction > 0
        ? exposurePresets.find(value => value > current) ?? exposurePresets.at(-1)
        : [...exposurePresets].reverse().find(value => value < current) ?? exposurePresets[0];
      cfg.exposureMs = next;
      renderCameras();
    };
  });
  const isoPresets = [100, 200, 400, 800, 1600];
  $('#isoInput').oninput = event => {
    const value = Number(event.target.value);
    if (Number.isFinite(value) && value >= 25 && value <= 1600) cfg.iso = Math.round(value);
  };
  $('#isoInput').onchange = () => {
    readCaptureControls();
    renderCameras();
  };
  $$('[data-iso-step]').forEach(button => {
    button.onclick = () => {
      const current = Number($('#isoInput').value) || Number(cfg.iso) || 100;
      const direction = Number(button.dataset.isoStep);
      const next = direction > 0
        ? isoPresets.find(value => value > current) ?? isoPresets.at(-1)
        : [...isoPresets].reverse().find(value => value < current) ?? isoPresets[0];
      cfg.iso = next;
      renderCameras();
    };
  });
  $('#splatSession').onchange = event => loadPlaybackSession(event.target.value).catch(error => toast(error.message));
  const savedUpAxis = localStorage.getItem(SPLAT_UP_AXIS_STORAGE_KEY) || '-Y';
  $('#sceneUpAxis').value = ['+X', '-X', '+Y', '-Y', '+Z', '-Z'].includes(savedUpAxis) ? savedUpAxis : '-Y';
  $('#sceneUpAxis').onchange = event => {
    localStorage.setItem(SPLAT_UP_AXIS_STORAGE_KEY, event.target.value);
    viewer?.setUpAxis(event.target.value);
    pointViewer?.setUpAxis(event.target.value);
    cudaViewer?.setUpAxis(event.target.value);
  };
  const savedDensity = Math.max(90, Math.min(180, Number(localStorage.getItem(SPLAT_DENSITY_STORAGE_KEY)) || 135));
  $('#splatDensity').value = savedDensity;
  $('#splatDensityValue').textContent = `${savedDensity}%`;
  $('#splatDensity').oninput = event => {
    const density = Number(event.target.value);
    $('#splatDensityValue').textContent = `${density}%`;
    localStorage.setItem(SPLAT_DENSITY_STORAGE_KEY, String(density));
    if (playbackData.demo) viewer?.setDensity(density / 100);
  };
  $('#refreshSplats').onclick = () => refreshPlaybackSessions($('#splatSession').value).catch(error => toast(error.message));
  $('#playBtn').onclick = togglePlayback;
  $('#timeline').oninput = event => showPlaybackFrame(Number(event.target.value));
  $('#resetViewBtn').onclick = () => activePlaybackViewer?.reset();
  window.onresize = resizeCanvas;
  setInterval(async () => {
    try {
      job = await api('/api/job');
      renderJob();
      if (job?.completedAt && job.completedAt !== lastIndexedJobCompletion) {
        lastIndexedJobCompletion = job.completedAt;
        await loadSplatInputs();
        if (job.mode === 'dynamic4d') await loadDynamic4dState(job.runId);
      }
    } catch {}
  }, 800);
  setInterval(renderElapsed, 100);
  await loadSplatInputs();
  await loadDynamic4dState();
  lastIndexedJobCompletion = job?.completedAt || null;
  await loadSyncReview();
  await loadCharucoState();
  await loadCalibrationPipeline();
  await pollSplatProgress();
  setInterval(pollSplatProgress, 1500);
  setInterval(loadCharucoState, 2000);
  setInterval(loadCalibrationPipeline, 2000);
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

boot().catch(error => {
  window.__dashboardBootError = error?.stack || error?.message || String(error);
  console.error('Dashboard startup failed', error);
  toast(error.message);
});
