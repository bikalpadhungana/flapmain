// Colour card reader screens (hardwarecode/flap_cardreader_tft, firmware 1.3.0+).
//
// A business customises what its reader shows:
//   - idle screen (between taps): theme, title, a line of text, logo, clock / date
//   - tap result: its own welcome / denied wording, logo, and the cardholder's photo
// The reader polls GET /v1/readers/poll every ~30 s while idle and downloads the screen only
// when its version changes. Cardholder photos come with the tap (photo_id in the /tap reply,
// bitmap from GET /v1/readers/photo).
//
// Dashboard (JWT) or partner API key (x-api-key; scope in brackets), always scoped to the org:
//   GET    /readers                       readers with screen + status            [read:devices]
//   GET    /readers/:device_id            one reader                              [read:devices]
//   PUT    /readers/:device_id            { content, by? }  publish (version + 1) [write:commands]
//   PUT    /readers/:device_id/logo       { w, h, rgb565, alpha?, by? }           [write:commands]
//   DELETE /readers/:device_id/logo       back to the Flap logo                   [write:commands]
//   GET    /readers/:device_id/logo       { logo: { id, w, h, rgb565, alpha } | null } [read:devices]
//
// Reader (X-Device-Key = the reader's OWN key):
//   GET /readers/poll?device_id=&v=     -> { changed: false } | { changed: true, version, content }
//   GET /readers/logo?device_id=        -> binary logo (see services/screenLogo.js)
//   GET /readers/photo?device_id=&id=   -> binary 64x64 RGB565 LE cardholder photo (X-Photo-W/H)

const express = require('express');
const Device = require('../models/Device');
const { authenticateUserOrKeyScope, checkDeviceKey, extractDeviceKey } = require('../middleware/auth');
const { parseLogo, logoToJson, sendLogoBinary, NO_LOGO, LOGO_OPTIONS } = require('../services/screenLogo');
const { getPhoto, PHOTO_SIZE } = require('../services/readerPhoto');

const router = express.Router();

const READER_TYPE = 'nfc_reader';
const ONLINE_MS = 90 * 1000;   // readers poll every ~30 s while idle
const THEMES = ['dark', 'brand', 'light', 'warm', 'green'];
const WIDGETS = ['clock', 'date'];
const LIMITS = { title: 20, line: 40, welcome: 16, denied: 16 };
const NO_LOGO_DATA = '-screen.logo.rgb -screen.logo.alpha';

const DEFAULT_CONTENT = {
  theme: 'dark', // the reader's look before 1.3.0
  title: 'FLAP Reader',
  line: 'Tap your card or phone',
  show_logo: true,
  widgets: [],
  welcome: 'Welcome!',
  denied: 'Not verified',
  show_photo: true,
};

const emit = (req, name, data) => {
  const io = req.app.get('io');
  if (io) io.emit(name, data);
};

const contentOf = (d) => ({ ...DEFAULT_CONTENT, ...(d.screen?.content || {}), logo_id: d.screen?.logo?.id || '' });
// Version 1 = default screen; a reader with nothing cached sends v=0
const versionOf = (d) => d.screen?.version || 1;

const toClientReader = (d) => {
  const lastPoll = d.screen?.last_poll ? new Date(d.screen.last_poll) : null;
  return {
    device_id: d.device_id,
    name: d.name,
    location: d.location,
    active: d.activation_status === 'active',
    content: contentOf(d),
    version: versionOf(d),
    shown_version: d.screen?.shown_version || 0,
    updated_at: d.screen?.updated_at || null,
    updated_by: d.screen?.updated_by || '',
    last_poll: lastPoll,
    // only colour readers (TFT firmware 1.3.0+) poll for their screen
    screen_online: !!lastPoll && Date.now() - lastPoll.getTime() < ONLINE_MS,
    firmware: d.firmware?.version || '',
    board: d.firmware?.board || '',
    logo: d.screen?.logo?.id ? { id: d.screen.logo.id, w: d.screen.logo.w, h: d.screen.logo.h, updated_at: d.screen.logo.updated_at } : null,
  };
};

