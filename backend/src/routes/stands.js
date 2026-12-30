// Dynamic stands (hardwarecode/flap_dynamic_stand): table / counter signs whose screen is
// set from the dashboard.
//
// The stand has no open port: it polls the server every few seconds with the content
// version it is showing, and only downloads the content when that version is out of date.
//
// Dashboard (JWT) or partner API key (x-api-key; scope in brackets), always scoped to the org:
//   GET /stands                    stands with content, online status, shown version  [read:devices]
//   GET /stands/:device_id         one stand                                          [read:devices]
//   PUT /stands/:device_id         { content, by? }  save + publish (version + 1)     [write:commands]
//   PUT /stands/:device_id/logo    { rgb565, w, h, alpha?, by? } business logo        [write:commands]
//   DELETE /stands/:device_id/logo back to the Flap logo                              [write:commands]
//   GET /stands/:device_id/logo    { logo: { id, w, h, rgb565, alpha } | null }       [read:devices]
// A partner (e.g. Flap, for a business's stand) passes `by` = the person who made the change;
// it is saved as "<by> · <key label>".
//
// Stand (X-Device-Key = the stand's OWN key):
//   GET /stands/poll?device_id=&v=  -> { changed: false } | { changed: true, version, content }
//   GET /stands/logo?device_id=     -> binary logo: RGB565 LE (w*h*2) then alpha (w*h) if X-Logo-Alpha: 1
//                                      headers X-Logo-Id, X-Logo-W, X-Logo-H; 404 when there is none

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const Device = require('../models/Device');
const DeviceType = require('../models/DeviceType');
const { authenticateUserOrKeyScope, checkDeviceKey, extractDeviceKey } = require('../middleware/auth');
const { toBuf } = require('../services/screenLogo');

const router = express.Router();

const STAND_TYPE = 'dynamic_stand';
const ONLINE_MS = 20 * 1000;
const THEMES = ['dark', 'light', 'brand', 'warm', 'green'];
// standard: title / message / footer (+ small QR); qr_side: big QR left + text right;
// qr_portrait: stand mounted upright, big QR in the middle (firmware 1.2.0+);
// media_full / media_qr: looping video/GIF on 3.5" stand (FMJ1 MJPEG format)
const LAYOUTS = ['standard', 'qr_side', 'qr_portrait', 'media_full', 'media_qr'];
// qr: up to 100 sits next to the message; longer (payment QRs, up to 250) fills the screen.
// Counted in UTF-8 bytes too, so a version-10 QR (271 bytes) always holds it.
const LIMITS = { title: 24, message: 160, footer: 32, qr: 250 };
const QR_INLINE_MAX = 100;
// Live widgets drawn by the stand itself (Nepal time from NTP), firmware 1.3.0+
const WIDGETS = ['clock', 'date'];
// Business logo: raw RGB565 (little-endian, as the ESP32 stores uint16), 8-48 px a side
const LOGO_MIN = 8, LOGO_MAX = 48;
const MEDIA_MAX_BYTES = 950 * 1024; // <=950 KB FMJ1 fits comfortably in ESP32 LittleFS
const NO_LOGO_DATA = '-stand.logo.rgb -stand.logo.alpha -stand.media.data';

const DEFAULT_CONTENT = {
  theme: 'brand',
  layout: 'standard',
  title: 'Welcome',
  message: 'Powered by Flap',
  footer: '',
  qr: '',
  show_logo: true,
  brightness: 100,
  widgets: [],
};

/** Register the dynamic_stand device type once (the Devices page lists types from the registry). */
const ensureStandType = async () => {
  await DeviceType.updateOne(
    { device_type: STAND_TYPE },
    {
      $setOnInsert: {
        device_type: STAND_TYPE,
        display_name: 'Dynamic Stand',
        fields: { content_version: { type: 'number', unit: '' }, rssi: { type: 'number', unit: 'dBm' } },
        commands: [],
      },
    },
    { upsert: true }
  );
};

const emit = (req, name, data) => {
  const io = req.app.get('io');
  if (io) io.emit(name, data);
};

