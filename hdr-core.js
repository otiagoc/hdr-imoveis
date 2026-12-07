// HDR core: alinhamento (Median Threshold Bitmap) + fusão de exposições (Mertens).
// Trabalha com arrays RGBA (Uint8ClampedArray) de dimensão W×H.
var HDR = (function () {
  'use strict';

  // ---------- utilidades ----------
  function toGray(rgba, P) {
    const g = new Uint8Array(P);
    for (let i = 0, j = 0; i < P; i++, j += 4) {
      g[i] = (54 * rgba[j] + 183 * rgba[j + 1] + 19 * rgba[j + 2]) >> 8;
    }
    return g;
  }

  function halve(g, w, h) {
    const nw = w >> 1, nh = h >> 1, out = new Uint8Array(nw * nh);
    for (let y = 0; y < nh; y++) {
      const r0 = 2 * y * w, r1 = r0 + w;
      for (let x = 0; x < nw; x++) {
        const x2 = 2 * x;
        out[y * nw + x] = (g[r0 + x2] + g[r0 + x2 + 1] + g[r1 + x2] + g[r1 + x2 + 1]) >> 2;
      }
    }
    return { g: out, w: nw, h: nh };
  }

  function median(g) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < g.length; i++) hist[g[i]]++;
    const half = g.length / 2;
    let acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= half) return v; }
    return 128;
  }

  // Bitmaps: tb = acima da mediana, eb = fora da zona de ruído (±4 da mediana)
  function bitmaps(level) {
    const m = median(level.g), n = level.g.length;
    const tb = new Uint8Array(n), eb = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const v = level.g[i];
      tb[i] = v > m ? 1 : 0;
      eb[i] = (v < m - 4 || v > m + 4) ? 1 : 0;
    }
    return { tb, eb, w: level.w, h: level.h };
  }

  function pyramidBitmaps(gray, w, h, levels) {
    const out = [];
    let cur = { g: gray, w, h };
    for (let l = 0; l < levels; l++) {
      out.push(bitmaps(cur));
      if (l < levels - 1) cur = halve(cur.g, cur.w, cur.h);
    }
    return out;
  }

  function xorError(a, b, dx, dy) {
    const w = a.w, h = a.h;
    let err = 0;
    const x0 = Math.max(0, -dx), x1 = Math.min(w, w - dx);
    const y0 = Math.max(0, -dy), y1 = Math.min(h, h - dy);
    for (let y = y0; y < y1; y++) {
      let ia = y * w + x0, ib = (y + dy) * w + x0 + dx;
      for (let x = x0; x < x1; x++, ia++, ib++) {
        err += (a.tb[ia] ^ b.tb[ib]) & a.eb[ia] & b.eb[ib];
      }
    }
    return err;
  }

  // Devolve (dx,dy): o pixel (x+dx, y+dy) da imagem corresponde a (x,y) da referência
  function findShift(refPyr, imgPyr) {
    let dx = 0, dy = 0;
    for (let l = refPyr.length - 1; l >= 0; l--) {
      dx *= 2; dy *= 2;
      let best = Infinity, bx = dx, by = dy;
      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          const e = xorError(refPyr[l], imgPyr[l], dx + ox, dy + oy);
          if (e < best) { best = e; bx = dx + ox; by = dy + oy; }
        }
      }
      dx = bx; dy = by;
    }
    return { dx, dy };
  }

  function translate(rgba, w, h, dx, dy) {
    if (dx === 0 && dy === 0) return rgba;
    const out = new Uint8ClampedArray(rgba.length);
    for (let y = 0; y < h; y++) {
      const sy = Math.min(h - 1, Math.max(0, y + dy));
      for (let x = 0; x < w; x++) {
        const sx = Math.min(w - 1, Math.max(0, x + dx));
        const s = (sy * w + sx) * 4, d = (y * w + x) * 4;
        out[d] = rgba[s]; out[d + 1] = rgba[s + 1]; out[d + 2] = rgba[s + 2]; out[d + 3] = 255;
      }
    }
    return out;
  }

  function align(images, w, h, onProgress) {
    const P = w * h;
    const levels = Math.max(1, Math.min(7, Math.floor(Math.log2(Math.min(w, h) / 32))));
    const refIdx = Math.floor(images.length / 2);
    const refPyr = pyramidBitmaps(toGray(images[refIdx], P), w, h, levels);
    const shifts = [];
    const out = images.map((img, i) => {
      if (i === refIdx) { shifts.push({ dx: 0, dy: 0 }); return img; }
      const s = findShift(refPyr, pyramidBitmaps(toGray(img, P), w, h, levels));
      shifts.push(s);
      if (onProgress) onProgress('Alinhar', (i + 1) / images.length);
      return translate(img, w, h, s.dx, s.dy);
    });
    return { images: out, shifts };
  }

  // ---------- pirâmides (kernel binomial 1 4 6 4 1) ----------
  function down(src, w, h) {
    const nw = (w + 1) >> 1, nh = (h + 1) >> 1;
    const tmp = new Float32Array(nw * h), dst = new Float32Array(nw * nh);
    const cx = (x) => (x < 0 ? -x : x >= w ? 2 * w - 2 - x : x);
    const cy = (y) => (y < 0 ? -y : y >= h ? 2 * h - 2 - y : y);
    for (let y = 0; y < h; y++) {
      const r = y * w;
      for (let x = 0; x < nw; x++) {
        const c = 2 * x;
        tmp[y * nw + x] = (src[r + cx(c - 2)] + 4 * src[r + cx(c - 1)] + 6 * src[r + c] +
          4 * src[r + cx(c + 1)] + src[r + cx(c + 2)]) / 16;
      }
    }
    for (let y = 0; y < nh; y++) {
      const c = 2 * y;
      const a = cy(c - 2) * nw, b = cy(c - 1) * nw, m = c * nw, d = cy(c + 1) * nw, e = cy(c + 2) * nw;
      for (let x = 0; x < nw; x++) {
        dst[y * nw + x] = (tmp[a + x] + 4 * tmp[b + x] + 6 * tmp[m + x] + 4 * tmp[d + x] + tmp[e + x]) / 16;
      }
    }
    return dst;
  }

  function up(src, sw, sh, tw, th) {
    const tmp = new Float32Array(tw * sh), dst = new Float32Array(tw * th);
    const clx = (i) => (i < 0 ? 0 : i >= sw ? sw - 1 : i);
    const cly = (i) => (i < 0 ? 0 : i >= sh ? sh - 1 : i);
    for (let y = 0; y < sh; y++) {
      const r = y * sw;
      for (let x = 0; x < tw; x++) {
        const j = x >> 1;
        tmp[y * tw + x] = (x & 1)
          ? (src[r + clx(j)] + src[r + clx(j + 1)]) / 2
          : (src[r + clx(j - 1)] + 6 * src[r + clx(j)] + src[r + clx(j + 1)]) / 8;
      }
    }
    for (let y = 0; y < th; y++) {
      const j = y >> 1;
      if (y & 1) {
        const a = cly(j) * tw, b = cly(j + 1) * tw;
        for (let x = 0; x < tw; x++) dst[y * tw + x] = (tmp[a + x] + tmp[b + x]) / 2;
      } else {
        const a = cly(j - 1) * tw, b = cly(j) * tw, c = cly(j + 1) * tw;
        for (let x = 0; x < tw; x++) dst[y * tw + x] = (tmp[a + x] + 6 * tmp[b + x] + tmp[c + x]) / 8;
      }
    }
    return dst;
  }

  function sizes(w, h, levels) {
    const s = [{ w, h }];
    for (let l = 1; l < levels; l++) {
      const p = s[l - 1];
      s.push({ w: (p.w + 1) >> 1, h: (p.h + 1) >> 1 });
    }
    return s;
  }

  function gaussPyr(img, sz) {
    const pyr = [img];
    for (let l = 1; l < sz.length; l++) pyr.push(down(pyr[l - 1], sz[l - 1].w, sz[l - 1].h));
    return pyr;
  }

  function lapPyr(img, sz) {
    const g = gaussPyr(img, sz);
    for (let l = 0; l < sz.length - 1; l++) {
      const u = up(g[l + 1], sz[l + 1].w, sz[l + 1].h, sz[l].w, sz[l].h);
      const cur = g[l];
      for (let i = 0; i < cur.length; i++) cur[i] -= u[i];
    }
    return g;
  }

  // ---------- pesos de Mertens ----------
  function weightMap(rgba, w, h) {
    const P = w * h, lum = new Float32Array(P), wt = new Float32Array(P);
    const sig2 = 2 * 0.2 * 0.2;
    for (let i = 0, j = 0; i < P; i++, j += 4) {
      const r = rgba[j] / 255, g = rgba[j + 1] / 255, b = rgba[j + 2] / 255;
      lum[i] = (r + g + b) / 3;
      const mu = lum[i];
      const sat = Math.sqrt(((r - mu) ** 2 + (g - mu) ** 2 + (b - mu) ** 2) / 3);
      const ex = Math.exp(-((r - 0.5) ** 2) / sig2 - ((g - 0.5) ** 2) / sig2 - ((b - 0.5) ** 2) / sig2);
      wt[i] = (sat + 0.05) * ex; // +0.05 para não penalizar paredes brancas/neutras
    }
    for (let y = 0; y < h; y++) {
      const yu = y > 0 ? y - 1 : 1, yd = y < h - 1 ? y + 1 : h - 2;
      for (let x = 0; x < w; x++) {
        const xl = x > 0 ? x - 1 : 1, xr = x < w - 1 ? x + 1 : w - 2, i = y * w + x;
        const c = Math.abs(4 * lum[i] - lum[yu * w + x] - lum[yd * w + x] - lum[y * w + xl] - lum[y * w + xr]);
        wt[i] = wt[i] * (c + 0.02) + 1e-12;
      }
    }
    return wt;
  }

  function fuse(images, w, h, onProgress) {
    const N = images.length, P = w * h;
    const levels = Math.max(1, Math.min(9, Math.floor(Math.log2(Math.min(w, h))) - 2));
    const sz = sizes(w, h, levels);

    const weights = [], sum = new Float32Array(P);
    for (let n = 0; n < N; n++) {
      const wt = weightMap(images[n], w, h);
      for (let i = 0; i < P; i++) sum[i] += wt[i];
      weights.push(wt);
    }
    for (let n = 0; n < N; n++) {
      const wt = weights[n];
      for (let i = 0; i < P; i++) wt[i] /= sum[i];
    }

    const acc = [0, 1, 2].map(() => sz.map((s) => new Float32Array(s.w * s.h)));
    for (let n = 0; n < N; n++) {
      const wp = gaussPyr(weights[n], sz);
      weights[n] = null;
      const rgba = images[n];
      for (let c = 0; c < 3; c++) {
        const ch = new Float32Array(P);
        for (let i = 0, j = c; i < P; i++, j += 4) ch[i] = rgba[j] / 255;
        const lp = lapPyr(ch, sz);
        for (let l = 0; l < levels; l++) {
          const a = acc[c][l], L = lp[l], W = wp[l];
          for (let i = 0; i < a.length; i++) a[i] += L[i] * W[i];
        }
      }
      if (onProgress) onProgress('Fundir', (n + 1) / N);
    }

    const chans = acc.map((pyr) => {
      let cur = pyr[levels - 1];
      for (let l = levels - 2; l >= 0; l--) {
        const u = up(cur, sz[l + 1].w, sz[l + 1].h, sz[l].w, sz[l].h);
        const L = pyr[l];
        for (let i = 0; i < u.length; i++) u[i] += L[i];
        cur = u;
      }
      return cur;
    });
    return finish(chans, P);
  }

  // Estica os níveis (0.1% / 99.9%) e devolve RGBA 8 bits
  function finish(chans, P) {
    const BINS = 4096, hist = new Uint32Array(BINS);
    const [R, G, B] = chans;
    for (let i = 0; i < P; i++) {
      const v = (R[i] + G[i] + B[i]) / 3;
      hist[Math.min(BINS - 1, Math.max(0, Math.round(v * (BINS - 1))))]++;
    }
    const pct = (p) => {
      let acc = 0;
      for (let b = 0; b < BINS; b++) { acc += hist[b]; if (acc >= p * P) return b / (BINS - 1); }
      return 1;
    };
    const lo = Math.min(pct(0.001), 0.04), hi = Math.max(pct(0.999), 0.85);
    const k = 1 / Math.max(1e-3, hi - lo);
    const out = new Uint8ClampedArray(P * 4);
    for (let i = 0, j = 0; i < P; i++, j += 4) {
      out[j] = (R[i] - lo) * k * 255;
      out[j + 1] = (G[i] - lo) * k * 255;
      out[j + 2] = (B[i] - lo) * k * 255;
      out[j + 3] = 255;
    }
    return out;
  }

  function process(images, w, h, opts, onProgress) {
    let imgs = images, shifts = null;
    if (opts.align) {
      const a = align(images, w, h, onProgress);
      imgs = a.images; shifts = a.shifts;
    }
    return { data: fuse(imgs, w, h, onProgress), shifts };
  }

  return { process, align, fuse };
})();

if (typeof module !== 'undefined') module.exports = HDR;