const OPTIONS = { themes: THEMES, widgets: WIDGETS, limits: LIMITS, logo: LOGO_OPTIONS, photo: { w: PHOTO_SIZE, h: PHOTO_SIZE } };

/** Known fields only, trimmed, length-limited. -> { content } | { error } */
const cleanContent = (input) => {
  if (!input || typeof input !== 'object') return { error: 'content is required' };
  const out = { ...DEFAULT_CONTENT };
  for (const [key, max] of Object.entries(LIMITS)) {
    if (input[key] === undefined) continue;
    const v = String(input[key] ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (v.length > max) return { error: `${key} can be at most ${max} characters` };
    out[key] = v;
  }
  if (input.theme !== undefined) {
    if (!THEMES.includes(input.theme)) return { error: `theme must be one of ${THEMES.join(', ')}` };
    out.theme = input.theme;
  }
  if (input.widgets !== undefined) {
    if (!Array.isArray(input.widgets) || input.widgets.some((w) => !WIDGETS.includes(w))) {
      return { error: `widgets must be a list of ${WIDGETS.join(', ')}` };
    }
    out.widgets = WIDGETS.filter((w) => input.widgets.includes(w));
  }
  if (input.show_logo !== undefined) out.show_logo = !!input.show_logo;
  if (input.show_photo !== undefined) out.show_photo = !!input.show_photo;
  return { content: out };
};

const userName = (u) => (u && (u.name || u.username || u.email)) || 'dashboard';
const requester = (req) => {
  if (!req.apiKey) return userName(req.user);
  const who = String(req.body?.by || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 60);
  return `${who || 'Partner'} · ${req.apiKey.label}`.slice(0, 100);
};

const findReader = (req, withLogoData = false) => {
  const q = Device.findOne({ org_id: req.org_id, device_id: req.params.device_id, device_type: READER_TYPE });
  return withLogoData ? q : q.select(NO_LOGO_DATA);
};

/** Bump the version, record who changed it, save, broadcast, reply. */
const publish = async (req, res, device, message) => {
  device.set('screen.version', versionOf(device) + 1);
  device.set('screen.updated_at', new Date());
  device.set('screen.updated_by', requester(req));
  await device.save();
  const reader = toClientReader(device);
  emit(req, 'reader_screen_status', reader);
  res.json({ status: 'success', message, reader });
};

// ─── Reader hardware (declared first so "poll" / "logo" / "photo" are never device IDs) ────

/** The reader's own key + active, or sends the error and returns null. */
const authReader = async (req, res, select) => {
  const deviceId = String(req.query.device_id ?? '').slice(0, 80);
  let q = deviceId ? Device.findOne({ device_id: deviceId, device_type: READER_TYPE }) : null;
  if (q && select) q = q.select(select);
  const device = q ? await q : null;
  if (!device) {
    res.status(404).json({ status: 'error', message: `Reader "${deviceId}" is not registered as an nfc_reader` });
    return null;
  }
  const check = await checkDeviceKey(device, extractDeviceKey(req));
  if (!check.ok || check.via !== 'own-key') {
    console.warn(`[READER] Rejected ${req.path} for ${deviceId} from ${req.ip} (${check.via})`);
    res.status(401).json({ status: 'error', message: 'Invalid device key' });
    return null;
  }
  if (device.activation_status !== 'active') {
    res.status(403).json({ status: 'error', message: 'Reader is not active' });
    return null;
  }
  return device;
};

router.get('/poll', async (req, res) => {
  try {
    const device = await authReader(req, res, NO_LOGO_DATA);
    if (!device) return;
    const wasOffline = !toClientReader(device).screen_online;
    const shown = Math.max(0, parseInt(req.query.v, 10) || 0);
    const changedShown = shown !== (device.screen?.shown_version || 0);
    device.set('screen.last_poll', new Date());
    device.set('screen.shown_version', shown);
    device.last_seen = new Date();
    device.status = 'online';
    await device.save();
    if (wasOffline || changedShown) emit(req, 'reader_screen_status', toClientReader(device));
    const version = versionOf(device);
    if (shown === version) return res.json({ changed: false });
    res.json({ changed: true, version, content: contentOf(device) });
  } catch (err) {
    console.error('[READER] Poll failed:', err);
    res.status(500).json({ changed: false });
  }
});

router.get('/logo', async (req, res) => {
  try {
    const device = await authReader(req, res);
    if (device) sendLogoBinary(res, device.screen?.logo);
  } catch (err) {
    console.error('[READER] Logo download failed:', err);
    res.status(500).json({ status: 'error' });
  }
});

router.get('/photo', async (req, res) => {
  try {
    const device = await authReader(req, res, NO_LOGO_DATA);
    if (!device) return;
    const photo = getPhoto(req.query.id, device.device_id);
    if (!photo) return res.status(404).json({ status: 'error', message: 'Photo not available' });
    res.set({ 'Content-Type': 'application/octet-stream', 'X-Photo-W': String(photo.w), 'X-Photo-H': String(photo.h), 'Content-Length': String(photo.rgb.length) });
    res.end(photo.rgb);
  } catch (err) {
    console.error('[READER] Photo download failed:', err);
    res.status(500).json({ status: 'error' });
  }
});

// ─── Dashboard / partner ──────────────────────────────────────────────────────

router.get('/', authenticateUserOrKeyScope('read:devices'), async (req, res) => {
  const readers = await Device.find({ org_id: req.org_id, device_type: READER_TYPE }).select(NO_LOGO_DATA).sort({ name: 1 }).lean();
  res.json({ status: 'success', readers: readers.map(toClientReader), ...OPTIONS });
});

router.get('/:device_id', authenticateUserOrKeyScope('read:devices'), async (req, res) => {
  const device = await findReader(req).lean();
  if (!device) return res.status(404).json({ status: 'error', message: 'Reader not found' });
  res.json({ status: 'success', reader: toClientReader(device), ...OPTIONS });
});

router.put('/:device_id', authenticateUserOrKeyScope('write:commands'), async (req, res) => {
  try {
    const device = await findReader(req);
    if (!device) return res.status(404).json({ status: 'error', message: 'Reader not found' });
    const { content, error } = cleanContent(req.body?.content);
    if (error) return res.status(400).json({ status: 'error', message: error });
    device.set('screen.content', content);
    await publish(req, res, device, 'Published. Colour readers show it within about 30 s.');
  } catch (err) {
    console.error('[READER] Save failed:', err);
    res.status(500).json({ status: 'error', message: 'Could not save the reader screen' });
  }
});

router.put('/:device_id/logo', authenticateUserOrKeyScope('write:commands'), async (req, res) => {
  try {
    const { logo, error } = parseLogo(req.body);
    if (error) return res.status(400).json({ status: 'error', message: error });
    const device = await findReader(req, true);
    if (!device) return res.status(404).json({ status: 'error', message: 'Reader not found' });
    device.set('screen.logo', logo);
    await publish(req, res, device, 'Logo saved.');
  } catch (err) {
    console.error('[READER] Logo save failed:', err);
    res.status(500).json({ status: 'error', message: 'Could not save the logo' });
  }
});

router.delete('/:device_id/logo', authenticateUserOrKeyScope('write:commands'), async (req, res) => {
  try {
    const device = await findReader(req, true);
    if (!device) return res.status(404).json({ status: 'error', message: 'Reader not found' });
    device.set('screen.logo', { ...NO_LOGO, updated_at: new Date() });
    await publish(req, res, device, 'Logo removed; the reader shows the Flap logo.');
  } catch (err) {
    console.error('[READER] Logo delete failed:', err);
    res.status(500).json({ status: 'error', message: 'Could not remove the logo' });
  }
});

router.get('/:device_id/logo', authenticateUserOrKeyScope('read:devices'), async (req, res) => {
  const device = await findReader(req, true).lean();
  if (!device) return res.status(404).json({ status: 'error', message: 'Reader not found' });
  res.json({ status: 'success', logo: logoToJson(device.screen?.logo) });
});

module.exports = router;
