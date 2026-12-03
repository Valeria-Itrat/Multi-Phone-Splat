window.__dashboardAppLoaded = true;
let cfg;
let job;
let playing = false;
let reviewData = { frames: [] };
let reviewIndex = 0;
let reviewRequest = 0;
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
let poseCalibrationData = { profiles: [], sessions: [], job: { state: 'idle' } };
let poseCalibrationPending = false;
let calibrationRequestPending = false;
let calibrationModeSessionId = null;
let calibrationReview = { sessionId: null, stageId: null, completedCount: -1 };
let dynamic4dData = { sessions: [], calibrationProfiles: [], runs: [] };
let splatGenerationPending = false;
let splatDatasetLoading = false;
let splatDatasetRequest = 0;
let geometryDatasetName = null;
const splatCameraSelections = new Map();
let playbackStartedAt = 0;
let playbackStartIndex = 0;
let configurationReviewToken = null;
let configurationReviewController = null;
let participantPreviewPending = false;
let participantPreviewWaking = false;

const SPLAT_UP_AXIS_STORAGE_KEY = 'synced-splat-scene-up-axis-v1';
const SPLAT_DENSITY_STORAGE_KEY = 'synced-splat-pseudo4d-density-v1';
const SPLAT_RESOLUTION_STORAGE_KEY = 'synced-splat-image-downscale-v1';
const REVIEW_ORIENTATION_STORAGE_KEY = 'synced-splat-frame-review-orientation-v1';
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

function popOutProcessLog() {
  const dialog = $('#processLogDialog');
  if (!dialog.open) dialog.showModal();
}

function isParticipantPreview(phone) {
  return Boolean(cfg?.participantPreview?.phoneId) && phone.id === cfg.participantPreview.phoneId;
}

function capturePhones() {
  return (cfg?.phones || []).filter(phone => phone.enabled !== false && !isParticipantPreview(phone));
}

function selectedPhoneCount() {
  return capturePhones().length;
}

function updateSelectedCount() {
  const count = selectedPhoneCount();
  $('#selectedCount').textContent = count;
  $('#onlineCount').textContent = `${count} selected / ${cfg.phones.length} configured`;
  $('#capturePlanPhones').textContent = count;
  $('#capturePlanExpected').textContent = (count * (Number(cfg.frameCount) || 0)).toLocaleString();
  renderPhaseStagger();
}

