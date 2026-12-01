import React, { useState, useEffect, useCallback, useRef } from 'react';
import { io } from 'socket.io-client';
import { MonitorSmartphone, RefreshCw, Wifi, WifiOff, Send, CheckCircle2, Clock } from 'lucide-react';
import { API_BASE_URL, authHeaders, socketOptions } from '../config';

const API = `${API_BASE_URL}/v1/stands`;

// Same colours as themeFor() in hardwarecode/flap_dynamic_stand (RGB565 converted to hex)
const THEMES = {
  brand: { label: 'Flap blue', bg: '#2074b0', text: '#ffffff', muted: '#c0ccf8', header: '#184c88', headerText: '#ffffff' },
  dark: { label: 'Dark', bg: '#080808', text: '#ffffff', muted: '#989c98', header: '#2850c8', headerText: '#ffffff' },
  light: { label: 'Light', bg: '#ffffff', text: '#181c18', muted: '#686868', header: '#2850c8', headerText: '#ffffff' },
  warm: { label: 'Warm', bg: '#202020', text: '#ffffff', muted: '#c0c0c0', header: '#f88c00', headerText: '#000000' },
  green: { label: 'Green', bg: '#080808', text: '#ffffff', muted: '#989c98', header: '#00bc00', headerText: '#ffffff' },
};
const DEFAULT_LIMITS = { title: 24, message: 160, footer: 32, qr: 250 };
const QR_INLINE_MAX = 100; // longer QR text in the standard layout switches to "QR + side panel"
// Keep in sync with renderContent() in hardwarecode/flap_dynamic_stand (firmware 1.2.0+)
const LAYOUTS = {
  standard: 'Standard (title, message, small QR)',
  qr_side: 'Payment: big QR + side panel (landscape)',
  qr_portrait: 'Payment standee: big QR (portrait, stand upright)',
};
const NON_ASCII = /[^\x20-\x7E\n]/;

const timeAgo = (d) => {
  if (!d) return 'never';
  const s = Math.floor((Date.now() - new Date(d).getTime()) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(d).toLocaleString();
};

// ─── Preview: mirrors renderContent() in the firmware on a 160x128 canvas ─────────
const W = 160, H = 128, SCALE = 2;
// [css font, line height, ascent]: FreeSansBold12pt, FreeSansBold9pt, built-in 6x8
const MSG_FONTS = [['bold 16px Arial, Helvetica, sans-serif', 22, 17], ['bold 12px Arial, Helvetica, sans-serif', 17, 13], ['8px monospace', 10, 8]];

function wrap(ctx, text, maxW, maxLines) {
  const lines = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      const trial = line ? `${line} ${word}` : word;
      if (ctx.measureText(trial).width <= maxW || !line) {
        line = trial;
        while (ctx.measureText(line).width > maxW && line.length > 1) line = line.slice(0, -1);
      } else {
        if (lines.length >= maxLines) return null;
        lines.push(line);
        line = word;
      }
    }
    if (lines.length >= maxLines) return null;
    lines.push(line);
  }
  return lines;
}

// Placeholder QR (the real one is generated on the stand): finder squares + pseudo-random modules
// Byte capacity of QR versions 1-10 with low error correction
const QR_CAP = [17, 32, 53, 78, 106, 134, 154, 192, 230, 271];
function drawQrPlaceholder(ctx, text, x, y, size, quiet = 2) {
  const v = QR_CAP.findIndex((c) => new TextEncoder().encode(text).length <= c) + 1 || 10;
  const n = 17 + 4 * v;
  const m = Math.floor(size / (n + 2 * quiet));
  const total = (n + 2 * quiet) * m, ox = x + (size - total) / 2, oy = y + (size - total) / 2;
  ctx.fillStyle = '#fff'; ctx.fillRect(ox, oy, total, total);
  ctx.fillStyle = '#000';
  let h = 2166136261;
  for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const finder = (c, r) => c < 7 && r < 7;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    const inF = finder(c, r) || finder(n - 1 - c, r) || finder(c, n - 1 - r);
    let on;
    if (inF) {
      const fc = c < 7 ? c : n - 1 - c, fr = r < 7 ? r : n - 1 - r;
      on = fc === 0 || fc === 6 || fr === 0 || fr === 6 || (fc >= 2 && fc <= 4 && fr >= 2 && fr <= 4);
    } else {
      h = Math.imul(h ^ (r * 131 + c), 2654435761); on = (h >>> 16) & 1;
    }
    if (on) ctx.fillRect(ox + (c + quiet) * m, oy + (r + quiet) * m, m, m);
  }
  return m >= 2 ? total : 0;
}

