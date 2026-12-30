import React, { useState, useEffect, useCallback, useRef } from 'react';
import { io } from 'socket.io-client';
import { MonitorSmartphone, RefreshCw, Wifi, WifiOff, Send, CheckCircle2, Clock, ImagePlus, Trash2, Film } from 'lucide-react';
import { API_BASE_URL, authHeaders, socketOptions } from '../config';
import { encodeMediaToFmj, decodeFmjForPreview } from '../utils/standMedia';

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
  media_full: 'Promo Video / GIF: fullscreen (3.5")',
  media_qr: 'Promo Video / GIF + Payment QR (3.5")',
};
const NON_ASCII = /[^\x20-\x7E\n]/;
const LOGO_MAX = 48; // business logo: up to 48x48, RGB565 + alpha (stand firmware 1.3.0+)

// ─── Business logo + widgets (mirror drawBrandLogo() / drawWidgets() in the firmware) ──────
// logos = { flap: <img of flapmainlogo.png>, biz: { canvas, w, h } | null }
function fitLogo(logos, boxW, boxH) {
  let w = logos.biz ? logos.biz.w : 40, h = logos.biz ? logos.biz.h : 40;
  if (w > boxW) { h = Math.floor((h * boxW) / w); w = boxW; }
  if (h > boxH) { w = Math.floor((w * boxH) / h); h = boxH; }
  return [w, h];
}
function drawBrandLogo(ctx, logos, x, y, boxW, boxH) {
  const [w, h] = fitLogo(logos, boxW, boxH);
  if (w < 4 || h < 4) return 0;
  const ox = x + (boxW - w) / 2, oy = y + (boxH - h) / 2;
  if (logos.biz) {
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(logos.biz.canvas, 0, 0, logos.biz.w, logos.biz.h, ox, oy, w, h);
    ctx.imageSmoothingEnabled = true;
  } else if (logos.flap) {
    ctx.drawImage(logos.flap, 120, 112, 800, 800, ox, oy, w, h);
  }
  return h;
}
const nepalNow = () => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kathmandu', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short', day: 'numeric', month: 'short' })
    .formatToParts(new Date()).map((p) => [p.type, p.value]));
  return { clock: `${parts.hour}:${parts.minute}`, long: `${parts.weekday} ${parts.day} ${parts.month}`, short: `${parts.day} ${parts.month}` };
};
const widgetLinesFor = (c, w) => {
  const clock = (c.widgets || []).includes('clock'), date = (c.widgets || []).includes('date');
  if (!clock && !date) return 0;
  return clock && date && w < 17 * 6 ? 2 : 1;
};
function drawWidgets(ctx, c, x, y, w, lines, color, center = true) {
  if (!lines) return;
  const clock = (c.widgets || []).includes('clock'), date = (c.widgets || []).includes('date');
  const now = nepalNow(), d = w >= 60 ? now.long : now.short;
  const rows = lines === 2 ? [now.clock, d] : [[clock && now.clock, date && d].filter(Boolean).join('  ')];
  ctx.font = MSG_FONTS[2][0]; ctx.fillStyle = color;
  rows.forEach((r, i) => ctx.fillText(r, center ? x + (w - ctx.measureText(r).width) / 2 : x + w - ctx.measureText(r).width, y + i * 10 + 8));
}

// Resize an image to fit 48x48 and convert it to RGB565 (little-endian) + 8-bit alpha, base64
async function imageToStandLogo(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = fail; i.src = url; });
    const scale = Math.min(1, LOGO_MAX / Math.max(img.width, img.height));
    const w = Math.max(8, Math.round(img.width * scale)), h = Math.max(8, Math.round(img.height * scale));
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const cx = cv.getContext('2d'); cx.drawImage(img, 0, 0, w, h);
    const px = cx.getImageData(0, 0, w, h).data;
    const rgb = new Uint8Array(w * h * 2), alpha = new Uint8Array(w * h);
    let transparent = false;
    for (let i = 0; i < w * h; i++) {
      const v = ((px[i * 4] & 0xf8) << 8) | ((px[i * 4 + 1] & 0xfc) << 3) | (px[i * 4 + 2] >> 3);
      rgb[i * 2] = v & 0xff; rgb[i * 2 + 1] = v >> 8;
      alpha[i] = px[i * 4 + 3];
      if (alpha[i] < 255) transparent = true;
    }
    const b64 = (a) => btoa(Array.from(a, (x) => String.fromCharCode(x)).join(''));
    return { w, h, rgb565: b64(rgb), alpha: transparent ? b64(alpha) : undefined };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Server logo { w, h, rgb565, alpha } -> canvas for the preview
function standLogoToCanvas(l) {
  const rgb = Uint8Array.from(atob(l.rgb565), (c) => c.charCodeAt(0));
  const alpha = l.alpha ? Uint8Array.from(atob(l.alpha), (c) => c.charCodeAt(0)) : null;
  const cv = document.createElement('canvas'); cv.width = l.w; cv.height = l.h;
  const cx = cv.getContext('2d'), img = cx.createImageData(l.w, l.h);
  for (let i = 0; i < l.w * l.h; i++) {
    const v = rgb[i * 2] | (rgb[i * 2 + 1] << 8);
    img.data[i * 4] = (v >> 11) << 3; img.data[i * 4 + 1] = ((v >> 5) & 63) << 2; img.data[i * 4 + 2] = (v & 31) << 3;
    img.data[i * 4 + 3] = alpha ? alpha[i] : 255;
  }
  cx.putImageData(img, 0, 0);
  return { canvas: cv, w: l.w, h: l.h };
}

const timeAgo = (d) => {
  if (!d) return 'never';
  const s = Math.floor((Date.now() - new Date(d).getTime()) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(d).toLocaleString();
};

// ─── Preview: mirrors renderContent() in flap_dynamic_stand (1.8") & flap_dynamic_stand_3.5 (3.5") ───
const W = 160, H = 128, SCALE = 2;
// [css font, line height, ascent]: FreeSansBold12pt, FreeSansBold9pt, built-in 6x8
const MSG_FONTS = [['bold 16px Arial, Helvetica, sans-serif', 22, 17], ['bold 12px Arial, Helvetica, sans-serif', 17, 13], ['8px monospace', 10, 8]];

// 3.5" (480x320 / 320x480) font table mirroring MESSAGE_FONTS in flap_dynamic_stand_3.5.ino
const MSG_FONTS_35 = [
  ['bold 32px Arial, Helvetica, sans-serif', 46, 34],
  ['bold 24px Arial, Helvetica, sans-serif', 36, 26],
  ['bold 16px Arial, Helvetica, sans-serif', 26, 19],
  ['bold 12px Arial, Helvetica, sans-serif', 20, 14],
  ['13px Arial, Helvetica, sans-serif', 16, 12],
  ['8px monospace', 10, 8],
];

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
function drawQrSide(ctx, c, t, logos) {
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H); // white screen = quiet zone
  const n = qrModules(c.qr), qrW = n * Math.max(2, Math.min(Math.floor((H - 4) / n), Math.floor((W - 12 - 56) / n)));
  drawQrPlaceholder(ctx, c.qr, 4, (H - qrW) / 2, qrW, 0);
  const colX = 4 + qrW + 5, colW = W - colX - 3;
  let y = 6;
  if (c.show_logo && colW >= 24) {
    const [, lh] = fitLogo(logos, colW, 48);
    if (drawBrandLogo(ctx, logos, colX, y, colW, lh)) y += lh + 6;
  }
  ctx.fillStyle = t.header; ctx.fillRect(colX, y, colW, 2); y += 6;
  y = smallText(ctx, c.title, colX, y, colW, 3, titleOnWhite(t));
  if (c.title) y += 4;
  const wLines = widgetLinesFor(c, colW), footerLines = c.footer ? 2 : 0, bottomY = H - 3 - wLines * 10;
  y = smallText(ctx, c.message, colX, y, colW, Math.floor((bottomY - footerLines * 10 - y) / 10), '#181c18');
  smallText(ctx, c.footer, colX, bottomY - footerLines * 10, colW, footerLines, '#686868');
  drawWidgets(ctx, c, colX, bottomY, colW, wLines, titleOnWhite(t));
}

// Layout qr_portrait (128x160): title bar, big QR on white, message / footer below
function drawQrPortrait(ctx, c, t) {
  const PW = 128, PH = 160, need = (qrModules(c.qr) + 2) * 2;
  let header = c.title ? 22 : 0;
  const wLines = widgetLinesFor(c, PW - 4) ? 1 : 0;
  let textLines = (c.message ? 2 : 0) + wLines + (c.footer ? 1 : 0);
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
    let left = textLines;
    const msgLines = Math.min(left, c.message ? 2 : 0); left -= msgLines;
    const wl = Math.min(left, wLines); left -= wl;
    const footerLines = Math.min(left, c.footer ? 1 : 0);
    let y = smallText(ctx, c.message, 2, header + qrH + 3, PW - 4, msgLines, t.text);
    if (wl) { drawWidgets(ctx, c, 2, y, PW - 4, 1, t.text); y += 10; }
    smallText(ctx, c.footer, 2, y, PW - 4, footerLines, t.muted);
  }
}

function drawWidgets35(ctx, c, x, y, w, lines, color, center = true) {
  if (!lines) return;
  const clock = (c.widgets || []).includes('clock'), date = (c.widgets || []).includes('date');
  const now = nepalNow(), d = w >= 96 ? now.long : now.short;
  const rows = lines === 2 ? [now.clock, d] : [[clock && now.clock, date && d].filter(Boolean).join('  ')];
  ctx.font = MSG_FONTS_35[4][0]; ctx.fillStyle = color;
  rows.forEach((r, i) => ctx.fillText(r, center ? x + (w - ctx.measureText(r).width) / 2 : x + w - ctx.measureText(r).width, y + i * 18 + 13));
}

function drawFontText(ctx, text, x, y, w, maxLines, color, fontSpec, center = true) {
  if (!text || maxLines < 1) return y;
  const [font, lh, asc] = fontSpec;
  ctx.font = font;
  const lines = (wrap(ctx, text, w, 99) || []).slice(0, maxLines);
  ctx.fillStyle = color;
  lines.forEach((l, i) => ctx.fillText(l, center ? x + (w - ctx.measureText(l).width) / 2 : x, y + i * lh + asc));
  return y + lines.length * lh;
}

function drawTitle35(ctx, title, x, y, w, h, color) {
  const titleFonts = [MSG_FONTS_35[1], MSG_FONTS_35[2], MSG_FONTS_35[3], MSG_FONTS_35[4]];
  for (const [font, lh, asc] of titleFonts) {
    ctx.font = font;
    if (ctx.measureText(title).width <= w && lh <= h + 4) {
      ctx.fillStyle = color;
      ctx.fillText(title, x + (w - ctx.measureText(title).width) / 2, y + (h - lh) / 2 + asc);
      return;
    }
  }
  drawFontText(ctx, title, x, y + (h - 16) / 2, w, 1, color, MSG_FONTS_35[4]);
}

function drawQrSide35(ctx, c, t, logos) {
  const W35 = 480, H35 = 320;
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W35, H35);
  const n = qrModules(c.qr), qrW = n * Math.max(2, Math.min(Math.floor((H35 - 16) / n), Math.floor((W35 - 28 - 156) / n)));
  drawQrPlaceholder(ctx, c.qr, 12, (H35 - qrW) / 2, qrW, 0);
  const colX = 12 + qrW + 12, colW = W35 - colX - 10;
  let y = 12;
  if (c.show_logo && colW >= 48) {
    const [, lh] = fitLogo35(logos, Math.min(colW, 96), 72);
    if (drawBrandLogo35(ctx, logos, colX, y, colW, lh)) y += lh + 10;
  }
  ctx.fillStyle = t.header; ctx.fillRect(colX, y, colW, 3); y += 10;
  if (c.title) { y = drawFontText(ctx, c.title, colX, y, colW, 3, titleOnWhite(t), MSG_FONTS_35[2]); y += 8; }
  const clock = (c.widgets || []).includes('clock'), date = (c.widgets || []).includes('date');
  const wLines = (!clock && !date) ? 0 : (clock && date && colW < 146 ? 2 : 1);
  const footerH = c.footer ? 36 : 0;
  const bottomY = H35 - 10 - wLines * 18;
  const msgAvail = bottomY - footerH - y - 4;
  const msgF = msgAvail >= 60 ? MSG_FONTS_35[3] : MSG_FONTS_35[4];
  drawFontText(ctx, c.message, colX, y, colW, Math.max(0, Math.floor(msgAvail / msgF[1])), '#181c18', msgF);
  if (c.footer) drawFontText(ctx, c.footer, colX, bottomY - footerH + 2, colW, 2, '#686868', MSG_FONTS_35[4]);
  drawWidgets35(ctx, c, colX, bottomY, colW, wLines, titleOnWhite(t));
}

function drawQrPortrait35(ctx, c, t) {
  const PW = 320, PH = 480, need = (qrModules(c.qr) + 2) * 2;
  let headerH = c.title ? 52 : 0;
  const clock = (c.widgets || []).includes('clock'), date = (c.widgets || []).includes('date');
  let wLines = (clock || date) ? 1 : 0;
  const msgF = MSG_FONTS_35[3], ftrF = MSG_FONTS_35[4];
  let msgLines = c.message ? 3 : 0;
  let ftrLines = c.footer ? 1 : 0;
  const calcH = () => (msgLines ? msgLines * msgF[1] + 6 : 0) + (wLines ? 22 : 0) + (ftrLines ? ftrF[1] + 4 : 0) + 12;
  let textH = calcH();
  while (msgLines > 0 && headerH + need + textH > PH) { msgLines--; textH = calcH(); }
  if (headerH + need + textH > PH) { ftrLines = 0; wLines = 0; textH = 0; }
  if (headerH + need > PH) headerH = 0;
  const qrH = PH - headerH - textH;
  ctx.fillStyle = t.bg; ctx.fillRect(0, 0, PW, PH);
  if (headerH) { ctx.fillStyle = t.header; ctx.fillRect(0, 0, PW, headerH); drawTitle35(ctx, c.title, 10, 0, PW - 20, headerH, t.headerText); }
  ctx.fillStyle = '#fff'; ctx.fillRect(0, headerH, PW, qrH);
  const size = Math.min(PW - 8, qrH - 8);
  drawQrPlaceholder(ctx, c.qr, (PW - size) / 2, headerH + (qrH - size) / 2, size, 1);
  if (textH > 0) {
    let y = headerH + qrH + 8;
    if (msgLines > 0) { y = drawFontText(ctx, c.message, 10, y, PW - 20, msgLines, t.text, msgF); y += 4; }
    if (wLines > 0) { drawWidgets35(ctx, c, 10, y, PW - 20, 1, t.text); y += 22; }
    if (ftrLines > 0) drawFontText(ctx, c.footer, 10, y, PW - 20, ftrLines, t.muted, ftrF);
  }
}

function fitLogo35(logos, boxW, boxH) {
  const lw = logos.biz ? logos.biz.w : 40, lh = logos.biz ? logos.biz.h : 40;
  let w = boxW, h = Math.floor((lh * boxW) / lw);
  if (h > boxH) { h = boxH; w = Math.floor((lw * boxH) / lh); }
  return [w, h];
}

function drawBrandLogo35(ctx, logos, x, y, boxW, boxH) {
  const [w, h] = fitLogo35(logos, boxW, boxH);
  if (w < 4 || h < 4) return 0;
  const ox = x + (boxW - w) / 2, oy = y + (boxH - h) / 2;
  ctx.imageSmoothingEnabled = false;
  if (logos.biz) ctx.drawImage(logos.biz.canvas, 0, 0, logos.biz.w, logos.biz.h, ox, oy, w, h);
  else if (logos.flap) ctx.drawImage(logos.flap, 120, 112, 800, 800, ox, oy, w, h);
  ctx.imageSmoothingEnabled = true;
  return h;
}

function drawMediaFrameInBox(ctx, img, bx, by, bw, bh) {
  ctx.fillStyle = '#000';
  ctx.fillRect(bx, by, bw, bh);
  if (!img || !img.complete || !img.naturalWidth) return;
  const s = Math.min(bw / img.naturalWidth, bh / img.naturalHeight);
  const dw = Math.round(img.naturalWidth * s);
  const dh = Math.round(img.naturalHeight * s);
  ctx.drawImage(img, bx + Math.floor((bw - dw) / 2), by + Math.floor((bh - dh) / 2), dw, dh);
}

function StandPreview({ content, logos, media, size = '1.8' }) {
  const is35 = size === '3.5';
  const ref = useRef(null);
  const [frameIdx, setFrameIdx] = useState(0);
  const mediaActive = is35 && (content.layout === 'media_full' || content.layout === 'media_qr') && media?.images?.length > 0;

  useEffect(() => {
    setFrameIdx(0);
    if (!mediaActive || media.images.length <= 1) return undefined;
    const ms = Math.max(50, Math.round(1000 / (media.fps || 8)));
    const id = setInterval(() => setFrameIdx((n) => (n + 1) % media.images.length), ms);
    return () => clearInterval(id);
  }, [mediaActive, media]);

  useEffect(() => {
    const ctx = ref.current?.getContext('2d');
    if (!ctx) return;
    const t = THEMES[content.theme] || THEMES.brand;
    const clean = (s) => (s || '').replace(/[^\x20-\x7E\n]/g, '?');
    const c = { ...content, title: clean(content.title), message: clean(content.message), footer: clean(content.footer) };

    if (is35) {
      const W35 = 480, H35 = 320;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.textBaseline = 'alphabetic';

      if (content.layout === 'media_full' && media?.images?.length) {
        drawMediaFrameInBox(ctx, media.images[frameIdx % media.images.length], 0, 0, W35, H35);
        return;
      }
      if (content.layout === 'media_qr' && media?.images?.length) {
        if (!content.qr) {
          drawMediaFrameInBox(ctx, media.images[frameIdx % media.images.length], 0, 0, W35, H35);
          return;
        }
        ctx.fillStyle = t.bg; ctx.fillRect(0, 0, W35, H35);
        let top = 0, bottom = H35;
        if (c.title) {
          ctx.fillStyle = t.header; ctx.fillRect(0, 0, W35, 46);
          drawTitle35(ctx, c.title, 12, 0, W35 - 28, 46, t.headerText);
          top = 46;
        }
        const wl = (content.widgets || []).length > 0;
        if (c.footer || wl) {
          bottom = H35 - 30;
          ctx.fillStyle = t.muted; ctx.fillRect(10, bottom, W35 - 20, 2);
          const both = (content.widgets || []).length === 2;
          const ww = wl ? (both ? 156 : content.widgets[0] === 'date' ? 104 : 52) : 0;
          if (c.footer) {
            ctx.font = MSG_FONTS_35[4][0]; ctx.fillStyle = t.muted;
            const maxW = W35 - 20 - (ww ? ww + 10 : 0);
            let s = c.footer; while (ctx.measureText(s).width > maxW && s.length > 1) s = s.slice(0, -1);
            ctx.fillText(s, ww ? 10 : (W35 - ctx.measureText(s).width) / 2, bottom + 20);
          }
          if (wl && c.footer) drawWidgets35(ctx, content, W35 - 10 - ww, bottom + 6, ww, 1, t.muted, false);
          else if (wl) drawWidgets35(ctx, content, 10, bottom + 6, W35 - 20, 1, t.muted);
        }
        const bodyY = top + 8, bodyH = bottom - bodyY - 8;
        // Left side: looping video/GIF
        const vidW = 248, vidH = Math.min(bodyH, Math.round((vidW * (media.h || 160)) / (media.w || 240)));
        const vidY = bodyY + Math.floor((bodyH - vidH) / 2);
        drawMediaFrameInBox(ctx, media.images[frameIdx % media.images.length], 10, vidY, vidW, vidH);
        // Right side: QR card + short message
        const rx = 268, rw = W35 - rx - 10;
        const msgH = c.message ? 42 : 0;
        const qBox = Math.min(rw, bodyH - msgH - 4);
        ctx.fillStyle = '#fff'; ctx.fillRect(rx, bodyY, rw, qBox + msgH + 4);
        drawQrPlaceholder(ctx, content.qr, rx + Math.floor((rw - qBox) / 2), bodyY + 2, qBox, 2);
        if (c.message) drawFontText(ctx, c.message, rx + 4, bodyY + qBox + 4, rw - 8, 2, '#181c18', MSG_FONTS_35[4]);
        return;
      }

      if (content.qr && content.layout === 'qr_portrait') return drawQrPortrait35(ctx, c, t);
      if (content.qr && (content.layout === 'qr_side' || content.qr.length > QR_INLINE_MAX)) return drawQrSide35(ctx, c, t, logos);
      ctx.fillStyle = t.bg; ctx.fillRect(0, 0, W35, H35);
      let top = 0, bottom = H35;
      if (c.title) {
        ctx.fillStyle = t.header; ctx.fillRect(0, 0, W35, 52);
        drawTitle35(ctx, c.title, 12, 0, W35 - 28, 52, t.headerText);
        top = 52;
      }
      const wl = (content.widgets || []).length > 0;
      if (c.footer || wl) {
        bottom = H35 - 34;
        ctx.fillStyle = t.muted; ctx.fillRect(14, bottom, W35 - 28, 2);
        const both = (content.widgets || []).length === 2;
        const ww = wl ? (both ? 156 : content.widgets[0] === 'date' ? 104 : 52) : 0;
        if (c.footer) {
          ctx.font = MSG_FONTS_35[4][0]; ctx.fillStyle = t.muted;
          const maxW = W35 - 28 - (ww ? ww + 12 : 0);
          let s = c.footer; while (ctx.measureText(s).width > maxW && s.length > 1) s = s.slice(0, -1);
          ctx.fillText(s, ww ? 14 : (W35 - ctx.measureText(s).width) / 2, bottom + 22);
        }
        if (wl && c.footer) drawWidgets35(ctx, content, W35 - 14 - ww, bottom + 8, ww, 1, t.muted, false);
        else if (wl) drawWidgets35(ctx, content, 14, bottom + 8, W35 - 28, 1, t.muted);
      }
      const bodyY = top + 10, bodyH = bottom - bodyY - 10;
      let textX = 14, textW = W35 - 28;
      if (content.qr) {
        const qSize = Math.min(bodyH, 210), qx = W35 - qSize - 12;
        drawQrPlaceholder(ctx, content.qr, qx, bodyY + (bodyH - qSize) / 2, qSize);
        textW = qx - textX - 10;
      } else if (content.show_logo) {
        const [lw] = fitLogo35(logos, 112, Math.min(bodyH, 112));
        drawBrandLogo35(ctx, logos, 14, bodyY, lw, bodyH);
        textX = 14 + lw + 14; textW = W35 - textX - 14;
      }
      if (c.message) {
        for (let fi = 0; fi < MSG_FONTS_35.length; fi++) {
          const [font, lh, asc] = MSG_FONTS_35[fi];
          ctx.font = font;
          const maxLines = Math.min(16, Math.floor(bodyH / lh));
          if (maxLines < 1) continue;
          let lines = wrap(ctx, c.message, textW, maxLines);
          if (!lines && fi < MSG_FONTS_35.length - 1) continue;
          lines = lines || wrap(ctx, c.message, textW, 99).slice(0, maxLines);
          const y0 = bodyY + (bodyH - lines.length * lh) / 2;
          ctx.fillStyle = t.text;
          lines.forEach((l, i) => ctx.fillText(l, textX + (textW - ctx.measureText(l).width) / 2, y0 + i * lh + asc));
          break;
        }
      }
      return;
    }

    ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.textBaseline = 'alphabetic';
    if (content.qr && content.layout === 'qr_portrait') return drawQrPortrait(ctx, c, t);
    if (content.qr && (content.layout === 'qr_side' || content.qr.length > QR_INLINE_MAX)) return drawQrSide(ctx, c, t, logos);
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
    const wl = (content.widgets || []).length > 0;
    if (footer || wl) {
      bottom = H - 13;
      ctx.fillStyle = t.muted; ctx.fillRect(6, bottom, W - 12, 1);
      const both = (content.widgets || []).length === 2, ww = wl ? (both ? 17 : content.widgets[0] === 'date' ? 10 : 5) * 6 : 0;
      if (footer) {
        ctx.font = MSG_FONTS[2][0]; ctx.fillStyle = t.muted;
        const s = footer.slice(0, Math.floor((W - 12 - (ww ? ww + 6 : 0)) / 6));
        ctx.fillText(s, ww ? 6 : (W - s.length * 6) / 2, bottom + 10);
      }
      if (wl && footer) drawWidgets(ctx, content, W - 6 - ww, bottom + 2, ww, 1, t.muted, false);
      else if (wl) drawWidgets(ctx, content, 6, bottom + 2, W - 12, 1, t.muted);
    }
    const bodyY = top + 3, bodyH = bottom - bodyY - 3;
    let textX = 6, textW = W - 12;
    if (content.qr) {
      const size = Math.min(bodyH, 84), qx = W - size - 4;
      drawQrPlaceholder(ctx, content.qr, qx, bodyY + (bodyH - size) / 2, size);
      textW = qx - textX - 4;
    } else if (content.show_logo) {
      const [lw] = fitLogo(logos, 48, bodyH);
      drawBrandLogo(ctx, logos, 6, bodyY, lw, bodyH);
      textX = 6 + lw + 6; textW = W - textX - 6;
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
  }, [content, logos, media, frameIdx, is35]);
  const portrait = content.qr && content.layout === 'qr_portrait';
  const cw = is35 ? (portrait ? 320 : 480) : (portrait ? 128 : W);
  const ch = is35 ? (portrait ? 480 : 320) : (portrait ? 160 : H);
  const scale = is35 ? (portrait ? 0.72 : 0.8) : SCALE;
  const dw = Math.round(cw * scale), dh = Math.round(ch * scale);
  return (
    <div style={{ display: 'inline-block', padding: 10, background: '#1f2937', borderRadius: 12, boxShadow: '0 4px 14px rgba(0,0,0,0.25)' }}>
      <canvas
        ref={ref}
        width={is35 ? cw : cw * SCALE}
        height={is35 ? ch : ch * SCALE}
        style={{ display: 'block', width: dw, height: dh, maxWidth: '100%', borderRadius: 2, filter: `brightness(${0.45 + (content.brightness || 100) * 0.0055})` }}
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
  const [bizLogo, setBizLogo] = useState(null);
  const [logoBusy, setLogoBusy] = useState(false);
  const [bizMedia, setBizMedia] = useState(null);
  const [mediaBusy, setMediaBusy] = useState('');
  const [previewSize, setPreviewSize] = useState('1.8');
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

  // Business logo of the selected stand, for the preview
  useEffect(() => {
    let alive = true;
    setBizLogo(null);
    if (!current?.logo?.id) return undefined;
    fetch(`${API}/${encodeURIComponent(current.device_id)}/logo`, { headers: authHeaders() })
      .then((x) => x.json())
      .then((r) => { if (alive && r.logo) setBizLogo(standLogoToCanvas(r.logo)); })
      .catch(() => {});
    return () => { alive = false; };
  }, [current?.device_id, current?.logo?.id]);

  const uploadLogo = async (file) => {
    if (!file) return;
    setLogoBusy(true);
    setMsg(null);
    try {
      const body = await imageToStandLogo(file);
      const res = await fetch(`${API}/${encodeURIComponent(current.device_id)}/logo`, {
        method: 'PUT', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body),
      });
      const r = await res.json().catch(() => ({}));
      setMsg({ ok: res.ok, text: r.message || (res.ok ? 'Logo saved' : `Failed (HTTP ${res.status})`) });
      if (r.stand) setStands((list) => list.map((s) => (s.device_id === r.stand.device_id ? r.stand : s)));
    } catch {
      setMsg({ ok: false, text: 'Could not read that image' });
    } finally {
      setLogoBusy(false);
    }
  };

  const removeLogo = async () => {
    setLogoBusy(true);
    try {
      const res = await fetch(`${API}/${encodeURIComponent(current.device_id)}/logo`, { method: 'DELETE', headers: authHeaders() });
      const r = await res.json().catch(() => ({}));
      setMsg({ ok: res.ok, text: r.message || (res.ok ? 'Logo removed' : `Failed (HTTP ${res.status})`) });
      if (r.stand) setStands((list) => list.map((s) => (s.device_id === r.stand.device_id ? r.stand : s)));
    } finally {
      setLogoBusy(false);
    }
  };

  // Business media (FMJ1 video/GIF) of the selected stand, for the animated preview
  useEffect(() => {
    let alive = true;
    let decoded = null;
    setBizMedia(null);
    if (!current?.media?.id) return undefined;
    fetch(`${API}/${encodeURIComponent(current.device_id)}/media`, { headers: authHeaders() })
      .then((x) => x.json())
      .then((r) => {
        if (!alive || !r.media?.fmj_base64) return;
        decoded = decodeFmjForPreview(r.media.fmj_base64);
        if (decoded) setBizMedia(decoded);
      })
      .catch(() => {});
    return () => { alive = false; decoded?.revoke(); };
  }, [current?.device_id, current?.media?.id]);

  const uploadMedia = async (file) => {
    if (!file) return;
    setMediaBusy('Reading frames…');
    setMsg(null);
    try {
      const fmj = await encodeMediaToFmj(file, {
        width: 240, height: 160, fps: 8, maxSeconds: 6,
        onProgress: (done, total) => setMediaBusy(`Encoding ${done}/${total}…`),
      });
      setMediaBusy('Uploading…');
      const res = await fetch(`${API}/${encodeURIComponent(current.device_id)}/media`, {
        method: 'PUT',
        headers: authHeaders({ 'Content-Type': 'application/octet-stream' }),
        body: fmj.buffer,
      });
      const r = await res.json().catch(() => ({}));
      setMsg({ ok: res.ok, text: r.message || (res.ok ? 'Media saved' : `Failed (HTTP ${res.status})`) });
      if (r.stand) {
        setStands((list) => list.map((s) => (s.device_id === r.stand.device_id ? r.stand : s)));
        setPreviewSize('3.5');
        if (draft && draft.layout !== 'media_full' && draft.layout !== 'media_qr') {
          set('layout', draft.qr ? 'media_qr' : 'media_full');
        }
      }
    } catch (e) {
      setMsg({ ok: false, text: e?.message || 'Could not encode that video or GIF' });
    } finally {
      setMediaBusy('');
    }
  };

  const removeMedia = async () => {
    setMediaBusy('Removing…');
    try {
      const res = await fetch(`${API}/${encodeURIComponent(current.device_id)}/media`, { method: 'DELETE', headers: authHeaders() });
      const r = await res.json().catch(() => ({}));
      setMsg({ ok: res.ok, text: r.message || (res.ok ? 'Media removed' : `Failed (HTTP ${res.status})`) });
      if (r.stand) setStands((list) => list.map((s) => (s.device_id === r.stand.device_id ? r.stand : s)));
    } finally {
      setMediaBusy('');
    }
  };

  // Load the stand's saved content into the editor when another stand is picked
  useEffect(() => {
    setDraft(current ? { ...current.content } : null);
    if (current) setPreviewSize(current.board === 'flap_dynamic_stand_3.5' ? '3.5' : '1.8');
    setMsg(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, current?.device_id]);

  const set = (k, v) => setDraft((d) => ({ ...d, [k]: v }));
  // logo_id comes from the uploaded logo, not from the editor
  const strip = (c) => { const { logo_id: _l, media_id: _m, ...rest } = c || {}; return rest; };
  const dirty = current && draft && JSON.stringify(strip(current.content)) !== JSON.stringify(strip(draft));
  const toggleWidget = (w, on) => set('widgets', ['clock', 'date'].filter((x) => (x === w ? on : (draft.widgets || []).includes(x))));
  const logoHidden = !!draft?.qr && (draft.layout || 'standard') === 'standard' && draft.qr.length <= QR_INLINE_MAX;

  const publish = async () => {
    setSaving(true);
    setMsg(null);
    try {
      const res = await fetch(`${API}/${encodeURIComponent(current.device_id)}`, {
        method: 'PUT',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ content: strip(draft) }),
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
          then flash <code>hardwarecode/flap_dynamic_stand</code> (1.8") or <code>hardwarecode/flap_dynamic_stand_3.5</code> (3.5") with its device ID and key.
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
                  {s.board && (
                    <span className="text-xs" style={{ padding: '1px 6px', borderRadius: 99, background: s.board === 'flap_dynamic_stand_3.5' ? '#eff6ff' : 'var(--bg-app)', color: s.board === 'flap_dynamic_stand_3.5' ? '#2563eb' : 'var(--text-muted)', fontWeight: 600 }}>
                      {s.board === 'flap_dynamic_stand_3.5' ? '3.5"' : '1.8"'}
                    </span>
                  )}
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
                <div className="flex items-center gap-2">
                  <h3 className="font-semibold text-main m-0">{current.name}</h3>
                  {current.board && (
                    <span className="text-xs" style={{ padding: '2px 8px', borderRadius: 99, background: current.board === 'flap_dynamic_stand_3.5' ? '#eff6ff' : 'var(--bg-app)', color: current.board === 'flap_dynamic_stand_3.5' ? '#2563eb' : 'var(--text-muted)', fontWeight: 600 }}>
                      {current.board === 'flap_dynamic_stand_3.5' ? '3.5" TFT (480×320)' : '1.8" TFT (160×128)'}
                    </span>
                  )}
                </div>
                <span className="text-xs text-muted">
                  Version {current.version}{current.firmware ? ` · fw ${current.firmware}` : ''}{current.updated_by ? ` · by ${current.updated_by}` : ''}{current.updated_at ? ` · ${timeAgo(current.updated_at)}` : ''}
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
                    {(draft.layout === 'media_full' || draft.layout === 'media_qr') && !current.media && (
                      <span className="text-xs" style={{ color: '#b45309' }}>Upload a Promo Video / GIF below to play on the 3.5" stand.</span>
                    )}
                    {(draft.layout === 'media_full' || draft.layout === 'media_qr') && current.board && current.board !== 'flap_dynamic_stand_3.5' && (
                      <span className="text-xs" style={{ color: '#b45309' }}>Video / GIF playback requires the 3.5" stand (flap_dynamic_stand_3.5).</span>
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
                  <div className="flex flex-col gap-2">
                    <label className="text-sm flex items-center gap-2" style={{ opacity: logoHidden ? 0.5 : 1 }}>
                      <input type="checkbox" checked={!!draft.show_logo} disabled={logoHidden} onChange={(e) => set('show_logo', e.target.checked)} />
                      Show logo {logoHidden ? '(no room next to a small QR code)' : ''}
                    </label>
                    <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
                      <span className="text-xs text-muted">{current.logo ? `Business logo ${current.logo.w}x${current.logo.h}` : 'Flap logo (no business logo)'}</span>
                      <label className="btn btn-secondary" style={{ cursor: logoBusy ? 'wait' : 'pointer', padding: '4px 10px' }}>
                        <ImagePlus size={14} /> {current.logo ? 'Change logo' : 'Upload logo'}
                        <input type="file" accept="image/*" hidden disabled={logoBusy} onChange={(e) => { uploadLogo(e.target.files?.[0]); e.target.value = ''; }} />
                      </label>
                      {current.logo && (
                        <button className="btn btn-secondary" style={{ padding: '4px 10px' }} disabled={logoBusy} onClick={removeLogo}>
                          <Trash2 size={14} /> Remove
                        </button>
                      )}
                    </div>
                    <span className="text-xs text-muted">Resized to fit {LOGO_MAX}x{LOGO_MAX} px (transparent PNG works best). Saved and sent to the stand right away. Needs stand firmware 1.3.0+.</span>
                  </div>
                  <div className="flex flex-col gap-2" style={{ paddingTop: 6, borderTop: '1px solid var(--border)' }}>
                    <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
                      <span className="text-xs text-muted">
                        {current.media
                          ? `Promo video: ${current.media.w}×${current.media.h} · ${current.media.fps} fps · ${current.media.frames} frames (${Math.round(current.media.bytes / 1024)} KB)`
                          : 'Promo Video / GIF (3.5" stand)'}
                      </span>
                      <label className="btn btn-secondary" style={{ cursor: mediaBusy ? 'wait' : 'pointer', padding: '4px 10px' }}>
                        <Film size={14} /> {mediaBusy || (current.media ? 'Change video/GIF' : 'Upload video/GIF')}
                        <input type="file" accept="video/*,image/gif" hidden disabled={!!mediaBusy} onChange={(e) => { uploadMedia(e.target.files?.[0]); e.target.value = ''; }} />
                      </label>
                      {current.media && (
                        <button className="btn btn-secondary" style={{ padding: '4px 10px' }} disabled={!!mediaBusy} onClick={removeMedia}>
                          <Trash2 size={14} /> Remove
                        </button>
                      )}
                    </div>
                    <span className="text-xs text-muted">MP4, WebM or GIF (auto-encoded up to 6 s @ 8 fps, ≤900 KB) — loops offline on the 3.5" stand.</span>
                  </div>
                  <div className="flex flex-col gap-1">
                    <label className="text-sm text-muted">Live widgets (Nepal time, updated by the stand every minute)</label>
                    <div className="flex items-center gap-4">
                      {['clock', 'date'].map((w) => (
                        <label key={w} className="text-sm flex items-center gap-2">
                          <input type="checkbox" checked={(draft.widgets || []).includes(w)} onChange={(e) => toggleWidget(w, e.target.checked)} />
                          {w === 'clock' ? 'Clock' : 'Date'}
                        </label>
                      ))}
                    </div>
                  </div>
                  <div className="flex flex-col gap-1">
                    <label className="text-sm text-muted">Brightness: {draft.brightness}%</label>
                    <input type="range" min={10} max={100} step={5} value={draft.brightness} onChange={(e) => set('brightness', Number(e.target.value))} />
                    <span className="text-xs text-muted">1.8" stand dims via PWM; 3.5" parallel shield has fixed backlight.</span>
                  </div>
                </div>

                <div className="flex flex-col gap-2 items-center" style={{ flex: '0 0 auto' }}>
                  <div className="flex gap-1" role="tablist" aria-label="Preview screen size">
                    {[{ id: '3.5', label: '3.5" (480×320)' }, { id: '1.8', label: '1.8" (160×128)' }].map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        role="tab"
                        aria-selected={previewSize === m.id}
                        onClick={() => setPreviewSize(m.id)}
                        className={`btn btn-sm ${previewSize === m.id ? 'btn-primary' : 'btn-secondary'}`}
                        style={{ padding: '3px 10px', fontSize: '0.72rem' }}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                  <StandPreview content={draft} logos={{ flap: logo, biz: bizLogo }} media={bizMedia} size={previewSize} />
                  <span className="text-xs text-muted">Preview ({previewSize}"){draft.qr ? ' · the real QR code is drawn by the stand' : ''}</span>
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
