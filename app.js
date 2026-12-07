'use strict';

const MAX_SIDE = 3024;          // lado maior usado no processamento (memória do iPhone)
const SETTLE_MS = 650;          // tempo para a câmara aplicar a nova exposição

const $ = (id) => document.getElementById(id);
const screens = ['start', 'camera', 'result'];
function show(name) {
  screens.forEach((s) => $(s).classList.toggle('on', s === name));
  document.body.classList.toggle('cam', name === 'camera');
}

let stream = null, track = null, expMode = 'none', busy = false, resultBlob = null;
let baseEV = 0, baseTime = null, focusWarned = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtEV = (v) => `${v > 0 ? '+' : ''}${v.toFixed(1).replace('.', ',')} EV`;

// ---------- câmara ----------
async function listLenses() {
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  const sel = $('lens'), prev = sel.value;
  sel.innerHTML = '';
  devs.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = lensName(d.label, i);
    sel.appendChild(o);
  });
  if (prev) sel.value = prev;
  return devs;
}

function lensName(label, i) {
  const l = (label || '').toLowerCase();
  if (/ultra/.test(l)) return '0,5× ultra';
  if (/tele/.test(l)) return 'Tele';
  if (/frontal|front/.test(l)) return 'Frontal';
  if (/dupla|tripla|dual|triple/.test(l)) return 'Automática';
  if (/traseira|back|rear/.test(l)) return '1×';
  return label || `Câmara ${i + 1}`;
}

async function startCamera(deviceId) {
  stopCamera();
  // pedido em horizontal: o iPhone entrega as imagens já com a orientação do ecrã
  const video = { width: { ideal: 4032 }, height: { ideal: 3024 } };
  if (deviceId) video.deviceId = { exact: deviceId };
  else video.facingMode = { ideal: 'environment' };
  stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
  track = stream.getVideoTracks()[0];
  $('video').srcObject = stream;
  await $('video').play().catch(() => {});
  const devs = await listLenses();
  // na primeira abertura, preferir a ultra grande angular (ideal para interiores)
  if (!deviceId) {
    const ultra = devs.find((d) => /ultra/i.test(d.label));
    if (ultra && ultra.deviceId !== track.getSettings().deviceId) return startCamera(ultra.deviceId);
  }
  const s = track.getSettings();
  if (s.deviceId) $('lens').value = s.deviceId;
  detectExposure();
  layoutOverlay();
}

function stopCamera() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = track = null;
}

function caps() { try { return track.getCapabilities ? track.getCapabilities() : {}; } catch { return {}; } }

async function tryConstraints(c) {
  try { await track.applyConstraints({ advanced: [c] }); return true; } catch { return false; }
}

function detectExposure() {
  const c = caps();
  baseTime = null;
  if (c.exposureCompensation && c.exposureCompensation.max > c.exposureCompensation.min) {
    expMode = 'ec';
    const r = c.exposureCompensation;
    $('ev').min = Math.max(r.min, -3); $('ev').max = Math.min(r.max, 3);
  } else if (c.exposureTime && (c.exposureMode || []).includes('manual')) {
    expMode = 'time';
    baseTime = track.getSettings().exposureTime || 100;
    $('ev').min = -3; $('ev').max = 3;
  } else {
    expMode = 'none';
  }
  baseEV = 0; $('ev').value = 0; $('evVal').textContent = fmtEV(0);
  $('evBox').style.display = expMode === 'none' ? 'none' : '';
  $('shoot').disabled = expMode === 'none';
  if (expMode === 'none') {
    status('Este Safari não deixa controlar a exposição da câmara — o HDR automático não é possível aqui.', 0);
  }
}

// aplica uma exposição absoluta (em EV, relativa à exposição automática)
async function setEV(ev) {
  const c = caps();
  if (expMode === 'ec') {
    const r = c.exposureCompensation;
    return tryConstraints({ exposureCompensation: Math.min(r.max, Math.max(r.min, ev)) });
  }
  if (expMode === 'time') {
    if (ev === 0) return tryConstraints({ exposureMode: 'continuous' });
    const r = c.exposureTime;
    return tryConstraints({ exposureMode: 'manual', exposureTime: Math.min(r.max, Math.max(r.min, baseTime * 2 ** ev)) });
  }
  return false;
}