const qrModules = (text) => 17 + 4 * (QR_CAP.findIndex((c) => new TextEncoder().encode(text).length <= c) + 1 || 10);

// Small (built-in 6x8) text wrapped into a column, like drawSmallText() in the firmware
function smallText(ctx, text, x, y, w, maxLines, color) {
  if (!text || maxLines < 1) return y;
  ctx.font = MSG_FONTS[2][0];
  const lines = (wrap(ctx, text, w, 99) || []).slice(0, maxLines);
  ctx.fillStyle = color;
  lines.forEach((l, i) => ctx.fillText(l, x + (w - ctx.measureText(l).width) / 2, y + i * 10 + 8));
  return y + lines.length * 10;
}
const titleOnWhite = (t) => (['#f88c00', '#00bc00'].includes(t.header) ? '#181c18' : t.header);

// Layout qr_side (160x128): big QR on white at the left, logo / title / message at the right
function drawQrSide(ctx, c, t, logo) {
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H); // white screen = quiet zone
  const n = qrModules(c.qr), qrW = n * Math.max(2, Math.min(Math.floor((H - 4) / n), Math.floor((W - 12 - 56) / n)));
  drawQrPlaceholder(ctx, c.qr, 4, (H - qrW) / 2, qrW, 0);
  const colX = 4 + qrW + 5, colW = W - colX - 3;
  let y = 6;
  if (c.show_logo && logo && colW >= 40) { ctx.drawImage(logo, 120, 112, 800, 800, colX + (colW - 40) / 2, y, 40, 40); y += 46; }
  ctx.fillStyle = t.header; ctx.fillRect(colX, y, colW, 2); y += 6;
  y = smallText(ctx, c.title, colX, y, colW, 3, titleOnWhite(t));
  if (c.title) y += 4;
  const footerLines = c.footer ? 2 : 0;
  y = smallText(ctx, c.message, colX, y, colW, Math.floor((H - 4 - footerLines * 10 - y) / 10), '#181c18');
  smallText(ctx, c.footer, colX, H - 3 - footerLines * 10, colW, footerLines, '#686868');
}

// Layout qr_portrait (128x160): title bar, big QR on white, message / footer below
function drawQrPortrait(ctx, c, t) {
  const PW = 128, PH = 160, need = (qrModules(c.qr) + 2) * 2;
  let header = c.title ? 22 : 0;
  let textLines = (c.message ? 2 : 0) + (c.footer ? 1 : 0);
  while (textLines > 0 && header + need + textLines * 10 + 6 > PH) textLines--;
  if (header + need > PH) header = 0;
  const textH = textLines ? textLines * 10 + 6 : 0, qrH = PH - header - textH;
  ctx.fillStyle = t.bg; ctx.fillRect(0, 0, PW, PH);
  if (header) {
    ctx.fillStyle = t.header; ctx.fillRect(0, 0, PW, header);
    ctx.font = MSG_FONTS[1][0];
    if (ctx.measureText(c.title).width <= PW - 4) { ctx.fillStyle = t.headerText; ctx.fillText(c.title, (PW - ctx.measureText(c.title).width) / 2, (header + 12) / 2 + 1); }
    else smallText(ctx, c.title, 2, (header - 8) / 2, PW - 4, 1, t.headerText);
  }
  ctx.fillStyle = '#fff'; ctx.fillRect(0, header, PW, qrH);
  const size = Math.min(PW, qrH);
  drawQrPlaceholder(ctx, c.qr, (PW - size) / 2, header + (qrH - size) / 2, size, 1);
  if (textLines) {
    const footerLines = c.footer && textLines > (c.message ? 2 : 0) ? 1 : 0;
    const y = smallText(ctx, c.message, 2, header + qrH + 3, PW - 4, textLines - footerLines, t.text);
    smallText(ctx, c.footer, 2, y, PW - 4, footerLines, t.muted);
  }
}

