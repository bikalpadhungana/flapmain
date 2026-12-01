// Cardholder photos for colour card readers (hardwarecode/flap_cardreader_tft).
//
// Flap's lookup returns `holder.photo` as a link to a full-size image, which an ESP8266 can't
// decode. FlapMain downloads it (SSRF-checked, size- and time-limited), centre-crops it to a
// square, shrinks it to PHOTO_SIZE x PHOTO_SIZE and converts it to RGB565 little-endian.
// The result is cached in memory for a while and only handed to the reader(s) whose tap
// produced it (GET /v1/readers/photo).
//
// JPEG (baseline / progressive) and PNG are supported; other formats (e.g. WebP) are skipped.

const crypto = require('crypto');
// Optional: if the server was deployed without `npm install`, photos are switched off instead of
// the whole backend failing to start.
let jpeg = null, PNG = null;
try { jpeg = require('jpeg-js'); ({ PNG } = require('pngjs')); } catch (err) {
  console.warn('[READER PHOTO] jpeg-js / pngjs not installed: cardholder photos are off. Run npm install in backend.');
}
const { checkOutboundUrl } = require('./outboundUrl');

const PHOTO_SIZE = 64;
const MAX_BYTES = 4 * 1024 * 1024;   // refuse bigger downloads
const FETCH_MS = 4000;
const CACHE_MS = 30 * 60 * 1000;
const CACHE_MAX = 300;

// id -> { rgb, w, h, devices:Set, at }   and   url -> { id | null (failed), at }
const photos = new Map();
const byUrl = new Map();

const prune = () => {
  const now = Date.now();
  for (const [k, v] of photos) if (now - v.at > CACHE_MS) photos.delete(k);
  for (const [k, v] of byUrl) if (now - v.at > CACHE_MS) byUrl.delete(k);
  while (photos.size > CACHE_MAX) photos.delete(photos.keys().next().value);
  while (byUrl.size > CACHE_MAX * 2) byUrl.delete(byUrl.keys().next().value);
};

const download = async (startUrl) => {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_MS);
  try {
    // Follow redirects by hand (max 3) so every hop is checked before it is requested
    let url = startUrl, res;
    for (let hop = 0; ; hop++) {
      const reason = await checkOutboundUrl(url);
      if (reason) throw new Error(`blocked: ${reason}`);
      res = await fetch(url, { signal: ctrl.signal, redirect: 'manual', headers: { 'User-Agent': 'FlapMain-Reader-Photo/1.0' } });
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        if (hop >= 3) throw new Error('too many redirects');
        url = new URL(loc, url).toString();
        continue;
      }
      break;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_BYTES) throw new Error('image too large');
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > MAX_BYTES) throw new Error('image too large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(t);
  }
};

/** Decode JPEG / PNG into { width, height, data: RGBA } */
const decode = (buf) => {
  if (!jpeg || !PNG) throw new Error('image packages not installed');
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    return jpeg.decode(buf, { useTArray: true, maxResolutionInMP: 40, maxMemoryUsageInMB: 256, formatAsRGBA: true });
  }
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    const png = PNG.sync.read(buf);
    return { width: png.width, height: png.height, data: png.data };
  }
  throw new Error('unsupported image format (JPEG and PNG only)');
};

/** Centre square crop, box-average down to size x size, RGB565 little-endian (transparent -> white). */
const toRgb565 = ({ width, height, data }, size = PHOTO_SIZE) => {
  const side = Math.min(width, height);
  const x0 = Math.floor((width - side) / 2), y0 = Math.floor((height - side) / 2);
  const out = Buffer.alloc(size * size * 2);
  for (let ty = 0; ty < size; ty++) {
    const sy0 = y0 + Math.floor((ty * side) / size), sy1 = Math.max(sy0 + 1, y0 + Math.floor(((ty + 1) * side) / size));
    for (let tx = 0; tx < size; tx++) {
      const sx0 = x0 + Math.floor((tx * side) / size), sx1 = Math.max(sx0 + 1, x0 + Math.floor(((tx + 1) * side) / size));
      let r = 0, g = 0, b = 0, n = 0;
      // sample at most 4x4 points per output pixel: fast even for big photos
      const stepY = Math.max(1, Math.floor((sy1 - sy0) / 4)), stepX = Math.max(1, Math.floor((sx1 - sx0) / 4));
      for (let y = sy0; y < sy1; y += stepY) {
        for (let x = sx0; x < sx1; x += stepX) {
          const i = (y * width + x) * 4, a = data[i + 3] / 255;
          r += data[i] * a + 255 * (1 - a); g += data[i + 1] * a + 255 * (1 - a); b += data[i + 2] * a + 255 * (1 - a);
          n++;
        }
      }
      r /= n; g /= n; b /= n;
      out.writeUInt16LE(((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3), (ty * size + tx) * 2);
    }
  }
  return out;
};

const inflight = new Map(); // url -> Promise<id|null>

const convert = (url) => {
  if (inflight.has(url)) return inflight.get(url);
  const p = (async () => {
    try {
      const img = decode(await download(url));
      const rgb = toRgb565(img);
      const id = crypto.createHash('sha1').update(url).digest('hex').slice(0, 12);
      photos.set(id, { rgb, w: PHOTO_SIZE, h: PHOTO_SIZE, devices: new Set(), at: Date.now() });
      byUrl.set(url, { id, at: Date.now() });
      return id;
    } catch (err) {
      console.warn(`[READER PHOTO] ${url.slice(0, 80)}: ${err.message}`);
      byUrl.set(url, { id: null, at: Date.now() }); // don't retry a broken photo on every tap
      return null;
    } finally {
      inflight.delete(url);
      prune();
    }
  })();
  inflight.set(url, p);
  return p;
};

/**
 * Photo id for a reader's tap, or null. Waits at most waitMs so a slow photo never delays the
 * tap result; a conversion that finishes later is cached for the next tap.
 */
const photoForTap = async (url, deviceId, waitMs = 1500) => {
  if (!url || typeof url !== 'string' || !deviceId || !jpeg || !PNG) return null;
  const cached = byUrl.get(url);
  let id = cached && Date.now() - cached.at < CACHE_MS ? cached.id : undefined;
  if (id === undefined) {
    id = await Promise.race([convert(url), new Promise((r) => setTimeout(() => r(null), waitMs))]);
  }
  const entry = id && photos.get(id);
  if (!entry) return null;
  entry.devices.add(deviceId);
  entry.at = Date.now();
  return id;
};

/** Converted photo for a reader that was given its id, or null. */
const getPhoto = (id, deviceId) => {
  const entry = photos.get(String(id || ''));
  if (!entry || !entry.devices.has(deviceId)) return null;
  return entry;
};

module.exports = { photoForTap, getPhoto, toRgb565, decode, PHOTO_SIZE };
