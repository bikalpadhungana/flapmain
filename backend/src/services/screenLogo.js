// Business logo bitmaps for device screens (dynamic stands, colour card readers).
// Format: RGB565 little-endian (w*h*2 bytes) + optional 8-bit alpha (w*h bytes), 8-48 px a side.

const crypto = require('crypto');

const LOGO_MIN = 8, LOGO_MAX = 48;
const LOGO_OPTIONS = { min: LOGO_MIN, max: LOGO_MAX, format: 'rgb565le', alpha: 'optional, 8-bit, w*h bytes' };

const decodeB64 = (v) => (typeof v === 'string' && /^[A-Za-z0-9+/=\s]*$/.test(v) ? Buffer.from(v, 'base64') : null);

/** Validate { w, h, rgb565, alpha? } -> { logo: { id, w, h, rgb, alpha, updated_at } } | { error } */
const parseLogo = (body) => {
  const w = Number(body?.w), h = Number(body?.h);
  if (![w, h].every((n) => Number.isInteger(n) && n >= LOGO_MIN && n <= LOGO_MAX)) {
    return { error: `w and h must be whole numbers from ${LOGO_MIN} to ${LOGO_MAX}` };
  }
  const rgb = decodeB64(body?.rgb565);
  if (!rgb || rgb.length !== w * h * 2) return { error: `rgb565 must be base64 of w*h*2 = ${w * h * 2} bytes (RGB565, little-endian)` };
  let alpha = null;
  if (body?.alpha !== undefined && body?.alpha !== null && body?.alpha !== '') {
    alpha = decodeB64(body.alpha);
    if (!alpha || alpha.length !== w * h) return { error: `alpha must be base64 of w*h = ${w * h} bytes (0 = transparent, 255 = solid)` };
  }
  const id = crypto.createHash('sha1').update(`${w}x${h}`).update(rgb).update(alpha || Buffer.alloc(0)).digest('hex').slice(0, 12);
  return { logo: { id, w, h, rgb, alpha, updated_at: new Date() } };
};

const NO_LOGO = { id: '', w: 0, h: 0, rgb: null, alpha: null };

// Stored bytes as a Buffer: a Mongoose doc gives a Buffer, a .lean() query a BSON Binary.
// (Never Buffer.from(buf.buffer): that is the whole shared memory pool, not just these bytes.)
const toBuf = (b) => {
  if (!b) return null;
  if (Buffer.isBuffer(b)) return b;
  if (Buffer.isBuffer(b.buffer)) return b.buffer.subarray(0, b.position ?? b.buffer.length); // BSON Binary
  if (b.buffer instanceof ArrayBuffer) return Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  return null;
};

/** Logo for JSON (dashboard / partner preview) */
const logoToJson = (l) => {
  const b64 = (b) => toBuf(b)?.toString('base64') ?? null;
  return l?.id ? { id: l.id, w: l.w, h: l.h, rgb565: b64(l.rgb), alpha: b64(l.alpha) } : null;
};

/** Send the binary logo to a device: RGB565 then alpha; headers X-Logo-Id / W / H / Alpha */
const sendLogoBinary = (res, l) => {
  if (!l?.id || !l.rgb) return res.status(404).json({ status: 'error', message: 'No business logo' });
  const rgb = toBuf(l.rgb), alpha = toBuf(l.alpha);
  if (!rgb || rgb.length !== l.w * l.h * 2) return res.status(500).json({ status: 'error', message: 'Stored logo is damaged' });
  const body = alpha ? Buffer.concat([rgb, alpha]) : rgb;
  res.set({ 'Content-Type': 'application/octet-stream', 'X-Logo-Id': l.id, 'X-Logo-W': String(l.w), 'X-Logo-H': String(l.h), 'X-Logo-Alpha': alpha ? '1' : '0', 'Content-Length': String(body.length) });
  return res.end(body);
};

module.exports = { toBuf, parseLogo, logoToJson, sendLogoBinary, NO_LOGO, LOGO_OPTIONS, LOGO_MIN, LOGO_MAX };
