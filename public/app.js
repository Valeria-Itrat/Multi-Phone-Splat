let cfg;
let job;
let playing = false;
let reviewData = { frames: [] };
let reviewIndex = 0;
let splatProgress = { session: null, completed: 0, total: 0, percent: 0 };
let viewer = null;
let playbackSessions = [];
let playbackData = { session: null, frames: [] };
let playbackIndex = 0;
let playbackTimer = 0;
let playbackLoaded = false;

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

function selectedPhoneCount() {
  return cfg.phones.filter(phone => phone.enabled !== false).length;
}

function updateSelectedCount() {
  const count = selectedPhoneCount();
  $('#selectedCount').textContent = count;
  $('#onlineCount').textContent = `${count} selected / ${cfg.phones.length} configured`;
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
  $('#intervalDisplay').textContent = job?.authoritativeIntervalNs
    ? `${(Number(job.authoritativeIntervalNs) / 1e6).toFixed(6)} MS / ${String(job.intervalSource || 'MEASURED').toUpperCase()}`
    : 'AUTO / MEASURED';
}

function readCaptureControls() {
  cfg.sessionPrefix = $('#sessionPrefix').value.trim() || 'multi-phone-splat';
  cfg.frameCount = Math.max(1, Math.min(300, Number($('#frameCountInput').value) || 90));
  cfg.jpegQuality = Math.max(1, Math.min(100, Number($('#jpegQualityInput').value) || 90));
  cfg.alignBeforeCapture = $('#alignBeforeCapture').checked;
  cfg.wakeBeforeCapture = $('#wakeBeforeCapture').checked;
  cfg.captureKind = 'yuv-jpeg';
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
  $('#settings').showModal();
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
  cfg.pcIp = $('#pcIp').value.trim();
  cfg.outputRoot = $('#outputRoot').value.trim();
  cfg.cameraScopeRoot = $('#cameraScopeRoot').value.trim();
  cfg.pythonExecutable = $('#pythonExecutable').value.trim() || 'python';
  cfg.adbExecutable = $('#adbExecutable').value.trim() || 'adb';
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
    job = await api('/api/run', { method: 'POST', body: JSON.stringify({ mode }) });
    renderJob();
    const messages = {
      apply: 'APPLYING CAMERA CONFIGURATION', sync: 'REFRESHING CLOCK SYNCHRONIZATION',
      capture: 'PHASE-ALIGNED CAPTURE STARTED', transfer: 'ADB TRANSFER STARTED',
      compute: 'GAUSSIAN SPLAT COMPUTE STARTED', full: 'FULL WORKFLOW STARTED'
    };
    toast(messages[mode]);
    if (!stayOnCapture) switchTab('process');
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
  } catch (error) {
    reviewData = { frames: [], message: error.message };
    renderSyncReview();
    toast(error.message);
  }
}

function showReviewFrame(index) {
  reviewIndex = index;
  renderSyncReview();
}

function switchTab(id) {
  $$('.tab').forEach(button => button.classList.toggle('active', button.dataset.tab === id));
  $$('.view').forEach(view => view.classList.toggle('active', view.id === id));
  if (id === 'playback') {
    resizeCanvas();
    if (!playbackLoaded) initPlayback();
  }
  if (id === 'syncReview') loadSyncReview();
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
  $('.capture-status').classList.toggle('complete', job.state === 'complete');
  $('.capture-status').classList.toggle('failed', job.state === 'failed');
  $$('#applyBtn,#syncBtn,#captureBtn,#transferBtn,#computeBtn,#fullRunBtn').forEach(button => { button.disabled = job.state === 'running'; });
  $('#stopBtn').disabled = job.state !== 'running';
  initPipeline(job.workflow);
  renderCaptureMetrics();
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
  renderCameras();
  renderCaptureControls();
  renderJob();
  $('#cameraFacing').value = cfg.cameraFacing || 'rear';
  $('#captureKind').value = 'yuv-jpeg';
  $$('.tab').forEach(button => { button.onclick = () => switchTab(button.dataset.tab); });
  $('#settingsBtn').onclick = settings;
  $('#saveSettings').onclick = save;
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
    if (!$('#syncReview').classList.contains('active')) return;
    if (event.key === 'ArrowLeft' && reviewIndex > 0) showReviewFrame(reviewIndex - 1);
    if (event.key === 'ArrowRight' && reviewIndex < (reviewData.frames?.length || 0) - 1) showReviewFrame(reviewIndex + 1);
  });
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
  await pollSplatProgress();
  setInterval(pollSplatProgress, 1500);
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
