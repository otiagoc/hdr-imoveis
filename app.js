'use strict';

const MAX_SIDE = 3024;          // lado maior usado no processamento (memória do iPhone)
const SETTLE_MS = 650;          // tempo para a câmara aplicar a nova exposição

const $ = (id) => document.getElementById(id);
const screens = ['start', 'camera', 'result'];
function show(name) { screens.forEach((s) => $(s).classList.toggle('on', s === name)); }

let stream = null, track = null, expMode = 'none', busy = false, resultBlob = null;

// ---------- câmara ----------
async function listLenses() {
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  const sel = $('lens'), prev = sel.value;
  sel.innerHTML = '';
  devs.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || `Câmara ${i + 1}`;
    sel.appendChild(o);
  });
  if (prev) sel.value = prev;
}

async function startCamera(deviceId) {
  stopCamera();
  const video = { width: { ideal: 4032 }, height: { ideal: 3024 } };
  if (deviceId) video.deviceId = { exact: deviceId };
  else video.facingMode = { ideal: 'environment' };
  stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
  track = stream.getVideoTracks()[0];
  $('video').srcObject = stream;
  await $('video').play().catch(() => {});
  await listLenses();
  const s = track.getSettings();
  if (s.deviceId) $('lens').value = s.deviceId;
  detectExposure();
}

function stopCamera() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = track = null;
}

function caps() { try { return track.getCapabilities ? track.getCapabilities() : {}; } catch { return {}; } }

function detectExposure() {
  const c = caps();
  if (c.exposureCompensation && c.exposureCompensation.max > c.exposureCompensation.min) expMode = 'ec';
  else if (c.exposureTime && (c.exposureMode || []).includes('manual')) expMode = 'time';
  else expMode = 'none';
  if (expMode === 'none') {
    status('Este Safari não deixa controlar a exposição. Usa "Importar" com 5 fotos da câmara do iPhone.', 0);
    $('shoot').disabled = true;
  } else {
    const r = c.exposureCompensation || {};
    status(expMode === 'ec' ? `Exposição controlável (${r.min} a +${r.max} EV)` : 'Exposição manual disponível', 2500);
    $('shoot').disabled = false;
  }
}

let statusTimer = null;
function status(msg, ms) {
  const el = $('status');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(statusTimer);
  if (ms) statusTimer = setTimeout(() => el.classList.remove('on'), ms);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function tryConstraints(c) {
  try { await track.applyConstraints({ advanced: [c] }); return true; } catch { return false; }
}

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
  const evs = [-2, -1, 0, 1, 2].map((k) => k * step);
  const c = caps(), frames = [];
  const base = track.getSettings();

  // bloquear foco e balanço de brancos durante a sequência (se suportado)
  if ((c.focusMode || []).includes('manual')) await tryConstraints({ focusMode: 'manual' });
  if ((c.whiteBalanceMode || []).includes('manual')) await tryConstraints({ whiteBalanceMode: 'manual' });

  try {
    for (let i = 0; i < evs.length; i++) {
      const ev = evs[i];
      status(`Foto ${i + 1}/5  (${ev > 0 ? '+' : ''}${ev} EV) — não mexer`, 0);
      if (expMode === 'ec') {
        const r = c.exposureCompensation;
        await tryConstraints({ exposureCompensation: Math.min(r.max, Math.max(r.min, ev)) });
      } else {
        const t0 = base.exposureTime || 100, r = c.exposureTime;
        const t = Math.min(r.max, Math.max(r.min, t0 * Math.pow(2, ev)));
        await tryConstraints({ exposureMode: 'manual', exposureTime: t });
      }
      await sleep(i === 0 ? SETTLE_MS * 1.5 : SETTLE_MS);
      const frame = grabFrame();
      frames.push(frame);
      const th = new Image();
      th.src = frame.toDataURL('image/jpeg', 0.5);
      $('thumbs').appendChild(th);
    }
  } finally {
    if (expMode === 'ec') await tryConstraints({ exposureCompensation: 0 });
    else await tryConstraints({ exposureMode: 'continuous' });
    if ((c.focusMode || []).includes('continuous')) await tryConstraints({ focusMode: 'continuous' });
    if ((c.whiteBalanceMode || []).includes('continuous')) await tryConstraints({ whiteBalanceMode: 'continuous' });
    $('status').classList.remove('on');
    busy = false; $('shoot').disabled = false;
  }
  await merge(frames);
}

// ---------- importação ----------
async function importFiles(files) {
  const list = Array.from(files).slice(0, 9);
  if (list.length < 2) { alert('Escolhe pelo menos 3 fotos da mesma cena com exposições diferentes.'); return; }
  const bitmaps = await Promise.all(list.map((f) => createImageBitmap(f)));
  // ordenar da mais escura para a mais clara (ajuda o alinhamento a usar a do meio como referência)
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

// ---------- nível (horizonte) ----------
window.addEventListener('deviceorientation', (e) => {
  if (e.gamma == null) return;
  const landscape = Math.abs(window.orientation || 0) === 90;
  const tilt = landscape ? e.beta : e.gamma;
  const el = $('level');
  el.style.transform = `rotate(${-tilt}deg)`;
  el.classList.toggle('ok', Math.abs(tilt) < 1);
});

// ---------- eventos ----------
$('openCam').onclick = async () => {
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && DeviceOrientationEvent.requestPermission) {
      DeviceOrientationEvent.requestPermission().catch(() => {});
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
$('importBtn').onclick = $('importBtn2').onclick = () => $('file').click();
$('file').onchange = (e) => { importFiles(e.target.files); e.target.value = ''; };
$('again').onclick = () => $('openCam').onclick();
$('save').onclick = save;
