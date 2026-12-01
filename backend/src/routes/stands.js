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
// A partner (e.g. Flap, for a business's stand) passes `by` = the person who made the change;
// it is saved as "<by> · <key label>".
//
// Stand (X-Device-Key = the stand's OWN key):
//   GET /stands/poll?device_id=&v=  -> { changed: false } | { changed: true, version, content }

const express = require('express');
const Device = require('../models/Device');
const DeviceType = require('../models/DeviceType');
const { authenticateUserOrKeyScope, checkDeviceKey, extractDeviceKey } = require('../middleware/auth');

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

const DEFAULT_CONTENT = {
  theme: 'brand',
  layout: 'standard',
  title: 'Welcome',
  message: 'Powered by Flap',
  footer: '',
  qr: '',
  show_logo: true,
  brightness: 100,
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

const contentOf = (d) => ({ ...DEFAULT_CONTENT, ...(d.stand?.content || {}) });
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
  if (input.brightness !== undefined) {
    const b = Math.round(Number(input.brightness));
    if (!Number.isFinite(b) || b < 10 || b > 100) return { error: 'brightness must be 10-100' };
    out.brightness = b;
  }
  return { content: out };
};

const userName = (u) => (u && (u.name || u.username || u.email)) || 'dashboard';
/** Who changed it: the dashboard user, or "<person> · <partner key label>" for a partner key. */
const requester = (req) => {
  if (!req.apiKey) return userName(req.user);
  const who = String(req.body?.by || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 60);
  return `${who || 'Partner'} · ${req.apiKey.label}`.slice(0, 100);
};

// ─── Dashboard / partner ──────────────────────────────────────────────────────

router.get('/', authenticateUserOrKeyScope('read:devices'), async (req, res) => {
  const stands = await Device.find({ org_id: req.org_id, device_type: STAND_TYPE }).sort({ name: 1 }).lean();
  res.json({ status: 'success', stands: stands.map(toClientStand), themes: THEMES, layouts: LAYOUTS, limits: LIMITS, qr_inline_max: QR_INLINE_MAX });
});

router.put('/:device_id', authenticateUserOrKeyScope('write:commands'), async (req, res) => {
  try {
    const device = await Device.findOne({ org_id: req.org_id, device_id: req.params.device_id, device_type: STAND_TYPE });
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

// ─── Stand hardware ───────────────────────────────────────────────────────────

router.get('/poll', async (req, res) => {
  try {
    const deviceId = String(req.query.device_id ?? '').slice(0, 80);
    const device = deviceId ? await Device.findOne({ device_id: deviceId, device_type: STAND_TYPE }) : null;
    if (!device) return res.status(404).json({ status: 'error', message: `Stand "${deviceId}" is not registered as a dynamic_stand` });

    const check = await checkDeviceKey(device, extractDeviceKey(req));
    if (!check.ok || check.via !== 'own-key') {
      console.warn(`[STAND] Rejected poll for ${deviceId} from ${req.ip} (${check.via})`);
      return res.status(401).json({ status: 'error', message: 'Invalid device key' });
    }
    if (device.activation_status !== 'active') return res.status(403).json({ status: 'error', message: 'Stand is not active' });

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
  const device = await Device.findOne({ org_id: req.org_id, device_id: req.params.device_id, device_type: STAND_TYPE }).lean();
  if (!device) return res.status(404).json({ status: 'error', message: 'Stand not found' });
  res.json({ status: 'success', stand: toClientStand(device), themes: THEMES, layouts: LAYOUTS, limits: LIMITS });
});

module.exports = router;
module.exports.ensureStandType = ensureStandType;