function StandPreview({ content, logo }) {
  const ref = useRef(null);
  useEffect(() => {
    const ctx = ref.current?.getContext('2d');
    if (!ctx) return;
    const t = THEMES[content.theme] || THEMES.brand;
    const clean = (s) => (s || '').replace(/[^\x20-\x7E\n]/g, '?');
    ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.textBaseline = 'alphabetic';
    const c = { ...content, title: clean(content.title), message: clean(content.message), footer: clean(content.footer) };
    if (content.qr && content.layout === 'qr_portrait') return drawQrPortrait(ctx, c, t);
    if (content.qr && (content.layout === 'qr_side' || content.qr.length > QR_INLINE_MAX)) return drawQrSide(ctx, c, t, logo);
    ctx.fillStyle = t.bg; ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = 'alphabetic';
    let top = 0, bottom = H;
    const title = clean(content.title), footer = clean(content.footer), message = clean(content.message);
    if (title) {
      ctx.fillStyle = t.header; ctx.fillRect(0, 0, W, 24);
      ctx.font = MSG_FONTS[1][0]; ctx.fillStyle = t.headerText;
      let s = title; while (ctx.measureText(s).width > W - 8 && s.length > 1) s = s.slice(0, -1);
      ctx.fillText(s, (W - ctx.measureText(s).width) / 2, 17);
      top = 24;
    }
    if (footer) {
      bottom = H - 13;
      ctx.fillStyle = t.muted; ctx.fillRect(6, bottom, W - 12, 1);
      ctx.font = MSG_FONTS[2][0];
      const s = footer.slice(0, Math.floor(W / 6));
      ctx.fillText(s, (W - s.length * 6) / 2, bottom + 10);
    }
    const bodyY = top + 3, bodyH = bottom - bodyY - 3;
    let textX = 6, textW = W - 12;
    if (content.qr) {
      const size = Math.min(bodyH, 84), qx = W - size - 4;
      drawQrPlaceholder(ctx, content.qr, qx, bodyY + (bodyH - size) / 2, size);
      textW = qx - textX - 4;
    } else if (content.show_logo && logo) {
      ctx.drawImage(logo, 120, 112, 800, 800, 6, bodyY + (bodyH - 40) / 2, 40, 40);
      textX = 52; textW = W - textX - 6;
    }
    if (message) {
      for (const [font, lh, asc] of MSG_FONTS) {
        ctx.font = font;
        const maxLines = Math.min(12, Math.floor(bodyH / lh));
        if (maxLines < 1) continue;
        let lines = wrap(ctx, message, textW, maxLines);
        if (!lines && font !== MSG_FONTS[2][0]) continue;
        lines = lines || wrap(ctx, message, textW, 99).slice(0, maxLines);
        const y0 = bodyY + (bodyH - lines.length * lh) / 2;
        ctx.fillStyle = t.text;
        lines.forEach((l, i) => ctx.fillText(l, textX + (textW - ctx.measureText(l).width) / 2, y0 + i * lh + asc));
        break;
      }
    }
  }, [content, logo]);
  const portrait = content.qr && content.layout === 'qr_portrait';
  const cw = portrait ? 128 : W, ch = portrait ? 160 : H;
  return (
    <div style={{ display: 'inline-block', padding: 10, background: '#1f2937', borderRadius: 12, boxShadow: '0 4px 14px rgba(0,0,0,0.25)' }}>
      <canvas
        ref={ref}
        width={cw * SCALE}
        height={ch * SCALE}
        style={{ display: 'block', width: cw * SCALE, height: ch * SCALE, maxWidth: '100%', borderRadius: 2, filter: `brightness(${0.45 + (content.brightness || 100) * 0.0055})` }}
      />
    </div>
  );
}

// ─── Page ──────────────────────────────────────────────────────────────────────
export default function DynamicStands() {
  const [stands, setStands] = useState([]);
  const [limits, setLimits] = useState(DEFAULT_LIMITS);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(null);
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState(null);
  const [logo, setLogo] = useState(null);
  const [, setTick] = useState(0);

  useEffect(() => {
    const img = new Image();
    img.onload = () => setLogo(img);
    img.src = '/flapmainlogo.png';
  }, []);

  const load = useCallback(async () => {
    try {
      const r = await fetch(API, { headers: authHeaders() }).then((x) => x.json());
      setStands(r.stands || []);
      if (r.limits) setLimits(r.limits);
      setSelected((s) => s || r.stands?.[0]?.device_id || null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const socket = io(API_BASE_URL.replace(/\/api$/, ''), socketOptions());
    socket.on('stand_status', (st) => setStands((list) => list.map((s) => (s.device_id === st.device_id ? { ...s, ...st } : s))));
    const poll = setInterval(load, 15000);
    const tick = setInterval(() => setTick((t) => t + 1), 5000);
    return () => { socket.disconnect(); clearInterval(poll); clearInterval(tick); };
  }, [load]);

  const current = stands.find((s) => s.device_id === selected);

  // Load the stand's saved content into the editor when another stand is picked
  useEffect(() => {
    setDraft(current ? { ...current.content } : null);
    setMsg(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, current?.device_id]);

  const set = (k, v) => setDraft((d) => ({ ...d, [k]: v }));
  const dirty = current && draft && JSON.stringify(current.content) !== JSON.stringify(draft);

  const publish = async () => {
    setSaving(true);
    setMsg(null);
    try {
      const res = await fetch(`${API}/${encodeURIComponent(current.device_id)}`, {
        method: 'PUT',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ content: draft }),
      });
      const body = await res.json().catch(() => ({}));
      setMsg({ ok: res.ok, text: body.message || (res.ok ? 'Published' : `Failed (HTTP ${res.status})`) });
      if (body.stand) {
        setStands((list) => list.map((s) => (s.device_id === body.stand.device_id ? body.stand : s)));
        setDraft({ ...body.stand.content });
      }
    } finally {
      setSaving(false);
    }
  };

  const field = (key, label, multiline = false) => (
    <div className="flex flex-col gap-1">
      <label className="text-sm text-muted flex justify-between">
        <span>{label}</span>
        <span style={{ opacity: 0.7 }}>{(draft[key] || '').length}/{limits[key]}</span>
      </label>
      {multiline ? (
        <textarea className="form-input" rows={3} maxLength={limits[key]} value={draft[key] || ''} onChange={(e) => set(key, e.target.value)} />
      ) : (
        <input className="form-input" maxLength={limits[key]} value={draft[key] || ''} onChange={(e) => set(key, e.target.value)} />
      )}
      {NON_ASCII.test(draft[key] || '') && key !== 'qr' && (
        <span className="text-xs" style={{ color: '#b45309' }}>The stand's fonts are English letters only; other characters show as "?".</span>
      )}
    </div>
  );

  const syncBadge = (s) => {
    if (!s.online) return <span className="text-xs flex items-center gap-1" style={{ color: 'var(--status-error)' }}><WifiOff size={13} /> Offline · {timeAgo(s.last_poll)}</span>;
    if (s.shown_version === s.version) return <span className="text-xs flex items-center gap-1" style={{ color: 'var(--status-success)' }}><CheckCircle2 size={13} /> Showing latest</span>;
    return <span className="text-xs flex items-center gap-1" style={{ color: 'var(--action-primary)' }}><Clock size={13} /> Updating…</span>;
  };

  return (
    <div className="flex flex-col gap-6 flex-1 h-full relative animate-slide-up">
      <header className="responsive-page-header">
        <div>
          <h1 className="text-main" style={{ fontSize: '1.75rem', fontWeight: 600, letterSpacing: '-0.02em', margin: 0 }}>Dynamic Stands</h1>
          <p className="text-muted text-sm mt-1">Change what each stand's screen shows. Stands pick up changes within a few seconds.</p>
        </div>
        <button onClick={load} className="btn btn-secondary"><RefreshCw size={16} /></button>
      </header>

      {loading ? <div className="text-muted text-sm">Loading…</div> : stands.length === 0 ? (
        <div className="card card-body text-muted text-sm" style={{ borderStyle: 'dashed' }}>
          No stands yet. Add one on <b>Hardware &amp; Devices</b> with device type <code>dynamic_stand</code>, activate it,
          then flash <code>hardwarecode/flap_dynamic_stand</code> with its device ID and key.
        </div>
      ) : (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 20, alignItems: 'flex-start' }}>
          <div className="flex flex-col gap-3" style={{ flex: '1 1 220px', maxWidth: 320, minWidth: 0 }}>
            {stands.map((s) => (
              <div
                key={s.device_id}
                className="premium-card card-body flex flex-col gap-1"
                onClick={() => setSelected(s.device_id)}
                style={{ cursor: 'pointer', border: selected === s.device_id ? '1px solid var(--action-primary)' : undefined }}
              >
                <div className="flex items-center gap-2">
                  <MonitorSmartphone size={16} />
                  <span className="font-semibold text-main">{s.name}</span>
                  {s.online && <Wifi size={13} style={{ color: 'var(--status-success)', marginLeft: 'auto' }} />}
                </div>
                <div className="text-xs text-muted">{s.location || s.device_id}</div>
                {syncBadge(s)}
                {!s.active && <span className="text-xs" style={{ color: 'var(--status-error)' }}>Not active: activate it on Hardware &amp; Devices</span>}
              </div>
            ))}
          </div>

          {current && draft && (
            <div className="card card-body flex flex-col gap-4" style={{ flex: '3 1 420px', minWidth: 0 }}>
              <div className="flex justify-between items-center gap-2" style={{ flexWrap: 'wrap' }}>
                <h3 className="font-semibold text-main m-0">{current.name}</h3>
                <span className="text-xs text-muted">
                  Version {current.version}{current.updated_by ? ` · by ${current.updated_by}` : ''}{current.updated_at ? ` · ${timeAgo(current.updated_at)}` : ''}
                </span>
              </div>

              <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', alignItems: 'flex-start' }}>
                <div className="flex flex-col gap-3" style={{ flex: '1 1 280px', minWidth: 0 }}>
                  <div className="flex flex-col gap-1">
                    <label className="text-sm text-muted">Theme</label>
                    <select className="form-input form-select" value={draft.theme} onChange={(e) => set('theme', e.target.value)}>
                      {Object.entries(THEMES).map(([k, t]) => <option key={k} value={k}>{t.label}</option>)}
                    </select>
                  </div>
                  <div className="flex flex-col gap-1">
                    <label className="text-sm text-muted">Layout</label>
                    <select className="form-input form-select" value={draft.layout || 'standard'} onChange={(e) => set('layout', e.target.value)}>
                      {Object.entries(LAYOUTS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>
                    {(draft.layout || 'standard') !== 'standard' && !draft.qr && (
                      <span className="text-xs" style={{ color: '#b45309' }}>Payment layouts need a QR code; without one the standard layout is shown.</span>
                    )}
                    {draft.layout === 'qr_portrait' && (
                      <span className="text-xs text-muted">Mount the stand upright (portrait). Needs stand firmware 1.2.0+.</span>
                    )}
                  </div>
                  {field('title', 'Title (top bar, empty = no bar)')}
                  {field('message', 'Message', true)}
                  {field('footer', 'Footer (small line at the bottom)')}
                  {field('qr', 'QR code (link, text or payment QR; empty = no QR)')}
                  {(draft.qr || '').length > QR_INLINE_MAX && (draft.layout || 'standard') === 'standard' && (
                    <span className="text-xs text-muted" style={{ marginTop: -8 }}>
                      Over {QR_INLINE_MAX} characters: the standard layout switches to the big QR + side panel. Needs stand firmware 1.2.0+.
                    </span>
                  )}
                  <label className="text-sm flex items-center gap-2" style={{ opacity: draft.qr ? 0.5 : 1 }}>
                    <input type="checkbox" checked={!!draft.show_logo} disabled={!!draft.qr} onChange={(e) => set('show_logo', e.target.checked)} />
                    Show Flap logo {draft.qr ? '(hidden while a QR code is shown)' : ''}
                  </label>
                  <div className="flex flex-col gap-1">
                    <label className="text-sm text-muted">Brightness: {draft.brightness}%</label>
                    <input type="range" min={10} max={100} step={5} value={draft.brightness} onChange={(e) => set('brightness', Number(e.target.value))} />
                  </div>
                </div>

                <div className="flex flex-col gap-2 items-center" style={{ flex: '0 0 auto' }}>
                  <StandPreview content={draft} logo={logo} />
                  <span className="text-xs text-muted">Preview{draft.qr ? ' · the real QR code is drawn by the stand' : ''}</span>
                </div>
              </div>

              <div className="flex items-center gap-3" style={{ flexWrap: 'wrap' }}>
                <button className="btn btn-primary" disabled={saving || !dirty} onClick={publish}>
                  <Send size={15} /> {saving ? 'Publishing…' : 'Publish to stand'}
                </button>
                {dirty && <button className="btn btn-secondary" onClick={() => setDraft({ ...current.content })}>Discard changes</button>}
                {msg && <span className="text-sm" style={{ color: msg.ok ? 'var(--status-success)' : 'var(--status-error)' }}>{msg.text}</span>}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