let evPending = false;
$('ev').addEventListener('input', () => {
  baseEV = Math.round(parseFloat($('ev').value) * 10) / 10;
  $('evVal').textContent = fmtEV(baseEV);
  if (evPending) return;
  evPending = true;
  requestAnimationFrame(async () => { await setEV(baseEV); evPending = false; });
});
$('evReset').onclick = () => { $('ev').value = 0; $('ev').dispatchEvent(new Event('input')); };

let statusTimer = null;
function status(msg, ms) {
  const el = $('status');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(statusTimer);
  if (ms) statusTimer = setTimeout(() => el.classList.remove('on'), ms);
}

// ---------- área da imagem (grelha / toque) ----------
function videoRect() {
  const v = $('video'), view = $('view');
  const bw = view.clientWidth, bh = view.clientHeight;
  const vw = v.videoWidth || 4, vh = v.videoHeight || 3;
  const s = Math.min(bw / vw, bh / vh), w = vw * s, h = vh * s;
  return { left: (bw - w) / 2, top: (bh - h) / 2, w, h };
}

function layoutOverlay() {
  const r = videoRect(), g = $('grid');
  Object.assign(g.style, { left: r.left + 'px', top: r.top + 'px', width: r.w + 'px', height: r.h + 'px' });
}
$('video').addEventListener('loadedmetadata', layoutOverlay);
$('video').addEventListener('resize', layoutOverlay);
window.addEventListener('resize', () => setTimeout(layoutOverlay, 100));

// ---------- tocar para focar ----------
let focusTimer = null;
$('view').addEventListener('click', async (e) => {
  if (!track || busy) return;
  const box = $('view').getBoundingClientRect(), r = videoRect();
  const px = e.clientX - box.left, py = e.clientY - box.top;
  const nx = (px - r.left) / r.w, ny = (py - r.top) / r.h;
  if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return;

  const f = $('focus');
  f.style.left = px + 'px'; f.style.top = py + 'px';
  f.classList.remove('on'); void f.offsetWidth; f.classList.add('on');
  clearTimeout(focusTimer);
  focusTimer = setTimeout(() => f.classList.remove('on'), 1800);

  const c = caps(), fm = c.focusMode || [];
  await tryConstraints({ pointsOfInterest: [{ x: nx, y: ny }] });
  if (fm.includes('single-shot')) await tryConstraints({ focusMode: 'single-shot' });
  else if (fm.includes('continuous')) await tryConstraints({ focusMode: 'continuous' });
  if (baseEV !== 0) await setEV(baseEV);

  const applied = track.getSettings().pointsOfInterest;
  if ((!applied || !applied.length) && !focusWarned) {
    focusWarned = true;
    status('Este Safari não aceita escolher o ponto de foco — a câmara foca automaticamente.', 3500);
  }
});

// ---------- disparo ----------
function grabFrame() {
  const v = $('video');
  const c = document.createElement('canvas');
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  return c;
}

async function captureBracket() {
  if (busy || !track) return;
  busy = true; $('shoot').disabled = true;
  $('thumbs').innerHTML = '';
  const step = parseFloat($('step').value);
  const evs = [-2, -1, 0, 1, 2].map((k) => Math.round((baseEV + k * step) * 10) / 10);
  const c = caps(), frames = [];

  // bloquear foco e balanço de brancos durante a sequência (se suportado)
  if ((c.focusMode || []).includes('manual')) await tryConstraints({ focusMode: 'manual' });
  if ((c.whiteBalanceMode || []).includes('manual')) await tryConstraints({ whiteBalanceMode: 'manual' });

  try {
    for (let i = 0; i < evs.length; i++) {
      status(`Foto ${i + 1}/5  (${fmtEV(evs[i])}) — não mexer`, 0);
      await setEV(evs[i]);
      await sleep(i === 0 ? SETTLE_MS * 1.5 : SETTLE_MS);
      const frame = grabFrame();
      frames.push(frame);
      const th = new Image();
      th.src = frame.toDataURL('image/jpeg', 0.5);
      $('thumbs').appendChild(th);
    }
  } finally {
    await setEV(baseEV);
    if ((c.whiteBalanceMode || []).includes('continuous')) await tryConstraints({ whiteBalanceMode: 'continuous' });
    $('status').classList.remove('on');
    busy = false; $('shoot').disabled = false;
  }
  await merge(frames);
}

