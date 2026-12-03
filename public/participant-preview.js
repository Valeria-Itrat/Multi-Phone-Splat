const video = document.querySelector('#participantVideo');
const streamState = document.querySelector('#streamState');
const wakeButton = document.querySelector('#wakePhoneBtn');
let videoUrl = '';
let lastCaptureState = null;
let audioContext = null;
let waking = false;
const IMAGE_SETTINGS_KEY = 'participant-preview-image-v1';
const imageControls = {
  brightness: document.querySelector('#previewBrightness'),
  contrast: document.querySelector('#previewContrast'),
  saturation: document.querySelector('#previewSaturation')
};

function applyImageSettings(save = true) {
  const settings = Object.fromEntries(Object.entries(imageControls).map(([name, input]) => [name, Number(input.value)]));
  video.style.filter = `brightness(${settings.brightness}%) contrast(${settings.contrast}%) saturate(${settings.saturation}%)`;
  document.querySelector('#brightnessValue').textContent = `${settings.brightness}%`;
  document.querySelector('#contrastValue').textContent = `${settings.contrast}%`;
  document.querySelector('#saturationValue').textContent = `${settings.saturation}%`;
  if (save) localStorage.setItem(IMAGE_SETTINGS_KEY, JSON.stringify(settings));
}

function loadImageSettings() {
  try {
    const settings = JSON.parse(localStorage.getItem(IMAGE_SETTINGS_KEY) || '{}');
    for (const [name, input] of Object.entries(imageControls)) {
      if (Number.isFinite(Number(settings[name]))) input.value = settings[name];
    }
  } catch {}
  applyImageSettings(false);
}

function resetImageSettings() {
  for (const input of Object.values(imageControls)) input.value = 100;
  applyImageSettings();
}

function enableAudio() {
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  if (!AudioContext) return;
  if (!audioContext) audioContext = new AudioContext();
  if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
}

function playCaptureStartSound() {
  enableAudio();
  if (!audioContext || audioContext.state !== 'running') return;
  const start = audioContext.currentTime;
  [660, 880].forEach((frequency, index) => {
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    const noteStart = start + index * 0.13;
    oscillator.type = 'sine';
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, noteStart);
    gain.gain.exponentialRampToValueAtTime(0.18, noteStart + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, noteStart + 0.12);
    oscillator.connect(gain).connect(audioContext.destination);
    oscillator.start(noteStart);
    oscillator.stop(noteStart + 0.13);
  });
}

function playCaptureEndSound() {
  enableAudio();
  if (!audioContext || audioContext.state !== 'running') return;
  const start = audioContext.currentTime;
  [880, 660, 440].forEach((frequency, index) => {
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    const noteStart = start + index * 0.1;
    oscillator.type = 'triangle';
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, noteStart);
    gain.gain.exponentialRampToValueAtTime(0.16, noteStart + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, noteStart + 0.09);
    oscillator.connect(gain).connect(audioContext.destination);
    oscillator.start(noteStart);
    oscillator.stop(noteStart + 0.1);
  });
}

async function refresh() {
  try {
    const response = await fetch('/api/participant-preview', { cache:'no-store' });
    if (!response.ok) throw new Error('Preview unavailable');
    const data = await response.json();
    const nextUrl = data.enabled ? data.webrtcUrl || '' : '';
    if (videoUrl !== nextUrl) {
      videoUrl = nextUrl;
      if (videoUrl) video.src = videoUrl;
      else video.removeAttribute('src');
    }
    wakeButton.disabled = waking || !data.enabled || !data.canWake;
    const captureState = data.capture?.state || 'ready';
    if (lastCaptureState && lastCaptureState !== 'capturing' && captureState === 'capturing') playCaptureStartSound();
    if (lastCaptureState === 'capturing' && captureState !== 'capturing') playCaptureEndSound();
    lastCaptureState = captureState;
    document.body.className = captureState;
    document.querySelector('#captureLabel').textContent = data.capture?.label || 'READY';
    document.querySelector('#captureDetail').textContent = data.capture?.detail || '';
    streamState.textContent = !data.enabled ? 'NO PREVIEW DEVICE SELECTED'
      : data.ready ? `LIVE PREVIEW - ${data.phoneId} / ${data.ip}` : `WAITING FOR VIDEO - ${data.phoneId} / ${data.ip || 'NO IP'}`;
  } catch {
    streamState.textContent = 'CONTROL CONNECTION LOST';
  }
}

async function wakePhone() {
  enableAudio();
  waking = true;
  wakeButton.disabled = true;
  wakeButton.textContent = 'WAKING...';
  streamState.textContent = 'WAKING PREVIEW PHONE';
  try {
    const response = await fetch('/api/participant-preview/wake', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:'{}' });
    if (!response.ok) throw new Error((await response.json()).error || 'Unable to wake phone');
    streamState.textContent = 'PHONE AWAKE - WAITING FOR VIDEO';
  } catch (error) { streamState.textContent = error.message.toUpperCase(); }
  finally { waking = false; wakeButton.textContent = 'WAKE PHONE'; refresh(); }
}

setInterval(refresh, 300);
wakeButton.addEventListener('click', wakePhone);
for (const input of Object.values(imageControls)) input.addEventListener('input', applyImageSettings);
document.querySelector('#resetImageBtn').addEventListener('click', resetImageSettings);
window.addEventListener('pointerdown', enableAudio, { once:true });
window.addEventListener('keydown', enableAudio, { once:true });
setInterval(() => { document.querySelector('#previewClock').textContent = new Date().toLocaleTimeString('en-US', { hour12:false }); }, 1000);
refresh();
loadImageSettings();