// logo_id / media_id are not saved in content: they come from uploaded logo / media
const contentOf = (d) => ({
  ...DEFAULT_CONTENT,
  ...(d.stand?.content || {}),
  logo_id: d.stand?.logo?.id || '',
  media_id: d.stand?.media?.id || '',
});
// Version 1 = the default content of a stand never edited in the dashboard; the stand sends
// v=0 when it has nothing cached, so it always gets something to show.
const versionOf = (d) => d.stand?.version || 1;

const toClientStand = (d) => {
  const lastPoll = d.stand?.last_poll ? new Date(d.stand.last_poll) : null;
  const m = d.stand?.media;
  return {
    device_id: d.device_id,
    name: d.name,
    location: d.location,
    active: d.activation_status === 'active',
    content: contentOf(d),
    version: versionOf(d),
    shown_version: d.stand?.shown_version || 0,
    updated_at: d.stand?.updated_at || null,
    updated_by: d.stand?.updated_by || '',
    last_poll: lastPoll,
    online: !!lastPoll && Date.now() - lastPoll.getTime() < ONLINE_MS,
    firmware: d.firmware?.version || '',
    board: d.firmware?.board || '',
    logo: d.stand?.logo?.id ? { id: d.stand.logo.id, w: d.stand.logo.w, h: d.stand.logo.h, updated_at: d.stand.logo.updated_at } : null,
    media: m?.id ? { id: m.id, type: m.type, w: m.w, h: m.h, fps: m.fps, frames: m.frames, bytes: m.bytes, updated_at: m.updated_at } : null,
  };
};

/** Clean dashboard input: known fields only, trimmed, length-limited. Returns { content } or { error }. */
const cleanContent = (input) => {
  if (!input || typeof input !== 'object') return { error: 'content is required' };
  const out = { ...DEFAULT_CONTENT };
  for (const [key, max] of Object.entries(LIMITS)) {
    if (input[key] === undefined) continue;
    const v = String(input[key] ?? '').replace(/\r/g, '').trim();
    if (v.length > max || (key === 'qr' && Buffer.byteLength(v, 'utf8') > max)) {
      return { error: `${key} can be at most ${max} characters` };
    }
    out[key] = v;
  }
  if (input.theme !== undefined) {
    if (!THEMES.includes(input.theme)) return { error: `theme must be one of ${THEMES.join(', ')}` };
    out.theme = input.theme;
  }
  if (input.layout !== undefined) {
    if (!LAYOUTS.includes(input.layout)) return { error: `layout must be one of ${LAYOUTS.join(', ')}` };
    out.layout = input.layout;
  }
  if (input.show_logo !== undefined) out.show_logo = !!input.show_logo;
  if (input.widgets !== undefined) {
    if (!Array.isArray(input.widgets) || input.widgets.some((w) => !WIDGETS.includes(w))) {
      return { error: `widgets must be a list of ${WIDGETS.join(', ')}` };
    }
    out.widgets = WIDGETS.filter((w) => input.widgets.includes(w)); // known order, no duplicates
  }
  if (input.brightness !== undefined) {
    const b = Math.round(Number(input.brightness));
    if (!Number.isFinite(b) || b < 10 || b > 100) return { error: 'brightness must be 10-100' };
    out.brightness = b;
  }
  return { content: out };
};

const OPTIONS = { themes: THEMES, layouts: LAYOUTS, widgets: WIDGETS, limits: LIMITS, qr_inline_max: QR_INLINE_MAX,
  logo: { min: LOGO_MIN, max: LOGO_MAX, format: 'rgb565le', alpha: 'optional, 8-bit, w*h bytes' },
  media: { max_bytes: MEDIA_MAX_BYTES, format: 'fmj1' } };

const userName = (u) => (u && (u.name || u.username || u.email)) || 'dashboard';
/** Who changed it: the dashboard user, or "<person> · <partner key label>" for a partner key. */
const requester = (req) => {
  if (!req.apiKey) return userName(req.user);
  const rawBy = (Buffer.isBuffer(req.body) ? '' : req.body?.by) || req.query?.by || req.headers['x-updated-by'] || '';
  const who = String(rawBy).replace(/[\r\n]+/g, ' ').trim().slice(0, 60);
  return `${who || 'Partner'} · ${req.apiKey.label}`.slice(0, 100);
};

// ─── Dashboard / partner ──────────────────────────────────────────────────────

