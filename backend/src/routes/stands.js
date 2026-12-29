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
const Device = require('../models/Device');
const DeviceType = require('../models/DeviceType');
const { authenticateUserOrKeyScope, checkDeviceKey, extractDeviceKey } = require('../middleware/auth');
const { toBuf } = require('../services/screenLogo');

const router = express.Router();

const STAND_TYPE = 'dynamic_stand';
const ONLINE_MS = 20 * 1000;
const THEMES = ['dark', 'light', 'brand', 'warm', 'green'];
// standard: title / message / footer (+ small QR); qr_side: big QR left + text right;
// qr_portrait: stand mounted upright, big QR in the middle (firmware 1.2.0+)
const LAYOUTS = ['standard', 'qr_side', 'qr_portrait'];
// qr: up to 100 sits next to the message; longer (payment QRs, up to 250) fills the screen.
// Counted in UTF-8 bytes too, so a version-10 QR (271 bytes) always holds it.
const LIMITS = { title: 24, message: 160, footer: 32, qr: 250 };
const QR_INLINE_MAX = 100;
// Live widgets drawn by the stand itself (Nepal time from NTP), firmware 1.3.0+
const WIDGETS = ['clock', 'date'];
// Business logo: raw RGB565 (little-endian, as the ESP32 stores uint16), 8-48 px a side
const LOGO_MIN = 8, LOGO_MAX = 48;
const NO_LOGO_DATA = '-stand.logo.rgb -stand.logo.alpha';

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

// logo_id is not saved in the content: it comes from the uploaded logo (empty = Flap logo)
const contentOf = (d) => ({ ...DEFAULT_CONTENT, ...(d.stand?.content || {}), logo_id: d.stand?.logo?.id || '' });
// Version 1 = the default content of a stand never edited in the dashboard; the stand sends
// v=0 when it has nothing cached, so it always gets something to show.
const versionOf = (d) => d.stand?.version || 1;

const toClientStand = (d) => {
  const lastPoll = d.stand?.last_poll ? new Date(d.stand.last_poll) : null;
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
  logo: { min: LOGO_MIN, max: LOGO_MAX, format: 'rgb565le', alpha: 'optional, 8-bit, w*h bytes' } };

const userName = (u) => (u && (u.name || u.username || u.email)) || 'dashboard';
/** Who changed it: the dashboard user, or "<person> · <partner key label>" for a partner key. */
const requester = (req) => {
  if (!req.apiKey) return userName(req.user);
  const who = String(req.body?.by || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 60);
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