function renderCameras() {
  cfg.exposureMs = Math.max(0.1, Math.min(100, Number(cfg.exposureMs) || 8));
  cfg.iso = Math.max(25, Math.min(1600, Math.round(Number(cfg.iso) || 100)));
  $('#cameraGrid').innerHTML = cfg.phones.map((phone, index) => `
    <article class="cam ${isParticipantPreview(phone) ? 'preview-only' : phone.enabled === false ? 'excluded' : ''}" data-camera="${index}">
      <iframe title="${esc(phone.name)} WebRTC preview" data-src="${esc(phone.webrtcUrl)}" allow="autoplay; fullscreen" scrolling="no"></iframe>
      <div class="cam-noise"><span>WAITING FOR RTP / UDP ${phone.videoPort}</span></div>
      <div class="cam-top"><label class="phone-select"><input type="checkbox" data-phone-select="${index}" ${isParticipantPreview(phone) ? 'disabled title="Participant preview only"' : phone.enabled === false ? '' : 'checked'}><b>${esc(phone.name)}</b></label><span class="cam-dot">WAITING</span></div>
      <div class="cam-bottom"><span>${esc(phone.ip)}</span><span>${isParticipantPreview(phone) ? 'PREVIEW ONLY' : `${cfg.frameRate} FPS / ISO ${cfg.iso}`}</span></div>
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
  // Job polling must not replace a partially typed frame count.
  if (document.activeElement !== $('#frameCountInput')) $('#frameCountInput').value = cfg.frameCount || 90;
  $('#jpegQualityInput').value = cfg.jpegQuality || 90;
  if (document.activeElement !== $('#phaseStaggerMsInput')) $('#phaseStaggerMsInput').value = cfg.phaseStaggerMs ?? 0;
  renderPhaseStagger();
  const wireless = cfg.connectionMode === 'wireless';
  const canWake = !wireless || cfg.wirelessAdbEnabled === true;
  $('#wakeBeforeCapture').checked = canWake && Boolean(cfg.wakeBeforeCapture);
  $('#wakeBeforeCapture').disabled = !canWake;
  $('#wakeBtn').disabled = !canWake;
  $('#wakeBtn').title = !canWake ? 'Enable Wi-Fi wake/restart in System Settings, or open CameraScope manually' : '';
  renderParticipantPreviewControls();
  $('#transferTransportLabel').textContent = wireless ? 'WI-FI TRANSFER QUEUE' : 'USB TRANSFER QUEUE';
  const intervalSource = /measured/i.test(String(job?.intervalSource || '')) ? 'MEASURED' : String(job?.intervalSource || 'AUTO').toUpperCase();
  $('#intervalDisplay').textContent = job?.authoritativeIntervalNs
    ? `${(Number(job.authoritativeIntervalNs) / 1e6).toFixed(6)} MS / ${intervalSource}`
    : 'AUTO / MEASURED';
  $('#capturePlanSession').textContent = cfg.sessionPrefix || 'multi-phone-splat';
  renderFrameCount();
  $('#capturePlanPhones').textContent = selectedPhoneCount();
  $('#capturePlanExpected').textContent = (selectedPhoneCount() * (Number(cfg.frameCount) || 90)).toLocaleString();
  $('#capturePlanState').textContent = job?.state === 'running' ? job.phase : `${selectedPhoneCount()} devices armed${Number(cfg.phaseStaggerMs) > 0 ? ` / ${cfg.phaseStaggerMs} ms stagger per phone` : ' for phase-aligned capture'}`;
}

function renderFrameCount() {
  const frames = Number(cfg.frameCount) || 90;
  const fps = Number(cfg.frameRate) || 30;
  $('#capturePlanFrames').textContent = frames;
  $('#capturePlanExpected').textContent = (selectedPhoneCount() * frames).toLocaleString();
  $('#frameCountHint').textContent = `Approx. ${(frames / fps).toFixed(1)} s at ${fps} fps. 1–300 frames per phone.`;
}

function editFrameCount(event) {
  cfg.frameCount = Math.max(1, Math.min(300, Math.round(Number(event.target.value) || 90)));
  renderFrameCount();
}

function renderPhaseStagger() {
  const step = Number(cfg.phaseStaggerMs) || 0;
  const selected = capturePhones().filter(phone => String(phone.ip || '').trim())
    .sort((a, b) => String(a.id).localeCompare(String(b.id), 'en', { numeric: true }));
  const schedule = selected.slice(0, 3).map((phone, index) => `${phone.id}: +${Number((index * step).toFixed(6))} ms`).join(' / ');
  const last = selected.length > 3 ? ` / … / ${selected.at(-1).id}: +${Number(((selected.length - 1) * step).toFixed(6))} ms` : '';
  $('#phaseStaggerHint').textContent = step > 0
    ? `${schedule}${last}. Selected cameras in number order; sensor alignment enabled.`
    : '0 ms: no stagger. Selected cameras share the same capture target.';
  $('#alignBeforeCapture').checked = step > 0 || cfg.alignBeforeCapture !== false;
  $('#alignBeforeCapture').disabled = step > 0;
}

function readCaptureControls() {
  cfg.sessionPrefix = $('#sessionPrefix').value.trim() || 'multi-phone-splat';
  cfg.frameCount = Math.max(1, Math.min(300, Math.round(Number($('#frameCountInput').value) || 90)));
  cfg.jpegQuality = Math.max(1, Math.min(100, Number($('#jpegQualityInput').value) || 90));
  const phaseStaggerMs = Number($('#phaseStaggerMsInput').value);
  if (!Number.isFinite(phaseStaggerMs) || phaseStaggerMs < 0 || phaseStaggerMs > 1000) {
    throw new Error('Phase stagger per phone must be between 0 and 1000 milliseconds');
  }
  cfg.phaseStaggerMs = phaseStaggerMs;
  cfg.exposureMs = Math.max(0.1, Math.min(100, Number($('#exposureMsInput').value) || Number(cfg.exposureMs) || 8));
  $('#exposureMsInput').value = Number(cfg.exposureMs).toFixed(1).replace(/\.0$/, '');
  cfg.iso = Math.max(25, Math.min(1600, Math.round(Number($('#isoInput').value) || Number(cfg.iso) || 100)));
  $('#isoInput').value = cfg.iso;
  if (cfg.phaseStaggerMs === 0) cfg.alignBeforeCapture = $('#alignBeforeCapture').checked;
  cfg.wakeBeforeCapture = (cfg.connectionMode !== 'wireless' || cfg.wirelessAdbEnabled === true) && $('#wakeBeforeCapture').checked;
  cfg.captureKind = 'yuv-jpeg';
}

function switchSettingsTab(id) {
  $$('[data-settings-tab]').forEach(button => button.classList.toggle('active', button.dataset.settingsTab === id));
  $$('[data-settings-panel]').forEach(panel => panel.classList.toggle('active', panel.dataset.settingsPanel === id));
}

function switchCalibrationTab(id) {
  $$('#calibSync [data-calibration-tab]').forEach(button => button.classList.toggle('active', button.dataset.calibrationTab === id));
  $$('#calibSync [data-calibration-panel]').forEach(panel => panel.classList.toggle('active', panel.dataset.calibrationPanel === id));
  const context = { charuco: 'Synchronized board acquisition', results: 'Filtered intrinsics and rig poses in the cam-1 frame', poses: 'New camera poses from AprilTags / fixed intrinsics' };
  $('#calibrationContext').textContent = context[id] || '';
  if (id === 'results') loadCalibrationPipeline();
  if (id === 'poses') loadPoseCalibration();
  if (id === 'unity') loadUnityProfiles();
}

async function loadUnityProfiles() {
  const select = $('#unityProfile'), publish = $('#publishUnityRig'), status = $('#unityPublishStatus');
  publish.disabled = true;
  try {
    const { profiles, published } = await api('/api/unity/profiles');
    select.replaceChildren(...profiles.map(p => new Option(`${p.label} / ${p.cameraCount} cameras`, p.id)));
    if (profiles.some(p => p.id === published)) select.value = published;
    publish.disabled = !select.value;
    status.textContent = published ? 'Published profile · ' + published : profiles.length ? '' : 'No solved calibration in this output folder.';
  } catch (error) { status.textContent = error.message; }
}

async function publishUnityProfile() {
  const button = $('#publishUnityRig'), status = $('#unityPublishStatus');
  button.disabled = true;
  try {
    const rig = await api('/api/unity/rig', { method: 'POST', body: JSON.stringify({ profileId: $('#unityProfile').value }) });
    status.textContent = `Published ${rig.label} · ${rig.cameraCount} cameras.`;
  } catch (error) { status.textContent = error.message; }
  finally { button.disabled = !$('#unityProfile').value; }
}

function renderParticipantPreviewControls() {
  const select = $('#participantPreviewDevice');
  const phone = cfg.phones.find(isParticipantPreview);
  const markup = '<option value="">NONE — ALL DEVICES AVAILABLE FOR CAPTURE</option>'
    + cfg.phones.map(item => `<option value="${esc(item.id)}">${esc(item.name)} / ${esc(item.ip || 'NO IP')}</option>`).join('');
  if (select.innerHTML !== markup) select.innerHTML = markup;
  if (!participantPreviewPending) select.value = phone?.id || '';
  const busy = job?.state === 'running' || calibrationData.job?.state === 'running' || poseCalibrationData.job?.state === 'running'
    || ['arming', 'collecting', 'arm_failed'].includes(charucoData.session?.status);
  select.disabled = participantPreviewPending || participantPreviewWaking || busy || Boolean(charucoData.autoCapture?.active) || Boolean(configurationReviewController || configurationReviewToken);
  $('#participantPreviewHelp').textContent = participantPreviewPending ? 'Saving preview device…' : phone
    ? `${phone.name} is preview only and excluded from synchronization, captures and calibration.`
    : 'No preview device assigned. All devices remain available for capture.';
  $('#openParticipantPreviewBtn').disabled = !phone || participantPreviewPending;
  $('#wakeParticipantPreviewBtn').disabled = !phone || participantPreviewPending || participantPreviewWaking || cfg.connectionMode === 'wireless';
  $('#wakeParticipantPreviewBtn').title = cfg.connectionMode === 'wireless' ? 'Open CameraScope manually on the participant preview phone' : '';
}

async function changeParticipantPreview() {
  const phoneId = $('#participantPreviewDevice').value || null;
  participantPreviewPending = true;
  renderParticipantPreviewControls();
  try {
    const saved = await api('/api/participant-preview', { method:'PUT', body:JSON.stringify({ phoneId }) });
    cfg.participantPreview = saved.participantPreview;
    renderCameras();
    renderColorLeaderSelector();
    renderPoseCalibration();
    await loadCharucoState();
    toast(phoneId ? 'PREVIEW DEVICE ASSIGNED / EXCLUDED FROM CAPTURE' : 'ALL DEVICES AVAILABLE FOR CAPTURE');
  } catch (error) { toast(error.message); }
  finally { participantPreviewPending = false; renderParticipantPreviewControls(); }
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
  participantPreviewWaking = true;
  button.disabled = true;
  button.textContent = 'WAKING PHONE...';
  try {
    await api('/api/participant-preview/wake', { method:'POST', body:'{}' });
    toast('PARTICIPANT PREVIEW PHONE IS AWAKE');
  } catch (error) { toast(error.message); }
  finally { participantPreviewWaking = false; button.textContent = original; renderParticipantPreviewControls(); }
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
  const profiles = calibrationData.da3Profiles || [];
  select.innerHTML = `<option value="">${profiles.length ? 'SELECT A SAVED CALIBRATION' : 'NO SOLVED CALIBRATION PROFILE'}</option>`
    + profiles.map(profile => {
      const source = profile.id.startsWith('unity/') ? 'UNITY' : profile.coordinateFrame.startsWith('apriltag:') ? 'APRILTAG POSES' : 'CHARUCO';
      return `<option value="${esc(profile.id)}">${source} / ${esc(profile.label)} / ${profile.cameraCount} CAMERAS</option>`;
    }).join('');
  select.value = profiles.some(profile => profile.id === current) ? current : '';
  select.disabled = !enabled || !profiles.length;
  updateDa3RunActions();
}

function da3Request() {
  const frameSession = $('#splatInputSession').value;
  if (!frameSession) throw new Error('Select a transferred capture session');
  const cameraIds = selectedDa3CameraIds();
  if (cameraIds.length < 2) throw new Error('Select at least two cameras for DA3');
  const useCalibratedCameras = $('#splatPoseSource').value === 'calibrated';
  let profile = null;
  if (useCalibratedCameras) {
    if (!Array.isArray(calibrationData.da3Profiles)) throw new Error('Saved calibration profiles unavailable. Restart the app and refresh.');
    profile = calibrationData.da3Profiles.find(item => item.id === $('#splatCalibrationSession').value);
    if (!profile) throw new Error('Select a saved calibration profile');
    const missing = cameraIds.filter(id => !profile.cameraIds.includes(id));
    if (missing.length) throw new Error('Calibration is missing selected cameras: ' + missing.join(', '));
  }
  const frameFolder = $('#splatFrameScope').value === 'single' ? $('#splatInputFrame').value : null;
  if (frameFolder === '') throw new Error('Select a frame from the capture session');
  return { mode: 'compute', useCalibratedCameras, calibrationProfileId: profile?.id || null, frameSession, frameFolder, cameraIds };
}

function updateDa3RunActions() {
  let status;
  let valid = true;
  try {
    const request = da3Request();
    const profile = (calibrationData.da3Profiles || []).find(item => item.id === request.calibrationProfileId);
    status = profile ? `READY / ${profile.coordinateFrame.toUpperCase()} / ${request.cameraIds.length} CAMERAS` : 'DA3 ESTIMATED';
  } catch (error) { valid = false; status = error.message; }
  $('#splatCalibrationStatus').textContent = status;
  $('#computePseudo4dBtn').disabled = !valid || job?.state === 'running' || calibrationData.job?.state === 'running' || poseCalibrationData.job?.state === 'running';
}

function renderSplatInputs() {
  const sessionSelect = $('#splatInputSession');
  const currentSession = sessionSelect.value;
  const sessions = splatInputData.sessions || [];
  sessionSelect.innerHTML = sessions.length
    ? sessions.map(session => `<option value="${esc(session.session)}">${esc(session.unity?.source || session.session)} / ${session.frameCount} ${session.frameCount === 1 ? 'FRAME' : 'FRAMES'}</option>`).join('')
    : '<option value="">NO CAPTURE FOUND</option>';
  if (sessions.some(session => session.session === currentSession)) sessionSelect.value = currentSession;
  else if (sessions.some(session => session.session === splatInputData.defaultSession)) sessionSelect.value = splatInputData.defaultSession;

  const reviewSessionSelect = $('#reviewSessionSelect');
  const currentReviewSession = reviewSessionSelect.value;
  reviewSessionSelect.innerHTML = sessions.length
    ? sessions.map(session => `<option value="${esc(session.session)}">${esc(session.unity?.source || session.session)} / ${session.frameCount} ${session.frameCount === 1 ? 'FRAME' : 'FRAMES'}</option>`).join('')
    : '<option value="">NO CAPTURE FOUND</option>';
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
    ? single ? `SINGLE FRAME / ${selected.frameCount} AVAILABLE` : `FULL SESSION / ${selected.frameCount} FRAMES`
    : 'NO INPUT SELECTED';
  updateDa3RunActions();
}

async function loadSplatInputs(session = $('#splatInputSession')?.value || null) {
  try {
    const query = session ? `?session=${encodeURIComponent(session)}` : '';
    splatInputData = await api(`/api/splat-inputs${query}`);
    renderSplatInputs();
    if (splatInputData.issues?.length) toast(splatInputData.issues[0]);
  } catch (error) {
    toast(error.message);
  }
}

function renderCalibrationPipeline() {
  const sessions = calibrationData.sessions || [];
  const select = $('#calibrationSessionSelect');
  const current = select.value;
  select.innerHTML = sessions.length ? sessions.map(session => `<option value="${esc(session.id)}">${esc(session.id)} / ${session.transferredPoses} POSES${session.needsResolve ? ' / NEEDS RE-SOLVE' : ''}</option>`).join('') : '<option value="">NO TRANSFERRED SESSION</option>';
  if (sessions.some(session => session.id === current)) select.value = current;
  renderSplatCalibrationProfiles();
  renderCalibrationResult();
}

function renderCalibrationStages(session) {
  const pipeline = session?.pipeline;
  const stages = pipeline?.stages || [];
  if (calibrationModeSessionId !== session?.id) {
    calibrationModeSessionId = session?.id;
    $('#calibrationExecutionMode').value = pipeline?.executionMode || 'all';
  }
  const stepMode = $('#calibrationExecutionMode').value === 'step';
  const completed = stages.filter(stage => stage.state === 'complete');
  const next = stages.find(stage => stage.state !== 'complete');
  const running = calibrationData.job?.state === 'running';
  const busy = calibrationRequestPending || running || job?.state === 'running';
  const state = pipeline?.state || 'idle';
  const hasProgress = stages.some(stage => stage.state !== 'pending');
  const matchingJob = calibrationData.job?.sessionId === session?.id ? calibrationData.job : null;
  $('#calibrationExecutionMode').disabled = calibrationRequestPending || (running && !!matchingJob);
  $('#calibrationSessionSelect').disabled = calibrationRequestPending || running;
  $('#runCalibrationBtn').disabled = busy || !session || session.status !== 'captured';
  $('#runCalibrationBtn').textContent = running && matchingJob ? 'CALIBRATION RUNNING…'
    : stepMode ? `${state === 'failed' ? 'RETRY' : state === 'complete' ? 'START AGAIN' : 'RUN'} STAGE ${state === 'complete' ? 1 : completed.length + 1} / ${stages.length || 6}: ${(next || stages[0])?.title?.toUpperCase() || 'IMAGE GEOMETRY AUDIT'}`
      : state === 'complete' ? 'RUN ALL STAGES AGAIN' : completed.length ? 'RUN ALL REMAINING STAGES' : 'RUN ALL STAGES';
  $('#restartCalibrationBtn').hidden = !hasProgress || state === 'complete';
  $('#restartCalibrationBtn').disabled = busy || session?.status !== 'captured';
  $('#calibrationModeHelp').textContent = stepMode
    ? 'Run one stage, review its results, then continue when ready. Completed reports remain available below.'
    : 'Run all remaining stages without pauses and obtain the final calibration profile.';
  $('#calibrationSolveState').textContent = state === 'paused' ? 'AWAITING REVIEW' : state.toUpperCase();
  $('#calibrationSolveState').className = state === 'failed' ? 'sync-bad' : state === 'complete' ? 'sync-good' : ['running', 'paused'].includes(state) ? 'sync-warn' : '';
  $('#calibrationPhase').textContent = pipeline?.invalidated ? 'Session inputs or saved outputs changed. Start again from the image audit.'
    : state === 'running' ? matchingJob?.phase || 'Calibration is running…'
      : state === 'failed' ? pipeline.failure || matchingJob?.failure || 'Calibration failed. Retry the current stage.'
        : state === 'paused' ? `${completed.length} / ${stages.length} stages complete. Review the results or run the remaining stages.`
          : state === 'complete' ? 'All stages complete. Review the final profile and camera quality.'
            : session ? 'Ready to start with the image geometry audit.' : 'Select a transferred session.';
  $('#calibrationStageReview').hidden = !stepMode;
  $('#calibrationStageResultPanel').hidden = !stepMode;
  $('#calibrationFinalResultPanel').hidden = stepMode && state !== 'complete';
  if (!stepMode) return;
  if (calibrationReview.sessionId !== session?.id || calibrationReview.completedCount !== completed.length) {
    calibrationReview = { sessionId: session?.id, completedCount: completed.length, stageId: completed.at(-1)?.id || stages[0]?.id };
  }
  const selected = stages.find(stage => stage.id === calibrationReview.stageId) || stages[0];
  const buttons = stages.map((stage, index) => `<button type="button" data-calibration-stage="${esc(stage.id)}" class="${stage.id === selected?.id ? 'active' : ''}" aria-pressed="${stage.id === selected?.id}">
    <span>${String(index + 1).padStart(2, '0')}</span><span><strong>${esc(stage.title)}</strong><small>${esc(stage.description)}</small></span>
    <b class="${stage.state === 'complete' ? 'sync-good' : stage.state === 'failed' ? 'sync-bad' : stage.state === 'running' ? 'sync-warn' : ''}">${esc(stage.state.toUpperCase())}</b></button>`).join('');
  // Avoid replacing focused buttons and scrolling reports on every poll.
  if ($('#calibrationStages').calibrationMarkup !== buttons) {
    $('#calibrationStages').innerHTML = buttons;
    $('#calibrationStages').calibrationMarkup = buttons;
  }
  $('#calibrationStageTitle').textContent = selected?.title || 'Stage results';
  $('#calibrationStageState').textContent = selected?.state?.toUpperCase() || 'PENDING';
  const result = selected?.result;
  const reportUrl = selected && session ? `/api/calibration/report?sessionId=${encodeURIComponent(session.id)}&stageId=${encodeURIComponent(selected.id)}` : '';
  const content = result ? `<p>${esc(result.note || '')}</p><div class="calibration-stage-table"><table><thead><tr>${result.columns.map(column => `<th scope="col">${esc(column)}</th>`).join('')}</tr></thead><tbody>${result.rows.map(row => `<tr>${row.map(value => `<td>${esc(value ?? '-')}</td>`).join('')}</tr>`).join('')}</tbody></table></div><a href="${esc(reportUrl)}" target="_blank" rel="noopener">OPEN FULL STAGE REPORT ↗</a>`
    : `<p class="empty-state">${esc(selected?.failure || (selected?.state === 'running' ? 'This stage is running. Results will appear here when it finishes.' : 'Run stages in order using the button on the left. Results will appear here.'))}</p>`;
  if ($('#calibrationStageResult').calibrationMarkup !== content) {
    $('#calibrationStageResult').innerHTML = content;
    $('#calibrationStageResult').calibrationMarkup = content;
  }
}

function deselectAllPhones() {
  cfg.phones.forEach(phone => { if (!isParticipantPreview(phone)) phone.enabled = false; });
  $$('[data-phone-select]').forEach(input => {
    input.checked = false;
    input.closest('.cam')?.classList.add('excluded');
  });
  updateSelectedCount();
  toast('ALL PHONES DESELECTED / SELECT ONE CAMERA TO RELAUNCH');
}

function renderCalibrationResult() {
  const session = selectedCalibrationSession();
  const summary = session?.summary;
  $('#calibrationIntrinsicsCount').textContent = summary ? `${summary.intrinsicsSolved} / ${session.cameras.length}` : '-';
  $('#calibrationExtrinsicsCount').textContent = summary ? `${summary.extrinsicsSolved} / ${session.cameras.length}` : '-';
  $('#calibrationReferenceFrame').textContent = summary?.referenceCameraId?.toUpperCase() || 'CAM-1';
  $('#calibrationProfileStatus').textContent = session?.pipeline?.startedAt && session.pipeline.state !== 'complete' ? 'IN PROGRESS' : session?.needsResolve ? 'NEEDS RE-SOLVE' : summary ? String(summary.status).toUpperCase() : 'NOT SOLVED';
  $('#calibrationWorldOrigin').value = summary?.coordinateFrame ? String(summary.coordinateFrame).toUpperCase() : 'CAMERA:CAM-1';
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
    ? `<div class="calibration-failure"><b class="sync-bad">CALIBRATION FAILED</b><span>${esc(calibrationData.job.phase || 'Solver failed')}</span><code>${esc(solveFailure)}</code></div>`
    : Object.keys(outputs).length ? Object.entries(outputs).map(([name, file]) => `<div class="calibration-output-row"><strong>${esc(name.toUpperCase())}</strong><code title="${esc(file)}">${esc(file)}</code></div>`).join('') : '<p class="empty-state">Select a transferred session.</p>';
  renderCalibrationStages(session);
}

async function loadCalibrationPipeline() {
  try {
    calibrationData = await api('/api/calibration/pipeline');
    renderCalibrationPipeline();
  } catch (error) { toast(error.message); }
}

async function runCalibrationSolve(restart = false) {
  const session = selectedCalibrationSession();
  if (!session) return toast('SELECT A TRANSFERRED CALIBRATION SESSION');
  if (calibrationRequestPending) return;
  const executionMode = $('#calibrationExecutionMode').value;
  const stages = session.pipeline?.stages || [];
  const next = restart || session.pipeline?.state === 'complete' ? stages[0] : stages.find(stage => stage.state !== 'complete');
  calibrationRequestPending = true;
  renderCalibrationResult();
  try {
    calibrationData.job = await api('/api/calibration/solve', { method: 'POST', body: JSON.stringify({ sessionId: session.id, executionMode, restart, stageId: next?.id }) });
    session.pipeline = calibrationData.job.pipeline;
    session.summary = null;
    renderCalibrationPipeline();
    toast(executionMode === 'step' ? 'CALIBRATION STAGE STARTED' : 'AUTOMATIC CALIBRATION STARTED');
  } catch (error) { toast(error.message); }
  finally { calibrationRequestPending = false; renderCalibrationResult(); }
}

function renderPoseCalibration() {
  const profiles = poseCalibrationData.profiles || [];
  const profileSelect = $('#poseIntrinsicProfile');
  const previousProfile = profileSelect.value;
  const profileMarkup = profiles.length ? profiles.map(profile => `<option value="${esc(profile.id)}">${esc(profile.label)} / ${profile.cameraIds.length} CAMERAS</option>`).join('') : '<option value="">NO SAVED INTRINSICS</option>';
  if (profileSelect.innerHTML !== profileMarkup) profileSelect.innerHTML = profileMarkup;
  if (profiles.some(profile => profile.id === previousProfile)) profileSelect.value = previousProfile;
  const profile = profiles.find(item => item.id === profileSelect.value);
  const cameras = capturePhones().filter(phone => phone.ip);
  const missing = cameras.filter(phone => !profile?.cameraIds.includes(phone.id)).map(phone => phone.id);
  $('#poseIntrinsicCoverage').textContent = !profile ? 'Select saved intrinsics from a completed calibration.'
    : missing.length ? `Missing intrinsics for: ${missing.join(', ')}` : `${cameras.length} selected cameras have saved intrinsics.`;
  const active = poseCalibrationData.job || {};
  const busy = poseCalibrationPending || active.state === 'running' || job?.state === 'running' || calibrationData.job?.state === 'running';
  $('#capturePoseCalibrationBtn').disabled = busy || !profile || cameras.length < 2 || missing.length > 0;
  $('#capturePoseCalibrationBtn').textContent = active.state === 'running' ? 'CALIBRATING POSES…' : 'CAPTURE + CALIBRATE POSES';
  for (const id of ['poseIntrinsicProfile', 'poseTagFamily', 'poseTagSize', 'poseReferenceTag', 'poseTagSizeOverrides']) $(`#${id}`).disabled = busy;
  $('#poseCalibrationState').textContent = (poseCalibrationPending ? 'STARTING' : active.state || 'idle').toUpperCase();
  $('#poseCalibrationPhase').textContent = active.failure || active.phase || 'No previous tag map is required.';
  const sessions = poseCalibrationData.sessions || [];
  const select = $('#poseCalibrationSession');
  const previous = select.value;
  const markup = sessions.length ? sessions.map(session => `<option value="${esc(session.id)}">${esc(session.id)} / ${esc(session.result?.status || session.status)}</option>`).join('') : '<option value="">NO POSE CAPTURES</option>';
  if (select.innerHTML !== markup) select.innerHTML = markup;
  if (sessions.some(session => session.id === previous)) select.value = previous;
  const session = sessions.find(item => item.id === select.value);
  const result = session?.result;
  $('#poseCalibrationQuality').textContent = String(result?.status || session?.status || 'not solved').replaceAll('_', ' ').toUpperCase();
  $('#poseCalibrationQuality').className = result?.status === 'ready' ? 'sync-good' : result || session?.failure ? 'sync-warn' : '';
  $('#poseCalibrationSummary').textContent = result
    ? `${result.extrinsicsSolved} / ${Object.keys(result.cameraQuality || {}).length} cameras solved · ${result.tagCount} tags · ${result.coordinateFrame || 'No reference tag detected'}. Intrinsics unchanged. ${result.status === 'ready' ? 'Available as a calibration profile in Splat Gen.' : 'Review camera status and capture again with clearer, shared tags.'}`
    : session?.failure || (session?.status === 'running' ? 'Capture and solve in progress.' : 'Each capture creates a separate profile. Intrinsics are kept unchanged.');
  const explanations = { no_tags: 'No tags detected', disconnected: 'No tag path to the reference', no_shared_tags: 'No tags shared with another camera',
    resolution_mismatch: 'Image size differs from saved intrinsics', image_unreadable: 'Image could not be read', duplicate_tag_ids: 'Duplicate tag IDs in image',
    ambiguous_pose: 'Multiple plausible poses; improve tag coverage', excessive_outliers: 'More than 25% of tag observations rejected', high_reprojection_error: 'Reprojection error exceeds 2 px', optimizer_failed: 'Optimization did not converge', ready: 'Ready' };
  $('#poseCameraQuality').innerHTML = result ? `<table><thead><tr><th>CAMERA</th><th>TAGS USED / SEEN</th><th>SHARED TAGS</th><th>RMS (PX)</th><th>STATUS</th></tr></thead><tbody>${Object.entries(result.cameraQuality || {}).map(([id, quality]) => `<tr><td>${esc(id)}</td><td>${quality.acceptedTagIds.length} / ${quality.detectedTagIds.length}</td><td>${esc(quality.sharedTagIds.join(', ') || '—')}</td><td>${Number.isFinite(quality.rmsReprojectionErrorPx) ? quality.rmsReprojectionErrorPx.toFixed(3) : '—'}</td><td class="${quality.solved ? 'sync-good' : 'sync-warn'}">${esc(explanations[quality.status] || quality.status)}</td></tr>`).join('')}</tbody></table>` : '<p class="empty-state">Capture AprilTags to inspect camera poses.</p>';
  $('#poseCalibrationReport').innerHTML = result ? `<p><a href="/api/calibration/poses/report?sessionId=${encodeURIComponent(session.id)}" target="_blank" rel="noopener">OPEN FULL POSE REPORT ↗</a></p>` : '';
  const previews = result ? Object.entries(result.cameraQuality || {}).filter(([, quality]) => quality.previewFile).map(([id]) => {
    const url = `/api/calibration/poses/image?sessionId=${encodeURIComponent(session.id)}&cameraId=${encodeURIComponent(id)}`;
    return `<a href="${url}" target="_blank" rel="noopener"><img src="${url}" loading="lazy" alt="${esc(id)} detected AprilTags"><span>${esc(id)}</span></a>`;
  }).join('') : '';
  if ($('#poseCalibrationPreviews').poseMarkup !== previews) {
    $('#poseCalibrationPreviews').innerHTML = previews;
    $('#poseCalibrationPreviews').poseMarkup = previews;
  }
}

async function loadPoseCalibration() {
  try { poseCalibrationData = await api('/api/calibration/poses'); renderPoseCalibration(); }
  catch (error) { if ($('#calibSync [data-calibration-panel="poses"]')?.classList.contains('active')) toast(error.message); }
}

async function capturePoseCalibration() {
  if (poseCalibrationPending || poseCalibrationData.job?.state === 'running') return;
  const profileId = $('#poseIntrinsicProfile').value;
  if (!profileId) return toast('SELECT SAVED INTRINSICS');
  const tagSizeOverridesM = {};
  try {
    for (const entry of $('#poseTagSizeOverrides').value.split(',').map(value => value.trim()).filter(Boolean)) {
      const match = /^(\d+)\s*:\s*(\d*\.?\d+)$/.exec(entry);
      if (!match || Number(match[2]) <= 0) throw new Error('Use ID:METERS for tag size overrides, separated by commas');
      tagSizeOverridesM[match[1]] = Number(match[2]);
    }
    const options = { profileId, family: $('#poseTagFamily').value, tagSizeM: Number($('#poseTagSize').value),
      referenceTagId: $('#poseReferenceTag').value, tagSizeOverridesM };
    poseCalibrationPending = true;
    renderPoseCalibration();
    readCaptureControls();
    cfg = await api('/api/config', { method: 'PUT', body: JSON.stringify(cfg) });
    poseCalibrationData.job = await api('/api/calibration/poses', { method: 'POST', body: JSON.stringify(options) });
    await loadPoseCalibration();
    $('#poseCalibrationSession').value = poseCalibrationData.job.sessionId;
    toast('APRILTAG POSE CAPTURE STARTED');
  } catch (error) { toast(error.message); }
  finally { poseCalibrationPending = false; renderPoseCalibration(); }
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
  const phones = capturePhones();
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

function renderConnectionSettings() {
  const wireless = $('#connectionMode').value === 'wireless';
  const wirelessWake = wireless && $('#wirelessAdbEnabled').value === 'true';
  $('#wirelessTransferPort').disabled = !wireless;
  $('#wirelessAdbEnabled').disabled = !wireless;
  $('#adbExecutable').disabled = wireless && !wirelessWake;
  $('#connectionHelp').textContent = wireless
    ? (wirelessWake
      ? 'Wake + Restart uses authorized USB phones when connected; otherwise it requires Wireless debugging enabled and each phone paired with this PC. Keep hardware serials in Devices; current phone IPs are discovered automatically. Set PC IP for the current network. Captures and images still use Wi-Fi.'
      : 'Capture and original images use Wi-Fi without Wireless debugging. Open CameraScope manually on every phone. Connected USB phones update their Wi-Fi IPs automatically; otherwise set current IPs in Devices. Allow the transfer port through the PC firewall.')
    : 'USB transfers original images and provides wake/restart controls. Wi-Fi handles previews and capture timing.';
}

function settings() {
  $('#connectionMode').value = cfg.connectionMode || 'usb';
  $('#wirelessTransferPort').value = cfg.wirelessTransferPort ?? 8080;
  $('#wirelessAdbEnabled').value = String(cfg.wirelessAdbEnabled === true);
  $('#wirelessAdbEnabled').onchange = renderConnectionSettings;
  $('#connectionMode').onchange = renderConnectionSettings;
  renderConnectionSettings();
  $('#pcIp').value = cfg.pcIp;
  $('#outputRoot').value = cfg.outputRoot;
  $('#outputWorkspace').value = cfg.outputFolders.active;
  $('#outputRoot').readOnly = cfg.outputFolders.active === 'unity';
  $('#outputWorkspace').onchange = event => {
    const unity = event.target.value === 'unity';
    $('#outputRoot').value = unity ? cfg.outputFolders.unity : cfg.outputFolders.rig;
    $('#outputRoot').readOnly = unity;
  };
  $('#cameraScopeRoot').value = cfg.cameraScopeRoot;
  $('#pythonExecutable').value = cfg.pythonExecutable || 'python';
  $('#official3dgsRoot').value = cfg.official3dgsRoot || '';
  $('#official3dgsPython').value = cfg.official3dgsPython || '';
  $('#official4dgsRoot').value = cfg.official4dgsRoot || '';
  $('#official4dgsPython').value = cfg.official4dgsPython || '';
  $('#adbExecutable').value = cfg.adbExecutable || 'adb';
  $('#phoneSettings').innerHTML = cfg.phones.map((phone, index) => `
    <div class="phone-row">
      <label class="phone-enabled" title="${isParticipantPreview(phone) ? 'Participant preview only' : 'Include in capture'}"><input type="checkbox" data-p="enabled" data-i="${index}" ${isParticipantPreview(phone) ? 'disabled' : phone.enabled === false ? '' : 'checked'}></label>
      <label><input aria-label="Camera name" data-p="name" data-i="${index}" value="${esc(phone.name)}"></label>
      <label><input aria-label="IP address" data-p="ip" data-i="${index}" value="${esc(phone.ip)}"></label>
      <label><input aria-label="ADB serial" data-p="serial" data-i="${index}" value="${esc(phone.serial || '')}"></label>
    </div>
  `).join('');
  switchSettingsTab('general');
  $('#settings').showModal();
}

function openColorSettings() {
  renderColorControls();
  renderColorLeaderSelector();
  renderAutoColorProgress('ready');
  $('#autoColorDetail').textContent = 'READY';
  $('#colorSettings').showModal();
  loadColorFleet();
}

async function saveColorSettings() {
  const button = $('#saveColorSettings');
  try {
    button.disabled = true;
    const colorProcessing = readColorControls();
    const colorLeaderId = $('#colorLeader').value || cfg.colorLeaderId;
    const saved = await api('/api/config', { method: 'PUT', body: JSON.stringify({ colorProcessing, colorLeaderId }) });
    cfg.colorProcessing = saved.colorProcessing;
    cfg.colorLeaderId = saved.colorLeaderId;
    $('#colorSettings').close();
    toast('COLOR SETTINGS SAVED');
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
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
    cfg = await api('/api/config');
    renderCameras();
    const failure = result.results?.find(item => !item.ok)?.error;
    toast(`${result.ok}/${result.requested} CAMERASCOPE APPS RUNNING${failure ? ` — ${failure}` : ''}`);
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
    updateDa3RunActions();
  };
  $$('#splatCameraChoices input').forEach(input => { input.onchange = update; });
  update();
}

async function closeConfigurationReview() {
  const dialog = $('#configurationReviewDialog');
  configurationReviewController?.abort();
  configurationReviewController = null;
  $('#reviewConfigurationBtn').disabled = false;
  $('#reviewConfigurationBtn').textContent = 'REVIEW CONFIGURATION';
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
  if (configurationReviewController) return;
  const controller = new AbortController();
  configurationReviewController = controller;
  const timeout = setTimeout(() => controller.abort(new Error('Review timed out. Check the camera network and JPEG transfer port, then try again.')), 95000);
  try {
    readCaptureControls();
    button.disabled = true;
    button.textContent = 'CAPTURING REVIEW...';
    $('#configurationReviewGrid').innerHTML = '<div class="configuration-review-loading">CAPTURING CAMERAS...</div>';
    $('#configurationReviewOkBtn').disabled = true;
    dialog.showModal();
    cfg = await api('/api/config', { method:'PUT', body:JSON.stringify(cfg), signal:controller.signal });
    controller.signal.throwIfAborted();
    const review = await api('/api/configuration-review', { method:'POST', body:'{}', signal:controller.signal });
    if (configurationReviewController !== controller) {
      await api('/api/configuration-review', { method:'DELETE', body:JSON.stringify({ token:review.token }) });
      return;
    }
    configurationReviewToken = review.token;
    const ready = review.images.filter(image => image.ok).length;
    $('#configurationReviewSummary').textContent = `${ready}/${review.images.length} images captured independently / ISO ${cfg.iso} / ${cfg.exposureMs} ms / ${String(cfg.cameraFacing).toUpperCase()} camera`;
    $('#configurationReviewGrid').innerHTML = review.images.map(image => image.ok
      ? `<article class="configuration-review-card"><img src="${esc(image.url)}" alt="${esc(image.name)} configuration review"><strong>${esc(image.name)} / ${esc(image.ip)}</strong></article>`
      : `<article class="configuration-review-card failed"><div><strong>${esc(image.name)}</strong><br>${esc(image.error || 'CAPTURE FAILED')}</div></article>`
    ).join('');
    $('#configurationReviewOkBtn').disabled = false;
  } catch (error) {
    if (configurationReviewController === controller) {
      $('#configurationReviewGrid').innerHTML = `<div class="configuration-review-loading">${esc(error.message)}</div>`;
      $('#configurationReviewOkBtn').disabled = false;
    }
  } finally {
    clearTimeout(timeout);
    if (configurationReviewController === controller) {
      configurationReviewController = null;
      button.disabled = false;
      button.textContent = 'REVIEW CONFIGURATION';
    }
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

function syncPhoneIps(phones = []) {
  if (!cfg) return;
  cfg.phones.forEach((phone, index) => {
    const current = phones.find(item => item.id === phone.id && item.serial === phone.serial);
    if (!current?.ip) return;
    phone.ip = current.ip;
    const label = $(`.cam[data-camera="${index}"] .cam-bottom span`);
    if (label) label.textContent = current.ip;
    const input = $(`#phoneSettings [data-p="ip"][data-i="${index}"]`);
    const serialInput = $(`#phoneSettings [data-p="serial"][data-i="${index}"]`);
    // Preserve manual edits and focused fields while the settings dialog is open.
    if (input && document.activeElement !== input && input.value === input.defaultValue &&
        (!serialInput || serialInput.value === phone.serial)) {
      input.value = current.ip;
      input.defaultValue = current.ip;
    }
  });
}

async function pollGateway() {
  try {
    const gateway = await api('/api/gateway');
    if (!participantPreviewPending && gateway.participantPreview && (gateway.participantPreview.phoneId || null) !== (cfg.participantPreview?.phoneId || null)) {
      cfg.participantPreview = { phoneId:gateway.participantPreview.phoneId || null };
      renderCameras();
      renderColorLeaderSelector();
    }
    syncPhoneIps(gateway.phones);
    const discovery = gateway.ipDiscovery;
    const status = $('#phoneIpStatus');
    if (status && discovery) status.textContent = discovery.error
      ? 'IP discovery unavailable. Check the ADB connection, then use Wake + Restart.'
      : discovery.checkedAt
        ? `${discovery.detected} phone IPs verified at ${new Date(discovery.checkedAt).toLocaleTimeString()}. Use Wi-Fi Wake + Restart to refresh selected phones.`
        : 'Waiting for automatic IP discovery.';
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
  const previousFolder = cfg.outputRoot;
  const changes = {
    pcIp: $('#pcIp').value.trim(),
    connectionMode: $('#connectionMode').value,
    wirelessTransferPort: Number($('#wirelessTransferPort').value),
    wirelessAdbEnabled: $('#wirelessAdbEnabled').value === 'true',
    outputRoot: $('#outputRoot').value.trim(),
    cameraScopeRoot: $('#cameraScopeRoot').value.trim(),
    pythonExecutable: $('#pythonExecutable').value.trim() || 'python',
    official3dgsRoot: $('#official3dgsRoot').value.trim(),
    official3dgsPython: $('#official3dgsPython').value.trim(),
    official4dgsRoot: $('#official4dgsRoot').value.trim(),
    official4dgsPython: $('#official4dgsPython').value.trim(),
    adbExecutable: $('#adbExecutable').value.trim() || 'adb',
    phones: cfg.phones.map(phone => ({ ...phone }))
  };
  $$('[data-p]').forEach(element => {
    if (element.disabled) return;
    changes.phones[Number(element.dataset.i)][element.dataset.p] = element.type === 'checkbox' ? element.checked : element.value.trim();
  });
  try {
    const saved = await api('/api/config', { method: 'PUT', body: JSON.stringify(changes) });
    for (const key of Object.keys(changes)) cfg[key] = saved[key];
    cfg.outputFolders = saved.outputFolders;
    cfg.rigOutputRoot = saved.rigOutputRoot;
    if (cfg.connectionMode === 'wireless' && !cfg.wirelessAdbEnabled) cfg.wakeBeforeCapture = false;
  } catch (error) { toast(error.message); return; }
  if (cfg.outputRoot !== previousFolder) { location.reload(); return; }
  renderCameras();
  renderCaptureControls();
  $('#settings').close();
  toast('CONFIGURATION SAVED');
}

async function run(mode, stayOnCapture = false, options = {}) {
  try {
    if (participantPreviewPending) throw new Error('Wait for the preview device assignment to finish');
    const da3Selection = mode === 'compute' ? da3Request() : null;
    readCaptureControls();
    if (!selectedPhoneCount() && mode !== 'compute') throw new Error('Select at least one phone');
    cfg = await api('/api/config', { method: 'PUT', body: JSON.stringify(cfg) });
    job = await api('/api/run', {
      method: 'POST',
      body: JSON.stringify({
        mode,
        useCalibratedCameras: mode === 'full',
        calibrationSessionId: mode === 'full' ? $('#splatCalibrationSession').value : null,
        ...options,
        ...da3Selection
      })
    });
    renderJob();
    const messages = {
      apply: 'APPLYING CAMERA CONFIGURATION', sync: 'REFRESHING CLOCK SYNCHRONIZATION',
      capture: 'PHASE-ALIGNED CAPTURE STARTED', transfer: cfg.connectionMode === 'wireless' ? 'WI-FI TRANSFER STARTED' : 'USB TRANSFER STARTED',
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

function setReviewOrientation(value) {
  const orientation = ['landscape', 'portrait-cw', 'portrait-ccw'].includes(value) ? value : 'landscape';
  $('#reviewOrientation').value = orientation;
  $('#frameReview').dataset.orientation = orientation;
  $('#syncReviewGrid').dataset.orientation = orientation;
  try { localStorage.setItem(REVIEW_ORIENTATION_STORAGE_KEY, orientation); } catch {}
}

function renderSyncReview() {
  const frames = reviewData.frames || [];
  const unity = reviewData.unity;
  $('#reviewTimeLabel').textContent = unity ? 'SIMULATION TIME' : 'GROUP LEADER NS';
  $('#reviewSpreadLabel').textContent = unity ? 'CAMERA VIEWS' : 'DEVICE SPREAD';
  if (!frames.length) {
    $('#reviewPosition').textContent = 'NO FRAMES';
    $('#reviewSession').textContent = reviewData.message || 'Transfer a capture to begin review';
    $('#reviewLeader').textContent = '-';
    $('#reviewSpread').textContent = '-';
    $('#reviewPrev').disabled = true;
    $('#reviewNext').disabled = true;
    $('#reviewScrubber').max = 0;
    $('#reviewScrubber').value = 0;
    $('#syncReviewGrid').innerHTML = cfg.outputFolders?.active === 'unity'
      ? '<div class="review-empty">Finish a capture in Unity, then refresh.</div>'
      : '<div class="review-empty">No synchronized frame folders found yet.</div>';
    return;
  }
  reviewIndex = Math.max(0, Math.min(reviewIndex, frames.length - 1));
  const frame = frames[reviewIndex];
  const leader = Number(frame.groupedLeaderNs);
  const files = [...(frame.files || [])].sort((a, b) => Number(String(a.device || a.cameraId).replace(/\D/g, '')) - Number(String(b.device || b.cameraId).replace(/\D/g, '')));
  $('#reviewPosition').textContent = `FRAME ${String(reviewIndex + 1).padStart(6, '0')} / ${String(frames.length).padStart(6, '0')}`;
  $('#reviewSession').textContent = unity ? unity.source : `${reviewData.session} / ${reviewData.intervalNs ? (Number(reviewData.intervalNs) / 1e6).toFixed(6) + ' ms' : 'interval unavailable'}`;
  if (Number(reviewData.metrics?.phaseStaggerMs) > 0) {
    $('#reviewSession').textContent += ` / ${reviewData.metrics.phaseStaggerMs} ms stagger per phone`;
  }
  $('#reviewLeader').textContent = unity ? `${(leader / 1e9).toFixed(3)} s` : String(frame.groupedLeaderNs);
  $('#reviewSpread').textContent = unity ? String(files.length) : `${(Number(frame.spreadNs || 0) / 1e6).toFixed(3)} ms / ${Number(frame.droppedCount || 0)} dropped`;
  $('#reviewPrev').disabled = reviewIndex === 0;
  $('#reviewNext').disabled = reviewIndex === frames.length - 1;
  $('#reviewScrubber').max = Math.max(0, frames.length - 1);
  $('#reviewScrubber').value = reviewIndex;
  $('#syncReviewGrid').innerHTML = files.map(file => {
    if (unity) {
      const camera = esc(String(file.cameraId || file.device).toUpperCase());
      return `<article class="sync-frame-card"><div class="sync-frame-image"><img src="${esc(file.url)}" alt="${camera} simulated frame"></div><div class="sync-frame-stats"><div class="sync-frame-head"><strong>${camera}</strong><small>FRAME ${esc(frame.sequenceIndex)}</small></div></div></article>`;
    }
    const missing = file.dropped || file.actualLeaderNs == null;
    const deltaMs = missing ? null : (Number(file.actualLeaderNs) - leader) / 1e6;
    const image = file.viewable
      ? `<img src="${esc(file.url)}" alt="${esc(file.device)} synchronized frame" loading="eager">`
      : `<div class="sync-frame-missing">${file.transferFailed ? 'TRANSFER FAILED' : missing ? 'FRAME DROPPED' : 'PREVIEW UNAVAILABLE'}</div>`;
    const offset = missing ? (file.transferFailed ? 'TRANSFER FAILED' : 'DROPPED') : `<span>${deltaMs >= 0 ? '+' : ''}${deltaMs.toFixed(3)}</span><small> ms</small>`;
    const detail = missing ? (file.error || 'No frame saved') : file.actualLeaderNs;
    const staggerDetail = Number(reviewData.metrics?.phaseStaggerMs) > 0
      ? `<div class="sync-frame-time sync-frame-stagger"><div><span class="sync-stat-label">PLANNED</span> <span class="sync-stat-value">+${(Number(file.phaseOffsetNs || 0) / 1e6).toFixed(3)}<small> ms</small></span></div><div><span class="sync-stat-label">TARGET ERROR</span> <span class="sync-stat-value">${file.targetLeaderErrorNs == null ? 'UNAVAILABLE' : `${(Number(file.targetLeaderErrorNs) / 1e6).toFixed(3)}<small> ms</small>`}</span></div></div>` : '';
    return `<article class="sync-frame-card"><div class="sync-frame-image">${image}</div><div class="sync-frame-stats"><div class="sync-frame-head"><strong>${esc(String(file.device).toUpperCase())}</strong><div class="sync-frame-offset"><span class="sync-stat-label">GROUP OFFSET</span><span class="sync-stat-value ${missing ? 'sync-bad' : syncClass(deltaMs)}">${offset}</span></div></div><div class="sync-frame-time"><code title="${esc(detail)}">${esc(detail)}</code><small>${missing ? 'NO FILE' : `FRAME ${esc(file.frameNumber)}`}</small></div>${staggerDetail}</div></article>`;
  }).join('');
}

async function loadSyncReview(session = $('#reviewSessionSelect')?.value || null) {
  const request = ++reviewRequest;
  try {
    const query = session ? `?session=${encodeURIComponent(session)}` : '';
    const result = await api(`/api/sync-frames${query}`);
    if (request !== reviewRequest) return;
    reviewData = result;
    reviewIndex = Math.min(reviewIndex, Math.max(0, (reviewData.frames?.length || 1) - 1));
    renderSyncReview();
    renderTransferView();
  } catch (error) {
    if (request !== reviewRequest) return;
    reviewData = { frames: [], message: error.message };
    renderSyncReview();
    renderTransferView();
    toast(error.message);
  }
}

async function refreshFrameReview() {
  await loadSplatInputs();
  await loadSyncReview();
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
  for (const id of ['splatGen', 'pseudo4dGen', 'da3Review', 'splatReview', 'atgsGen', 'atgsReview']) {
    const panel = $(`#${id}`);
    panel.classList.remove('view', 'active');
    panel.classList.add('workflow-subview');
    panel.classList.toggle('active', id === 'splatGen');
    splatHost.appendChild(panel);
  }
}

function selectedGenerationDataset() {
  return (dynamic4dData.sessions || []).find(session => session.session === $('#dynamic4dDynamicSession').value);
}

function selectedGenerationCameras() {
  const session = selectedGenerationDataset();
  const available = session?.cameraIds || [];
  if (!session || !available.length) return [];
  if (!splatCameraSelections.has(session.session)) {
    let saved;
    try { saved = JSON.parse(localStorage.getItem(`splat-generation-cameras-v1:${session.session}`)); } catch {}
    splatCameraSelections.set(session.session, Array.isArray(saved) ? saved : available);
  }
  return available.filter(id => splatCameraSelections.get(session.session).includes(id));
}

function setGenerationCameras(cameraIds) {
  const session = selectedGenerationDataset();
  if (!session) return;
  const selected = (session.cameraIds || []).filter(id => cameraIds.includes(id));
  splatCameraSelections.set(session.session, selected);
  try { localStorage.setItem(`splat-generation-cameras-v1:${session.session}`, JSON.stringify(selected)); } catch {}
  updateDynamic4dRunActions();
}

function renderGenerationCameras() {
  const available = [...(selectedGenerationDataset()?.cameraIds || [])].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const selected = new Set(selectedGenerationCameras());
  $('#splatGenerationCameraChoices').innerHTML = available.map(id =>
    `<label><input type="checkbox" value="${esc(id)}" ${selected.has(id) ? 'checked' : ''}>${esc(id)}</label>`).join('');
}

function updateDynamic4dRunActions() {
  const session = selectedGenerationDataset();
  const calibrated = $('#splatGeometrySource').value === 'calibration';
  const model = $('#splatTrainingModel').value;
  const downscale = Number($('#splatImageDownscale').value);
  const single = model === '3dgs';
  const frames = session?.frames || [];
  const cameraIds = selectedGenerationCameras();
  const scopedFrames = single ? frames.filter(frame => String(frame.index) === $('#splatTrainingFrame').value) : frames;
  const insufficient = scopedFrames.find(frame => (frame.cameraIds || []).filter(id => cameraIds.includes(id)).length < 3);
  const cameraError = cameraIds.length < 3 ? 'Select at least three cameras.'
    : insufficient ? `Frame ${insufficient.index} has fewer than three selected camera views. Include more cameras.` : '';
  const profiles = dynamic4dData.calibrationProfiles || [];
  const profile = profiles.find(p => p.id === $('#dynamic4dCalibration').value);
  const missing = calibrated && profile ? cameraIds.filter(id => !profile.cameraIds.includes(id)) : [];
  const profileError = !calibrated ? '' : missing.length
    ? `Calibration is missing ${missing.join(', ')}. Choose another profile or deselect those cameras.`
    : profile ? '' : profiles.length ? 'Choose the calibration used for this dataset.' : cfg?.outputFolders?.active === 'unity'
      ? 'Save a calibration for at least three cameras in Unity using Tools → Rig Simulator → Multicamera ChArUco, then refresh.'
      : 'No calibration profile is available. Solve calibration or choose COLMAP.';
  const sameCameras = run => {
    const previous = run.cameraIds || session?.cameraIds || [];
    return previous.length === cameraIds.length && cameraIds.every(id => previous.includes(id));
  };
  const compatibleServer = dynamic4dData.generationApiVersion === 3;
  const busy = splatGenerationPending || job?.state === 'running' || calibrationData.job?.state === 'running';
  $('#splatCalibrationField').hidden = !calibrated;
  $('#splatTrainingFrameField').hidden = !single;
  $('#splatDatasetHint').textContent = session ? `${session.frameCount} frames in this dataset.` : 'Select a transferred capture dataset.';
  $('#splatGenerationCameras').disabled = busy || splatDatasetLoading;
  $('#splatCameraCount').textContent = `${cameraIds.length} / ${session?.cameraIds?.length || 0} selected`;
  $('#splatGeometryHint').textContent = $('#splatGeometrySource').value === 'unity'
    ? 'Use the camera poses and off-axis projection recorded when Unity rendered each image.'
    : session?.unity && !session.unity.hasProjection && !calibrated ? 'This older Unity capture has no recorded projection matrix. Use its matching Calibration Profile when available; COLMAP can fail on scenes with little texture.'
    : calibrated
    ? 'The calibration profile is converted to COLMAP automatically before training.'
    : 'COLMAP estimates the fixed camera rig from one timestamp in the dataset.';
  $('#splatTrainingHint').textContent = single
    ? 'Train one 3D Gaussian splat using the selected cameras in one frame.'
    : `Train one temporal 4D Gaussian model using the selected cameras and all ${session?.frameCount || 0} frames.`;
  const example = `${Math.floor(1920 / downscale)} × ${Math.floor(1080 / downscale)}`;
  $('#splatResolutionHint').textContent = `1920 × 1080 input becomes ${example}. Higher resolutions use more memory. `
    + (calibrated || $('#splatGeometrySource').value === 'unity' ? 'Applies to fixed-camera triangulation and training images.' : 'Applies to training images; COLMAP estimates geometry at source resolution.');
  $('#trainDynamic4d').textContent = `TRAIN OFFICIAL ${model.toUpperCase()}`;
  const invalid = !compatibleServer || ![1, 2, 3, 4].includes(downscale) || !session || splatDatasetLoading || !frames.length || Boolean(cameraError) || (single
    ? !frames.some(frame => String(frame.index) === $('#splatTrainingFrame').value)
    : frames.length < 2) || Boolean(profileError);
  $('#trainDynamic4d').disabled = busy || invalid;
  for (const id of ['dynamic4dDynamicSession', 'splatGeometrySource', 'dynamic4dCalibration', 'splatTrainingModel', 'splatTrainingFrame', 'splatImageDownscale', 'refreshDynamic4d']) {
    $(`#${id}`).disabled = busy || (id === 'splatTrainingFrame' && splatDatasetLoading);
  }
  const running = job?.mode === 'dynamic4d' && job?.session === session?.session
    && job.trainingModel === model && job.poseSource === $('#splatGeometrySource').value
    && (job.downscale ?? 4) === downscale
    && (!calibrated || job.calibrationSessionId === $('#dynamic4dCalibration').value)
    && (!single || String(job.frameIndex) === $('#splatTrainingFrame').value) && sameCameras(job);
  const matching = (dynamic4dData.runs || []).find(run => run.command === 'train'
    && run.dynamicSession === session?.session && run.trainingModel === model
    && run.poseSource === $('#splatGeometrySource').value
    && (run.downscale ?? 4) === downscale
    && (!calibrated || run.calibrationSessionId === $('#dynamic4dCalibration').value)
    && (!single || String(run.frameIndex) === $('#splatTrainingFrame').value) && sameCameras(run));
  $('#dynamic4dState').textContent = running ? job.state.toUpperCase() : matching ? matching.status.toUpperCase() : 'READY';
  const outputRun = running ? job : matching;
  $('#splatOutputHint').textContent = outputRun?.runId
    ? `${running && job.state === 'running' ? 'Current' : 'Latest'} output folder: ${outputRun.runId}. Each new training creates a separate folder.`
    : 'Each training creates a separate output folder, including repeat runs on the same dataset.';
  $('#splatGenerationStatus').textContent = !compatibleServer ? 'The server is using an older Splat Gen version. Restart the server and refresh this page.'
    : !splatDatasetLoading && session && (cameraError || profileError) ? cameraError || profileError : running ? job.failure || job.phase : matching?.failure
    || (matching?.status === 'complete' ? 'Training complete. Open Splat review to view the result.'
    : splatDatasetLoading ? 'Loading dataset frames…' : !single && session && frames.length < 2
      ? '4DGS requires at least two frames. Choose 3DGS for this dataset.'
      : '');
}

async function loadGenerationFrames() {
  const sessionName = $('#dynamic4dDynamicSession').value;
  const source = $('#splatGeometrySource');
  const unity = selectedGenerationDataset()?.unity;
  $('#unityCameraOption').disabled = $('#unityCameraOption').hidden = !unity?.hasProjection;
  if (geometryDatasetName !== sessionName) {
    if (unity || source.value === 'unity') source.value = unity?.hasProjection ? 'unity' : 'colmap';
    geometryDatasetName = sessionName;
  }
  const request = ++splatDatasetRequest;
  const previous = $('#splatTrainingFrame').value;
  splatDatasetLoading = true;
  renderGenerationCameras();
  $('#splatTrainingFrame').innerHTML = '<option value="">LOADING FRAMES</option>';
  updateDynamic4dRunActions();
  try {
    const data = sessionName ? await api(`/api/splat-inputs?session=${encodeURIComponent(sessionName)}`) : { sessions: [] };
    if (request !== splatDatasetRequest || sessionName !== $('#dynamic4dDynamicSession').value) return;
    const session = selectedGenerationDataset();
    const loaded = data.sessions.find(item => item.session === sessionName);
    const frames = loaded?.frames || [];
    if (session) { session.frames = frames; session.cameraIds = loaded?.cameraIds || session.cameraIds || []; }
    renderGenerationCameras();
    $('#splatTrainingFrame').innerHTML = frames.length
      ? frames.map(frame => `<option value="${esc(frame.index)}">FRAME ${esc(frame.index)} / ${frame.cameraCount} CAMERAS</option>`).join('')
      : '<option value="">NO FRAMES</option>';
    if (frames.some(frame => String(frame.index) === previous)) $('#splatTrainingFrame').value = previous;
  } catch (error) {
    if (request === splatDatasetRequest) {
      const session = selectedGenerationDataset();
      if (session) session.frames = [];
      $('#splatTrainingFrame').innerHTML = '<option value="">UNABLE TO LOAD FRAMES</option>';
      toast(error.message);
    }
  } finally {
    if (request === splatDatasetRequest) { splatDatasetLoading = false; updateDynamic4dRunActions(); }
  }
}

async function loadDynamic4dState() {
  try {
    dynamic4dData = await api('/api/dynamic4d');
    const sessions = dynamic4dData.sessions || [];
    const select = $('#dynamic4dDynamicSession');
    const previous = select.value;
    select.innerHTML = sessions.length
      ? sessions.map(session => `<option value="${esc(session.session)}">${esc(session.unity?.source || session.session)}</option>`).join('')
      : '<option value="">NO DATASET FOUND</option>';
    if (sessions.some(session => session.session === previous)) select.value = previous;
    const calibration = $('#dynamic4dCalibration');
    const previousCalibration = calibration.value;
    const profiles = dynamic4dData.calibrationProfiles || [];
    const prompt = cfg?.outputFolders?.active === 'unity' && profiles.length > 1 ? '<option value="">SELECT A CALIBRATION</option>' : '';
    calibration.innerHTML = profiles.length
      ? prompt + profiles.map(profile => `<option value="${esc(profile.id)}">${esc(profile.label || profile.id)}${profile.cameraCount ? ` / ${profile.cameraCount} CAMERAS` : ''}</option>`).join('')
      : '<option value="">NO CALIBRATION PROFILE</option>';
    if (profiles.some(profile => profile.id === previousCalibration)) calibration.value = previousCalibration;
    await loadGenerationFrames();
  } catch (error) { toast(error.message); }
}

function dynamic4dRequest() {
  const trainingModel = $('#splatTrainingModel').value;
  const poseSource = $('#splatGeometrySource').value;
  return {
    command: 'train', dynamicSession: $('#dynamic4dDynamicSession').value, poseSource, trainingModel,
    cameraIds: selectedGenerationCameras(),
    downscale: Number($('#splatImageDownscale').value),
    calibrationSessionId: poseSource === 'calibration' ? $('#dynamic4dCalibration').value : null,
    frameIndex: trainingModel === '3dgs' ? Number($('#splatTrainingFrame').value) : null
  };
}

async function runDynamic4d() {
  if (splatGenerationPending || $('#trainDynamic4d').disabled) return;
  splatGenerationPending = true;
  updateDynamic4dRunActions();
  try {
    job = await api('/api/dynamic4d/run', { method: 'POST', body: JSON.stringify(dynamic4dRequest()) });
    renderJob();
    toast('OFFICIAL SPLAT GENERATION STARTED');
  } catch (error) { toast(error.message); }
  finally { splatGenerationPending = false; updateDynamic4dRunActions(); }
}

function switchDeviceTab(id) {
  $$('[data-device-tab]').forEach(button => button.classList.toggle('active', button.dataset.deviceTab === id));
  $$('#deviceWorkflowPanels > .workflow-subview').forEach(panel => panel.classList.toggle('active', panel.id === id));
  if (id === 'calibSync') loadCharucoState();
  if (id === 'captureTransfer') loadSyncReview();
}

function updateAtgsLayout() {
  const focus = $('#splat').classList.contains('active') && ['atgsGen', 'atgsReview'].some(id => $(`#${id}`).classList.contains('active'));
  document.body.classList.toggle('atgs-focus', focus);
}

function switchSplatTab(id) {
  $$('[data-splat-tab]').forEach(button => button.classList.toggle('active', button.dataset.splatTab === id));
  $$('#splatWorkflowPanels > .workflow-subview').forEach(panel => panel.classList.toggle('active', panel.id === id));
  updateAtgsLayout();
  if (id === 'splatGen') loadDynamic4dState();
  if (id === 'pseudo4dGen') loadSplatInputs();
  for (const [tab, frameId] of [['atgsGen', 'atgsGenerateFrame'], ['atgsReview', 'atgsReviewFrame']]) {
    const frame = $(`#${frameId}`);
    if (id === tab && !frame.getAttribute('src')) frame.src = frame.dataset.src;
    if (id !== tab && tab === 'atgsReview') frame.contentWindow?.postMessage({ type: 'atgs-pause' }, location.origin);
  }
  if (id === 'splatReview') {
    resizeCanvas();
    if (!playbackLoaded) initPlayback();
    else refreshPlaybackSessions($('#splatSession').value).catch(error => toast(error.message));
  }
  if (id === 'da3Review') {
    if (!da3Review) da3Review = new window.Da3ReviewController();
    da3Review.initialize().catch(error => toast(error.message));
  }
}

function switchTab(id) {
  if (id === 'capture' || id === 'transfer') id = 'captureTransfer';
  const deviceTabs = ['calibSync', 'synchronization', 'captureTransfer'];
  const splatTabs = ['splatGen', 'pseudo4dGen', 'da3Review', 'splatReview', 'atgsGen', 'atgsReview'];
  const topLevel = deviceTabs.includes(id) ? 'devices' : splatTabs.includes(id) ? 'splat' : id;
  $$('.tab').forEach(button => button.classList.toggle('active', button.dataset.tab === topLevel));
  $$('.workspace > .view').forEach(view => view.classList.toggle('active', view.id === topLevel));
  if (deviceTabs.includes(id)) switchDeviceTab(id);
  if (splatTabs.includes(id)) switchSplatTab(id);
  if (topLevel === 'frameReview') refreshFrameReview();
  if (id === 'splat' && $('#splatGen').classList.contains('active')) loadDynamic4dState();
  updateAtgsLayout();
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

let splatProgressPolling = false;
async function pollSplatProgress() {
  if (splatProgressPolling) return;
  splatProgressPolling = true;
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
  finally { splatProgressPolling = false; }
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
  $$('#syncBtn,#captureBtn,#transferBtn,#computePseudo4dBtn,#trainDynamic4d').forEach(button => { button.disabled = job.state === 'running'; });
  updateDa3RunActions();
  updateDynamic4dRunActions();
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

function resizeCanvas() { viewer?.resize(); da3Review?.resize(); pointViewer?.resize(); cudaViewer?.resize(); }
function playbackTime(index) {
  const seconds = index / Number(cfg?.frameRate || 30);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${String(minutes).padStart(2, '0')}:${rest.toFixed(3).padStart(6, '0')}`;
}

let embeddedSplatViewRequest = 0;

function frameEmbedded3dgs(iframe, previewCamera, request) {
  let attempts = 0;
  const apply = () => {
    if (request !== embeddedSplatViewRequest || iframe.classList.contains('hidden')) return;
    const scene = iframe.contentWindow?.scene;
    const splat = scene?.getElementsByType?.('splat')?.[0];
    if (splat && scene.camera && iframe.contentWindow.location.href === iframe.src) {
      if (previewCamera) {
        // SuperSplat applies its own display transform to COLMAP PLYs. Apply
        // that same transform to the saved camera, without changing the model.
        const vector = scene.camera.focalPoint;
        const position = splat.worldTransform.transformPoint(vector.clone().set(...previewCamera.position));
        const target = splat.worldTransform.transformPoint(vector.clone().set(...previewCamera.target));
        scene.events.fire('camera.setPose', { position, target,
          fov: iframe.clientWidth > iframe.clientHeight ? previewCamera.horizontalFov : previewCamera.verticalFov }, 0);
      } else {
        scene.events.fire('camera.focus');
      }
      return;
    }
    // Import finishes asynchronously after the iframe document loads.
    if (++attempts < 300) setTimeout(apply, 200);
  };
  apply();
}

function playbackFrameDurationMs() {
  return 1000 / Math.max(1, Number(cfg?.frameRate || 30));
}

async function loadPlaybackSession(session) {
  const viewRequest = ++embeddedSplatViewRequest;
  playing = false;
  clearTimeout(playbackTimer);
  $('#playBtn').textContent = 'PLAY';
  $('#playbackStatus').textContent = 'LOADING SPLAT SESSION';
  $('#viewerEmpty').classList.remove('hidden');
  $('#viewerEmpty').textContent = 'LOADING SPLAT SESSION';
  const loaded = await api(`/api/playback-frames?session=${encodeURIComponent(session)}`);
  if (viewRequest !== embeddedSplatViewRequest) return;
  playbackData = loaded;
  const frames = playbackData.frames || [];
  const temporalSuperSplat = String(session || '').startsWith('dynamic:');
  const embeddedSuperSplat = frames.length > 0 && (temporalSuperSplat || String(session || '').startsWith('3dgs:'));
  const superSplatFrame = $('#superSplatFrame');
  $('#splatReview').classList.toggle('supersplat-active', embeddedSuperSplat);
  superSplatFrame.classList.toggle('hidden', !embeddedSuperSplat);
  $('#splatCanvas').classList.toggle('hidden', embeddedSuperSplat);
  if (!embeddedSuperSplat && superSplatFrame.src && superSplatFrame.src !== 'about:blank') superSplatFrame.src = 'about:blank';
  $('#pseudo4dNotice').classList.toggle('hidden', !playbackData.demo);
  $('#splatDensity').disabled = !playbackData.demo;
  viewer?.setDensity(playbackData.demo ? Number($('#splatDensity').value) / 100 : 1);
  playbackIndex = 0;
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
  if (embeddedSuperSplat) {
    superSplatFrame.onload = temporalSuperSplat ? null
      : () => frameEmbedded3dgs(superSplatFrame, loaded.previewCamera, viewRequest);
    if (temporalSuperSplat) {
      const manifest = `/api/supersplat/sequence?session=${encodeURIComponent(session)}`;
      superSplatFrame.src = `/supersplat/index.html?sequence=${encodeURIComponent(manifest)}`;
    } else {
      // SuperSplat needs a .ply URL for format detection and a display filename.
      superSplatFrame.src = `/supersplat/index.html?load=${encodeURIComponent(frames[0].url)}&filename=point_cloud.ply`;
    }
    $('#playbackScene').textContent = `${session} / EMBEDDED SUPERSPLAT`;
    $('#playbackStatus').textContent = temporalSuperSplat ? 'SUPERSPLAT EDITOR / TEMPORAL FREE VIEW' : 'SUPERSPLAT EDITOR / 3DGS FREE VIEW';
    $('#viewerEmpty').classList.add('hidden');
    return;
  }
  await showPlaybackFrame(0);
}

async function refreshPlaybackSessions(preferredSession) {
  const button = $('#refreshSplats');
  button.disabled = true;
  try {
    const data = await api('/api/playback-sessions');
    playbackSessions = await Promise.all((data.sessions || []).map(async item => {
      if (item.kind !== 'colmap-diagnostic') return item;
      let backend = item.initializationBackend;
      // Read provenance from the diagnostic while an older server is still
      // running a training job and cannot be restarted to refresh its labels.
      if (backend === undefined) {
        try {
          const diagnostic = await api(`/api/dynamic4d/colmap-diagnostic?run=${encodeURIComponent(item.session.slice('static:'.length))}`);
          backend = diagnostic.initializationBackend;
        } catch { backend = null; }
      }
      const source = item.sourceSession || (item.label || '').split(' / ').slice(2).join(' / ') || item.session;
      return { ...item, label: `COLMAP DATASET DIAGNOSTIC / ${colmapInitializationLabel(backend)} / ${source}` };
    }));
    playbackSessions = playbackSessions.map(item => {
      if (!['official-3dgs', 'dynamic4d-model', 'colmap-diagnostic'].includes(item.kind)) return item;
      const runLabel = item.runLabel || item.createdAt || item.runId || item.session;
      return { ...item, label: `${item.label} / RUN ${runLabel}` };
    });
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
    const meanError = activePlaybackViewer.metrics?.reprojectionErrorPx?.mean ?? activePlaybackViewer.metrics?.meanReprojectionErrorPx;
    $('#playbackStatus').textContent = pointCloudMode
      ? `${activePlaybackViewer.count.toLocaleString()} POINTS / ${activePlaybackViewer.cameraCount} FIXED CAMERAS${Number.isFinite(meanError) ? ` / ${meanError.toFixed(2)} PX MEAN REPROJECTION ERROR` : ''}`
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
  const requestedAtgsView = new URLSearchParams(location.search).get('view');
  if (['atgsGen', 'atgsReview'].includes(requestedAtgsView)) switchTab(requestedAtgsView);
  else if (cfg.outputFolders?.active === 'unity') switchTab('frameReview');
  $('#settingsBtn').onclick = settings;
  $('#colorSettingsBtn').onclick = openColorSettings;
  $('#reviewConfigurationBtn').onclick = reviewConfiguration;
  $('#configurationReviewOkBtn').onclick = closeConfigurationReview;
  $('#configurationReviewDialog').addEventListener('cancel', event => { event.preventDefault(); closeConfigurationReview(); });
  $('#popoutLogBtn').onclick = popOutProcessLog;
  $('#openParticipantPreviewBtn').onclick = openParticipantPreview;
  $('#participantPreviewDevice').onchange = changeParticipantPreview;
  $('#wakeParticipantPreviewBtn').onclick = () => wakeParticipantPreview();
  $('#closeProcessLogBtn').onclick = () => $('#processLogDialog').close();
  $('#saveSettings').onclick = save;
  $('#saveColorSettings').onclick = saveColorSettings;
  $$('[data-settings-tab]').forEach(button => { button.onclick = () => switchSettingsTab(button.dataset.settingsTab); });
  $$('[data-calibration-tab]').forEach(button => { button.onclick = () => switchCalibrationTab(button.dataset.calibrationTab); });
  $('#startCharucoSessionBtn').onclick = startCharucoSession;
  $('#resumeCharucoSessionBtn').onclick = resumeCharucoSession;
  $('#captureCharucoPoseBtn').onclick = captureCharucoPose;
  $('#finishCharucoSessionBtn').onclick = finishCharucoSession;
  $('#cancelCharucoSessionBtn').onclick = cancelCharucoSession;
  $('#runCalibrationBtn').onclick = () => runCalibrationSolve();
  $('#capturePoseCalibrationBtn').onclick = capturePoseCalibration;
  $('#poseIntrinsicProfile').onchange = renderPoseCalibration;
  $('#poseCalibrationSession').onchange = renderPoseCalibration;
  $('#restartCalibrationBtn').onclick = () => runCalibrationSolve(true);
  $('#calibrationExecutionMode').onchange = renderCalibrationResult;
  $('#calibrationStages').onclick = event => {
    const button = event.target.closest('[data-calibration-stage]');
    if (!button) return;
    calibrationReview.stageId = button.dataset.calibrationStage;
    renderCalibrationResult();
  };
  $('#calibrationSessionSelect').onchange = renderCalibrationResult;
  $('#splatCalibrationSession').onchange = renderSplatCalibrationProfiles;
  $('#splatPoseSource').onchange = renderSplatCalibrationProfiles;
  $('#splatInputSession').onchange = event => loadSplatInputs(event.target.value);
  $('#splatFrameScope').onchange = renderSplatInputs;
  $('#splatInputFrame').onchange = renderSplatInputs;
  $('#refreshSplatInputs').onclick = () => Promise.all([loadSplatInputs(), loadCalibrationPipeline()]);
  $('#refreshDynamic4d').onclick = () => loadDynamic4dState();
  $('#publishUnityRig').onclick = publishUnityProfile;
  $('#trainDynamic4d').onclick = runDynamic4d;
  try {
    const saved = localStorage.getItem(SPLAT_RESOLUTION_STORAGE_KEY);
    if (['1', '2', '3', '4'].includes(saved)) $('#splatImageDownscale').value = saved;
  } catch {}
  $('#splatImageDownscale').onchange = () => {
    try { localStorage.setItem(SPLAT_RESOLUTION_STORAGE_KEY, $('#splatImageDownscale').value); } catch {}
    updateDynamic4dRunActions();
  };
  $('#dynamic4dDynamicSession').onchange = loadGenerationFrames;
  $('#splatGenerationCameraChoices').onchange = () => setGenerationCameras(
    $$('#splatGenerationCameraChoices input:checked').map(input => input.value));
  $('#splatSelectAllCameras').onclick = () => {
    setGenerationCameras(selectedGenerationDataset()?.cameraIds || []);
    renderGenerationCameras();
  };
  for (const id of ['splatGeometrySource', 'dynamic4dCalibration', 'splatTrainingModel', 'splatTrainingFrame']) {
    $(`#${id}`).onchange = updateDynamic4dRunActions;
  }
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
  $('#computePseudo4dBtn').onclick = () => run('compute', true);
  $('#stopBtn').onclick = stopWorkflow;
  $('#refreshReview').onclick = refreshFrameReview;
  $('#reviewSessionSelect').onchange = event => {
    reviewIndex = 0;
    loadSyncReview(event.target.value);
  };
  $('#reviewPrev').onclick = () => showReviewFrame(reviewIndex - 1);
  let savedReviewOrientation = 'landscape';
  try { savedReviewOrientation = localStorage.getItem(REVIEW_ORIENTATION_STORAGE_KEY) || 'landscape'; } catch {}
  setReviewOrientation(savedReviewOrientation);
  $('#reviewOrientation').onchange = event => setReviewOrientation(event.target.value);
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
  $('#frameCountInput').oninput = editFrameCount;
  $('#frameCountInput').onchange = event => {
    editFrameCount(event);
    event.target.value = cfg.frameCount;
  };
  $('#phaseStaggerMsInput').oninput = event => {
    const value = Number(event.target.value);
    if (!Number.isFinite(value) || value < 0 || value > 1000) return;
    cfg.phaseStaggerMs = value;
    renderPhaseStagger();
    $('#capturePlanState').textContent = `${selectedPhoneCount()} devices armed / ${value} ms stagger per phone`;
  };
  $('#alignBeforeCapture').onchange = event => { cfg.alignBeforeCapture = event.target.checked; };
  $$('[data-step]').forEach(button => {
    button.onclick = () => {
      const key = button.dataset.step;
      const direction = Number(button.dataset.dir);
      cfg[key] = Math.max(1, Number(cfg[key]) + direction);
      renderCameras();
      renderFrameCount();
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
  await loadPoseCalibration();
  await pollSplatProgress();
  setInterval(pollSplatProgress, 1500);
  setInterval(loadCharucoState, 2000);
  setInterval(loadCalibrationPipeline, 2000);
  setInterval(loadPoseCalibration, 2000);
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