router.get('/', authenticateUserOrKeyScope('read:devices'), async (req, res) => {
  const stands = await Device.find({ org_id: req.org_id, device_type: STAND_TYPE }).select(NO_LOGO_DATA).sort({ name: 1 }).lean();
  res.json({ status: 'success', stands: stands.map(toClientStand), ...OPTIONS });
});

router.put('/:device_id', authenticateUserOrKeyScope('write:commands'), async (req, res) => {
  try {
    const device = await Device.findOne({ org_id: req.org_id, device_id: req.params.device_id, device_type: STAND_TYPE }).select(NO_LOGO_DATA);
    if (!device) return res.status(404).json({ status: 'error', message: 'Stand not found' });
    const { content, error } = cleanContent(req.body?.content);
    if (error) return res.status(400).json({ status: 'error', message: error });

    device.set('stand.content', content);
    device.set('stand.version', versionOf(device) + 1);
    device.set('stand.updated_at', new Date());
    device.set('stand.updated_by', requester(req));
    await device.save();

    const stand = toClientStand(device);
    emit(req, 'stand_status', stand);
    const note = stand.online ? ' The stand will show it within a few seconds.' : ' The stand is offline; it will show it when it reconnects.';
    res.json({ status: 'success', message: `Published.${note}`, stand });
  } catch (err) {
    console.error('[STAND] Save failed:', err);
    res.status(500).json({ status: 'error', message: 'Could not save the stand content' });
  }
});

// ─── Business logo ────────────────────────────────────────────────────────────

const decodeB64 = (v) => (typeof v === 'string' && /^[A-Za-z0-9+/=\s]*$/.test(v) ? Buffer.from(v, 'base64') : null);

const saveLogo = async (req, res, logo) => {
  const device = await Device.findOne({ org_id: req.org_id, device_id: req.params.device_id, device_type: STAND_TYPE });
  if (!device) return res.status(404).json({ status: 'error', message: 'Stand not found' });
  device.set('stand.logo', logo);
  device.set('stand.version', versionOf(device) + 1); // the stand picks up the new logo_id
  device.set('stand.updated_at', new Date());
  device.set('stand.updated_by', requester(req));
  await device.save();
  const stand = toClientStand(device);
  emit(req, 'stand_status', stand);
  res.json({ status: 'success', message: logo.id ? 'Logo saved.' : 'Logo removed; the stand shows the Flap logo.', stand });
};

router.put('/:device_id/logo', authenticateUserOrKeyScope('write:commands'), async (req, res) => {
  try {
    const w = Number(req.body?.w), h = Number(req.body?.h);
    if (![w, h].every((n) => Number.isInteger(n) && n >= LOGO_MIN && n <= LOGO_MAX)) {
      return res.status(400).json({ status: 'error', message: `w and h must be whole numbers from ${LOGO_MIN} to ${LOGO_MAX}` });
    }
    const rgb = decodeB64(req.body?.rgb565);
    if (!rgb || rgb.length !== w * h * 2) {
      return res.status(400).json({ status: 'error', message: `rgb565 must be base64 of w*h*2 = ${w * h * 2} bytes (RGB565, little-endian)` });
    }
    let alpha = null;
    if (req.body?.alpha !== undefined && req.body?.alpha !== null && req.body?.alpha !== '') {
      alpha = decodeB64(req.body.alpha);
      if (!alpha || alpha.length !== w * h) {
        return res.status(400).json({ status: 'error', message: `alpha must be base64 of w*h = ${w * h} bytes (0 = transparent, 255 = solid)` });
      }
    }
    const id = crypto.createHash('sha1').update(`${w}x${h}`).update(rgb).update(alpha || Buffer.alloc(0)).digest('hex').slice(0, 12);
    await saveLogo(req, res, { id, w, h, rgb, alpha, updated_at: new Date() });
  } catch (err) {
    console.error('[STAND] Logo save failed:', err);
    res.status(500).json({ status: 'error', message: 'Could not save the logo' });
  }
});

router.delete('/:device_id/logo', authenticateUserOrKeyScope('write:commands'), async (req, res) => {
  try {
    await saveLogo(req, res, { id: '', w: 0, h: 0, rgb: null, alpha: null, updated_at: new Date() });
  } catch (err) {
    console.error('[STAND] Logo delete failed:', err);
    res.status(500).json({ status: 'error', message: 'Could not remove the logo' });
  }
});

router.get('/:device_id/logo', authenticateUserOrKeyScope('read:devices'), async (req, res) => {
  const device = await Device.findOne({ org_id: req.org_id, device_id: req.params.device_id, device_type: STAND_TYPE }).lean();
  if (!device) return res.status(404).json({ status: 'error', message: 'Stand not found' });
  const l = device.stand?.logo;
  const buf = (b) => toBuf(b)?.toString('base64') ?? null;
  res.json({ status: 'success', logo: l?.id ? { id: l.id, w: l.w, h: l.h, rgb565: buf(l.rgb), alpha: buf(l.alpha) } : null });
});

// ─── Promo video / GIF (FMJ1 MJPEG) ───────────────────────────────────────────

function parseFmjMedia(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return { error: 'Media payload is empty or too short' };
  if (buf.length > MEDIA_MAX_BYTES) return { error: `Media is ${(buf.length / 1024).toFixed(0)} KB; max ${Math.round(MEDIA_MAX_BYTES / 1024)} KB` };
  if (buf.toString('ascii', 0, 4) !== 'FMJ1') return { error: 'Invalid FMJ1 media header' };
  const w = buf.readUInt16LE(4);
  const h = buf.readUInt16LE(6);
  const fps = buf.readUInt16LE(8);
  const frames = buf.readUInt16LE(10);
  if (w < 16 || w > 480 || h < 16 || h > 480 || fps < 1 || fps > 20 || frames < 1 || frames > 600) {
    return { error: 'Invalid FMJ1 dimensions, fps (1-20), or frame count (1-600)' };
  }
  let off = 12;
  for (let i = 0; i < frames; i++) {
    if (off + 4 > buf.length) return { error: `Truncated frame header at frame ${i}` };
    const len = buf.readUInt32LE(off);
    off += 4;
    if (len < 4 || len > 65535 || off + len > buf.length) return { error: `Invalid frame length at frame ${i}` };
    if (buf[off] !== 0xFF || buf[off + 1] !== 0xD8) return { error: `Frame ${i} is not a valid JPEG` };
    off += len;
  }
  if (off !== buf.length) return { error: 'Unexpected trailing bytes after last frame' };
  const id = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12);
  return { media: { id, type: 'fmj1', w, h, fps, frames, bytes: buf.length, data: buf, updated_at: new Date() } };
}

function packFmjFrames(jpegFrames, w, h, fps) {
  const header = Buffer.alloc(12);
  header.write('FMJ1', 0, 4, 'ascii');
  header.writeUInt16LE(w, 4);
  header.writeUInt16LE(h, 6);
  header.writeUInt16LE(fps, 8);
  header.writeUInt16LE(jpegFrames.length, 10);
  const parts = [header];
  for (const f of jpegFrames) {
    const l = Buffer.alloc(4);
    l.writeUInt32LE(f.length, 0);
    parts.push(l, f);
  }
  return Buffer.concat(parts);
}

function splitJpegStream(raw) {
  const frames = [];
  let i = 0;
  while (i < raw.length - 1) {
    if (raw[i] === 0xFF && raw[i + 1] === 0xD8) {
      let end = -1;
      for (let j = i + 2; j < raw.length - 1; j++) {
        if (raw[j] === 0xFF && raw[j + 1] === 0xD9) { end = j + 2; break; }
      }
      if (end === -1) break;
      frames.push(raw.subarray(i, end));
      i = end;
    } else {
      i++;
    }
  }
  return frames;
}

function transcodeWithFfmpeg(inputBuf, ext, w = 240, h = 160, fps = 8) {
  return new Promise((resolve) => {
    const tmpFile = path.join(os.tmpdir(), `flap_media_${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`);
    fs.writeFile(tmpFile, inputBuf, (wErr) => {
      if (wErr) return resolve({ error: 'Could not stage uploaded media' });
      const args = [
        '-y', '-i', tmpFile, '-t', '7',
        '-vf', `fps=${fps},scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black`,
        '-q:v', '9', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
      ];
      execFile('ffmpeg', args, { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 25000 }, (err, stdout) => {
        fs.unlink(tmpFile, () => {});
        if (err) {
          if (err.code === 'ENOENT') {
            return resolve({ error: 'Server has no ffmpeg installed; send pre-encoded FMJ1 binary (application/octet-stream) or upload from the dashboard.' });
          }
          return resolve({ error: 'Video/GIF transcoding failed' });
        }
        const frames = splitJpegStream(stdout);
        if (!frames.length) return resolve({ error: 'No frames decoded from media' });
        // Trim frames if over MEDIA_MAX_BYTES
        while (frames.length > 1 && packFmjFrames(frames, w, h, fps).length > MEDIA_MAX_BYTES) {
          frames.pop();
        }
        resolve({ buffer: packFmjFrames(frames, w, h, fps) });
      });
    });
  });
}

const saveMedia = async (req, res, media) => {
  const device = await Device.findOne({ org_id: req.org_id, device_id: req.params.device_id, device_type: STAND_TYPE }).select(NO_LOGO_DATA);
  if (!device) return res.status(404).json({ status: 'error', message: 'Stand not found' });
  device.set('stand.media', media);
  device.set('stand.version', versionOf(device) + 1);
  device.set('stand.updated_at', new Date());
  device.set('stand.updated_by', requester(req));
  await device.save();
  const stand = toClientStand(device);
  emit(req, 'stand_status', stand);
  res.json({
    status: 'success',
    message: media.id ? `Media saved (${media.frames} frames, ${Math.round(media.bytes / 1024)} KB).` : 'Media removed.',
    stand,
  });
};

const rawMediaBody = express.raw({ type: ['video/mp4', 'image/gif', 'video/webm'], limit: '10mb' });

router.put('/:device_id/media', authenticateUserOrKeyScope('write:commands'), rawMediaBody, async (req, res) => {
  try {
    let fmjBuf = null;
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (Buffer.isBuffer(req.body) && req.body.length > 0) {
      if (req.body.length >= 4 && req.body.toString('ascii', 0, 4) === 'FMJ1') {
        fmjBuf = req.body;
      } else if (ct.includes('mp4') || ct.includes('gif') || ct.includes('webm')) {
        const ext = ct.includes('gif') ? 'gif' : ct.includes('webm') ? 'webm' : 'mp4';
        const tr = await transcodeWithFfmpeg(req.body, ext);
        if (tr.error) return res.status(400).json({ status: 'error', message: tr.error });
        fmjBuf = tr.buffer;
      } else {
        return res.status(400).json({ status: 'error', message: 'Expected FMJ1 binary (application/octet-stream) or video/mp4, image/gif, video/webm' });
      }
    } else if (typeof req.body?.fmj_base64 === 'string') {
      fmjBuf = decodeB64(req.body.fmj_base64);
    } else {
      return res.status(400).json({ status: 'error', message: 'Send FMJ1 binary body or JSON { fmj_base64 }' });
    }

    const { media, error } = parseFmjMedia(fmjBuf);
    if (error) return res.status(400).json({ status: 'error', message: error });
    await saveMedia(req, res, media);
  } catch (err) {
    console.error('[STAND] Media save failed:', err);
    res.status(500).json({ status: 'error', message: 'Could not save media' });
  }
});

router.delete('/:device_id/media', authenticateUserOrKeyScope('write:commands'), async (req, res) => {
  try {
    await saveMedia(req, res, { id: '', type: '', w: 0, h: 0, fps: 0, frames: 0, bytes: 0, data: null, updated_at: new Date() });
  } catch (err) {
    console.error('[STAND] Media delete failed:', err);
    res.status(500).json({ status: 'error', message: 'Could not remove media' });
  }
});

router.get('/:device_id/media', authenticateUserOrKeyScope('read:devices'), async (req, res) => {
  const device = await Device.findOne({ org_id: req.org_id, device_id: req.params.device_id, device_type: STAND_TYPE })
    .select('+stand.media.data -stand.logo.rgb -stand.logo.alpha')
    .lean();
  if (!device) return res.status(404).json({ status: 'error', message: 'Stand not found' });
  const m = device.stand?.media;
  const raw = toBuf(m?.data);
  res.json({
    status: 'success',
    media: m?.id && raw ? { id: m.id, type: m.type, w: m.w, h: m.h, fps: m.fps, frames: m.frames, bytes: m.bytes, fmj_base64: raw.toString('base64') } : null,
  });
});

// ─── Stand hardware ───────────────────────────────────────────────────────────

/** Stand's own key + active, or sends the error and returns null. */
const authStand = async (req, res, select) => {
  const deviceId = String(req.query.device_id ?? '').slice(0, 80);
  let q = deviceId ? Device.findOne({ device_id: deviceId, device_type: STAND_TYPE }) : null;
  if (q && select) q = q.select(select);
  const device = q ? await q : null;
  if (!device) {
    res.status(404).json({ status: 'error', message: `Stand "${deviceId}" is not registered as a dynamic_stand` });
    return null;
  }
  const check = await checkDeviceKey(device, extractDeviceKey(req));
  if (!check.ok || check.via !== 'own-key') {
    console.warn(`[STAND] Rejected ${req.path} for ${deviceId} from ${req.ip} (${check.via})`);
    res.status(401).json({ status: 'error', message: 'Invalid device key' });
    return null;
  }
  if (device.activation_status !== 'active') {
    res.status(403).json({ status: 'error', message: 'Stand is not active' });
    return null;
  }
  return device;
};

// Binary logo for the stand (declared before /:device_id routes)
router.get('/logo', async (req, res) => {
  try {
    const device = await authStand(req, res);
    if (!device) return;
    const l = device.stand?.logo;
    if (!l?.id || !l.rgb) return res.status(404).json({ status: 'error', message: 'No business logo' });
    const body = l.alpha ? Buffer.concat([l.rgb, l.alpha]) : l.rgb;
    res.set({ 'Content-Type': 'application/octet-stream', 'X-Logo-Id': l.id, 'X-Logo-W': String(l.w), 'X-Logo-H': String(l.h), 'X-Logo-Alpha': l.alpha ? '1' : '0', 'Content-Length': String(body.length) });
    res.end(body);
  } catch (err) {
    console.error('[STAND] Logo download failed:', err);
    res.status(500).json({ status: 'error' });
  }
});

// Binary FMJ1 video/GIF stream for the 3.5" stand
router.get('/media', async (req, res) => {
  try {
    const device = await authStand(req, res, '+stand.media.data -stand.logo.rgb -stand.logo.alpha');
    if (!device) return;
    const m = device.stand?.media;
    const body = toBuf(m?.data);
    if (!m?.id || !body) return res.status(404).json({ status: 'error', message: 'No stand media' });
    res.set({
      'Content-Type': 'application/octet-stream',
      'X-Media-Id': m.id,
      'X-Media-Type': m.type || 'fmj1',
      'X-Media-W': String(m.w || 0),
      'X-Media-H': String(m.h || 0),
      'X-Media-Fps': String(m.fps || 8),
      'X-Media-Frames': String(m.frames || 0),
      'Content-Length': String(body.length),
    });
    res.end(body);
  } catch (err) {
    console.error('[STAND] Media download failed:', err);
    res.status(500).json({ status: 'error' });
  }
});

router.get('/poll', async (req, res) => {
  try {
    const device = await authStand(req, res, NO_LOGO_DATA);
    if (!device) return;

    const wasOffline = !toClientStand(device).online;
    const shown = Math.max(0, parseInt(req.query.v, 10) || 0);
    const changedShown = shown !== (device.stand?.shown_version || 0);
    device.set('stand.last_poll', new Date());
    device.set('stand.shown_version', shown);
    device.last_seen = new Date();
    device.status = 'online';
    await device.save();
    if (wasOffline || changedShown) emit(req, 'stand_status', toClientStand(device));

    const version = versionOf(device);
    if (shown === version) return res.json({ changed: false });
    res.json({ changed: true, version, content: contentOf(device) });
  } catch (err) {
    console.error('[STAND] Poll failed:', err);
    res.status(500).json({ changed: false });
  }
});

// Declared after /poll so "poll" is never taken for a device ID
router.get('/:device_id', authenticateUserOrKeyScope('read:devices'), async (req, res) => {
  const device = await Device.findOne({ org_id: req.org_id, device_id: req.params.device_id, device_type: STAND_TYPE }).select(NO_LOGO_DATA).lean();
  if (!device) return res.status(404).json({ status: 'error', message: 'Stand not found' });
  res.json({ status: 'success', stand: toClientStand(device), ...OPTIONS });
});

module.exports = router;
module.exports.ensureStandType = ensureStandType;