// ---------- importação (só no ecrã inicial) ----------
async function importFiles(files) {
  const list = Array.from(files).slice(0, 9);
  if (list.length < 2) { alert('Escolhe pelo menos 3 fotos da mesma cena com exposições diferentes.'); return; }
  const bitmaps = await Promise.all(list.map((f) => createImageBitmap(f)));
  const scored = bitmaps.map((b) => ({ b, l: meanLum(b) })).sort((a, z) => a.l - z.l);
  await merge(scored.map((s) => s.b));
}

function meanLum(src) {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 48;
  const ctx = c.getContext('2d');
  ctx.drawImage(src, 0, 0, 64, 48);
  const d = ctx.getImageData(0, 0, 64, 48).data;
  let s = 0;
  for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2];
  return s;
}

// ---------- fusão ----------
function toRGBA(src, w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h).data;
}

function progress(text, p) {
  $('busyText').textContent = text;
  $('progBar').style.width = `${Math.round(p * 100)}%`;
}

async function merge(sources) {
  $('busy').classList.add('on');
  progress('A preparar…', 0);
  const sw = sources[0].width, sh = sources[0].height;
  const scale = Math.min(1, MAX_SIDE / Math.max(sw, sh));
  const w = Math.round(sw * scale), h = Math.round(sh * scale);
  const images = sources.map((s) => toRGBA(s, w, h));

  $('sources').innerHTML = '';
  sources.forEach((s) => {
    const c = document.createElement('canvas');
    c.width = 160; c.height = Math.round(160 * h / w);
    c.getContext('2d').drawImage(s, 0, 0, c.width, c.height);
    const im = new Image(); im.src = c.toDataURL('image/jpeg', 0.7);
    $('sources').appendChild(im);
  });

  try {
    const out = await new Promise((resolve, reject) => {
      const worker = new Worker('hdr-worker.js');
      worker.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'progress') progress(m.stage === 'Alinhar' ? 'A alinhar fotos…' : 'A fundir exposições…', m.p);
        else { worker.terminate(); m.type === 'done' ? resolve(m) : reject(new Error(m.message)); }
      };
      worker.onerror = (e) => { worker.terminate(); reject(new Error(e.message || 'Erro no processamento')); };
      worker.postMessage({ images, width: w, height: h, align: true }, images.map((i) => i.buffer));
    });
    const c = document.createElement('canvas');
    c.width = out.width; c.height = out.height;
    c.getContext('2d').putImageData(new ImageData(out.data, out.width, out.height), 0, 0);
    resultBlob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
    $('resultImg').src = URL.createObjectURL(resultBlob);
    stopCamera();
    show('result');
  } catch (err) {
    alert('Não foi possível juntar as fotos: ' + err.message);
  } finally {
    $('busy').classList.remove('on');
  }
}

async function save() {
  if (!resultBlob) return;
  const name = `HDR_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.jpg`;
  const file = new File([resultBlob], name, { type: 'image/jpeg' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(resultBlob); a.download = name; a.click();
}

// ---------- nível (horizonte), pela gravidade — funciona em qualquer orientação ----------
window.addEventListener('devicemotion', (e) => {
  const g = e.accelerationIncludingGravity;
  if (!g || g.x == null) return;
  if (Math.hypot(g.x, g.y) < 4) return;          // telemóvel deitado: nível não se aplica
  const deg = Math.atan2(g.x, g.y) * 180 / Math.PI;
  const err = ((deg % 90) + 135) % 90 - 45;       // desvio para o múltiplo de 90° mais próximo
  const el = $('level');
  el.style.transform = `rotate(${err}deg)`;
  el.classList.toggle('ok', Math.abs(err) < 1);
});

// ---------- eventos ----------
$('openCam').onclick = async () => {
  try {
    for (const Ev of [window.DeviceMotionEvent, window.DeviceOrientationEvent]) {
      if (Ev && Ev.requestPermission) Ev.requestPermission().catch(() => {});
    }
    show('camera');
    await startCamera();
  } catch (err) {
    show('start');
    $('startMsg').textContent = 'Não consegui abrir a câmara: ' + err.message;
  }
};
$('lens').onchange = () => startCamera($('lens').value).catch((e) => status(e.message, 4000));
$('shoot').onclick = captureBracket;
$('back').onclick = () => { stopCamera(); show('start'); };
$('importBtn').onclick = () => $('file').click();
$('file').onchange = (e) => { importFiles(e.target.files); e.target.value = ''; };
$('again').onclick = () => $('openCam').onclick();
$('save').onclick = save;
