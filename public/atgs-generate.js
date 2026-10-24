'use strict';
const $ = id => document.getElementById(id);
let library, current, prompts, dirty = false, tool = 'box', picture, drag, imageVersion = 0, pending = false, requestVersion = 0, lastState = '';
const canvas = $('subjectCanvas'), ctx = canvas.getContext('2d');
const api = async (route, value) => {
  const response = await fetch('/api/atgs' + route, value === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  const result = await response.json(); if (!response.ok) throw new Error(result.error || 'AT-GS request failed.'); return result;
};
function notice(message, error = false) { $('notice').hidden = !message; $('notice').textContent = message; $('notice').classList.toggle('error', error); }
async function perform(fn) { if (pending) return; pending = true; updateButtons(); try { await fn(); } catch (e) { notice(e.message, true); } finally { pending = false; updateButtons(); } }
function currentCamera() { return $('camera').value; }
function firstFrame(camera) { return current.manifest.frames.find(f => f.views.some(v => v.camera === camera)).frame; }
function imageUrl(camera, frame, review = false, preview = false) { return '/api/atgs/' + (review ? 'review-image' : 'image') + '?' + new URLSearchParams({ run: current.id, camera, frame, preview: preview ? 1 : 0 }); }
function updateButtons() {
  const busy = pending || library?.busy || current?.state === 'running';
  const editable = current?.manifest && !current.locked && !busy;
  const all = current?.manifest?.cameras.every(c => prompts?.cameras[c]?.box);
  $('prepare').disabled = busy || !library?.runtime.ready;
  for (const id of ['savePrompts', 'previewMasks', 'generateMasks', 'clearPrompt']) $(id).disabled = !editable;
  $('savePrompts').disabled ||= !all;
  $('previewMasks').disabled ||= dirty || !current?.hasPrompts;
  $('generateMasks').disabled ||= dirty || !current?.hasPrompts;
  $('train').disabled = busy || current?.external || !current?.hasMasks || dirty || current?.state === 'trained';
  $('train').textContent = current?.locked && !current?.external && current?.state !== 'trained' ? 'RESUME AT-GS' : 'TRAIN AT-GS';
  $('trainHint').textContent = current?.external ? 'Existing experiment · training files are read-only.' : current?.state === 'trained' ? 'Training complete. Open AT-GS Review.' : current?.hasMasks ? 'Full-sequence masks are ready.' : 'Generate all masks before training.';
  $('stop').hidden = current?.state !== 'running' || current?.external;
  $('stop').disabled = pending;
  $('promptHint').textContent = current?.locked ? 'Selections are locked for this trained or imported run. Create a new run to change them.' : dirty ? 'Unsaved changes. Save every camera selection before running SAM.' : 'The first available image of each camera is used for tracking.';
  if (current?.manifest) $('promptCount').textContent = `${current.manifest.cameras.filter(c => prompts?.cameras[c]?.box).length} / ${current.manifest.cameras.length} cameras selected`;
  atgsControls.sync();
}
async function refresh(selected = $('runs').value) {
  library = await api('');
  $('runtime').textContent = library.runtime.ready ? 'RUNTIME READY' : 'RUNTIME NOT FOUND';
  $('runtime').title = library.runtime.path;
  if (!library.runtime.ready) notice(`AT-GS runtime is incomplete: ${library.runtime.missing.join(', ')}. Set ATGS_RUNTIME_ROOT on the server.`, true);
  for (const [id, rows] of [['sessions', library.sessions], ['calibrations', library.calibrations]]) {
    $(id).replaceChildren(...(rows || []).map(row => { const o = document.createElement('option'); o.value = row.path; o.label = row.label; return o; }));
  }
  $('runs').replaceChildren(...library.runs.map(r => new Option(`${r.session} · ${r.frames} frames · ${r.state}${r.external ? ' · existing experiment' : ''}`, r.id)));
  if (library.runs.some(r => r.id === selected)) $('runs').value = selected;
  if (!$('session').value && library.sessions?.length) $('session').value = library.sessions[0].path;
  if ($('runs').value) await loadRun($('runs').value);
  updateButtons();
}
async function loadRun(id) {
  const version = ++requestVersion, run = await api('/run?run=' + encodeURIComponent(id));
  if (version !== requestVersion) return;
  const changed = current?.id !== id, arrived = !current?.manifest && run.manifest;
  current = run;
  localStorage.setItem('atgs-generate-run', run.id);
  $('runPanel').hidden = false;
  $('status').textContent = `${run.state.replaceAll('_', ' ').toUpperCase()}${run.state === 'running' ? ' · ' + run.action : ''}${run.state === 'running' && run.action === 'train' && run.stage ? ' / ' + run.stage : ''}\n${run.frames} frames · ${run.cameras} cameras${run.seconds ? ' · training ' + Math.round(run.seconds / 60) + ' min' : ''}${run.completedFrames && run.state === 'running' ? ' · ' + run.completedFrames + ' frames saved' : ''}${run.error ? '\n' + run.error : ''}`;
  $('runPath').textContent = run.directory; $('log').textContent = run.log || 'No application process log for this run.';
  $('reviewLink').href = '/atgs-review.html?run=' + run.id;
  $('subjectPanel').hidden = !run.manifest; $('maskPanel').hidden = !run.manifest;
  if (changed || arrived) {
    dirty = false; prompts = structuredClone(run.prompts || { turns: run.manifest?.upright_quarter_turns || 0, cameras: {} });
    $('camera').replaceChildren(...(run.manifest?.cameras || []).map(c => new Option(c, c)));
    $('maskFrame').max = Math.max(0, run.frames - 1); $('maskFrame').value = 0;
    $('maskMode').value = run.hasMasks ? 'full' : 'preview';
    if (run.manifest) { await loadImage(); showMasks(); }
  }
  const stateKey = run.id + ':' + run.state + ':' + run.action;
  if (stateKey !== lastState && run.state !== 'running' && run.manifest) { $('maskMode').value = run.hasMasks ? 'full' : 'preview'; showMasks(); }
  lastState = stateKey; updateButtons();
}
async function loadImage() {
  atgsControls.sync();
  if (!current?.manifest) return;
  const version = ++imageVersion, camera = currentCamera(); picture = null; draw();
  const image = new Image(); image.src = imageUrl(camera, firstFrame(camera));
  try { await image.decode(); } catch { notice('The camera image could not be loaded.', true); return; }
  if (version !== imageVersion) return;
  picture = image;
  const odd = prompts.turns % 2; canvas.width = odd ? image.height : image.width; canvas.height = odd ? image.width : image.height;
  draw();
}
function draw() {
  ctx.clearRect(0, 0, canvas.width, canvas.height); if (!picture) return;
  ctx.save(); ctx.translate(canvas.width / 2, canvas.height / 2); ctx.rotate(prompts.turns * Math.PI / 2); ctx.drawImage(picture, -picture.width / 2, -picture.height / 2); ctx.restore();
  const p = prompts.cameras[currentCamera()]; if (!p) return;
  if (p.box) { const [x, y, x2, y2] = p.box; ctx.strokeStyle = '#39efb4'; ctx.lineWidth = 2; ctx.fillStyle = '#39efb422'; ctx.fillRect(x, y, x2 - x, y2 - y); ctx.strokeRect(x, y, x2 - x, y2 - y); }
  for (const [kind, color] of [['positive', '#48ffba'], ['negative', '#ff7866']]) for (const [x, y] of p[kind] || []) { ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill(); ctx.strokeStyle = '#111'; ctx.lineWidth = 1; ctx.stroke(); }
}
function coordinates(e) { const r = canvas.getBoundingClientRect(); return [Math.max(0, Math.min(canvas.width, (e.clientX - r.left) * canvas.width / r.width)), Math.max(0, Math.min(canvas.height, (e.clientY - r.top) * canvas.height / r.height))]; }
canvas.onpointerdown = e => {
  if (!picture || current.locked || pending || library.busy || current.state === 'running' || e.button !== 0) return;
  const c = currentCamera(), p = prompts.cameras[c] ||= { frame: firstFrame(c) }, xy = coordinates(e);
  if (tool === 'box') { drag = { start: xy, id: e.pointerId, camera: c }; canvas.setPointerCapture(e.pointerId); }
  else { (p[tool] ||= []).push(xy); dirty = true; draw(); updateButtons(); }
};
canvas.onpointermove = e => {
  if (!drag || drag.id !== e.pointerId) return;
  const [x, y] = drag.start, [xx, yy] = coordinates(e);
  prompts.cameras[drag.camera].box = [Math.min(x, xx), Math.min(y, yy), Math.max(x, xx), Math.max(y, yy)]; dirty = true; draw(); updateButtons();
};
canvas.onpointerup = canvas.onpointercancel = () => { drag = null; };
function showMasks() {
  if (!current?.manifest) return;
  $('gallery').replaceChildren();
  const preview = $('maskMode').value === 'preview', frame = Math.min(current.frames - 1, Math.max(0, Number($('maskFrame').value) || 0));
  $('maskFrame').disabled = preview;
  if (preview ? !current.hasPreview : !current.hasMasks) { const p = document.createElement('p'); p.textContent = preview ? 'Run Preview SAM to inspect the first-frame masks.' : 'Generate all masks to inspect the sequence.'; $('gallery').append(p); return; }
  for (const camera of current.manifest.cameras) {
    const f = preview ? firstFrame(camera) : frame;
    if (!current.manifest.frames[f]?.views.some(v => v.camera === camera)) continue;
    const figure = document.createElement('figure'), title = document.createElement('figcaption'), link = document.createElement('a'), image = new Image();
    title.textContent = `${camera} · frame ${f} · original / SAM / cutout`; link.href = imageUrl(camera, f, true, preview); link.target = '_blank'; link.rel = 'noopener';
    image.alt = `SAM mask comparison for ${camera}, frame ${f}`; image.loading = 'lazy'; image.src = link.href;
    image.onerror = () => { title.textContent = `${camera} · ${preview ? 'Run Preview SAM to inspect this mask.' : 'Full mask is not available yet.'}`; image.hidden = true; };
    link.append(image); figure.append(title, link); $('gallery').append(figure);
  }
}
$('prepareForm').onsubmit = e => { e.preventDefault(); perform(async () => { const run = await api('/prepare', { session: $('session').value.trim(), calibration: $('calibration').value.trim(), dataset: $('dataset').value.trim(), downscale: Number($('downscale').value), turns: Number($('turns').value) }); notice('Preparing calibrated images and the initial point cloud. Progress is saved with the run.'); await refresh(run.id); }); };
$('runs').onchange = () => perform(() => loadRun($('runs').value));
$('refresh').onclick = () => perform(() => refresh());
$('camera').onchange = () => { drag = null; loadImage(); };
$('nextCamera').onclick = () => { $('camera').selectedIndex = ($('camera').selectedIndex + 1) % $('camera').options.length; loadImage(); };
document.querySelectorAll('[data-tool]').forEach(button => button.onclick = () => { tool = button.dataset.tool; document.querySelectorAll('[data-tool]').forEach(b => b.classList.toggle('selected', b === button)); });
$('clearPrompt').onclick = () => { delete prompts.cameras[currentCamera()]; dirty = true; draw(); updateButtons(); };
$('savePrompts').onclick = () => perform(async () => { const result = await api('/prompts', { run: current.id, prompts }); prompts = result.prompts; dirty = false; notice('Selections saved. Preview SAM, then generate the full sequence.'); await loadRun(current.id); });
for (const [id, action] of [['previewMasks', 'preview'], ['generateMasks', 'masks'], ['train', 'train']]) $(id).onclick = () => perform(async () => { await api('/action', { run: current.id, action }); notice(action === 'train' ? 'AT-GS training started. You can leave this view; the dashboard server keeps the job running.' : 'SAM is running. Progress and masks are saved with this run.'); await refresh(current.id); });
$('stop').onclick = () => perform(async () => { await api('/stop', {}); notice('Generation stopped. Saved checkpoints remain available for resuming training.'); await refresh(current.id); });
$('showMasks').onclick = showMasks; $('maskMode').onchange = () => { $('maskFrame').disabled = $('maskMode').value === 'preview'; showMasks(); };
refresh(new URLSearchParams(location.search).get('run') || localStorage.getItem('atgs-generate-run')).catch(e => notice(e.message, true));
setInterval(async () => { if (pending || document.hidden) return; try { if (current) await loadRun(current.id); const state = await api(''); library = state; updateButtons(); } catch (e) { notice(e.message, true); } }, 3000);
window.addEventListener('beforeunload', e => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });
