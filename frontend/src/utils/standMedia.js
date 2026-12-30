// Browser-side video / GIF -> FMJ1 (Flap MJPEG v1) encoder and preview decoder
// Format (little-endian):
//   [0..3]  'FMJ1'
//   [4..5]  uint16 width
//   [6..7]  uint16 height
//   [8..9]  uint16 fps
//   [10..11] uint16 frameCount
//   Then `frameCount` entries of: uint32 frameLen + JPEG bytes

const FMJ_MAX_BYTES = 900 * 1024;

function canvasToJpegBytes(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      async (blob) => {
        if (!blob) return reject(new Error('Could not encode JPEG frame'));
        resolve(new Uint8Array(await blob.arrayBuffer()));
      },
      'image/jpeg',
      quality
    );
  });
}

function drawAspectFit(ctx, src, sw, sh, dw, dh) {
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, dw, dh);
  if (!sw || !sh) return;
  const scale = Math.min(dw / sw, dh / sh);
  const w = Math.round(sw * scale);
  const h = Math.round(sh * scale);
  const x = Math.floor((dw - w) / 2);
  const y = Math.floor((dh - h) / 2);
  ctx.drawImage(src, x, y, w, h);
}

function packFmj(frames, width, height, fps) {
  let total = 12;
  for (const f of frames) total += 4 + f.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out[0] = 0x46; out[1] = 0x4d; out[2] = 0x4a; out[3] = 0x31; // 'FMJ1'
  dv.setUint16(4, width, true);
  dv.setUint16(6, height, true);
  dv.setUint16(8, fps, true);
  dv.setUint16(10, frames.length, true);
  let off = 12;
  for (const f of frames) {
    dv.setUint32(off, f.length, true);
    off += 4;
    out.set(f, off);
    off += f.length;
  }
  return out;
}

async function decodeGifFrames(file, width, height, fps, maxSeconds, quality, onProgress) {
  if (!('ImageDecoder' in window)) {
    throw new Error('GIF frame decoding requires Chrome or Edge; or upload an MP4 / WebM video.');
  }
  const decoder = new ImageDecoder({ data: await file.arrayBuffer(), type: 'image/gif' });
  await decoder.tracks.ready;
  const totalSrcFrames = decoder.tracks.selectedTrack?.frameCount || 1;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  // Walk source frames and resample onto target `fps` timeline
  const stepMs = 1000 / fps;
  const maxMs = maxSeconds * 1000;
  let elapsedMs = 0;
  let nextSampleMs = 0;
  const outFrames = [];
  let totalBytes = 12;

  for (let i = 0; i < totalSrcFrames && elapsedMs <= maxMs; i++) {
    const res = await decoder.decode({ frameIndex: i });
    const img = res.image;
    const durMs = Math.max(20, (img.duration || 100000) / 1000);
    while (nextSampleMs <= elapsedMs + durMs * 0.5 && nextSampleMs <= maxMs) {
      drawAspectFit(ctx, img, img.displayWidth || img.codedWidth, img.displayHeight || img.codedHeight, width, height);
      const jpg = await canvasToJpegBytes(canvas, quality);
      if (totalBytes + 4 + jpg.length > FMJ_MAX_BYTES) {
        img.close();
        decoder.close();
        return outFrames;
      }
      outFrames.push(jpg);
      totalBytes += 4 + jpg.length;
      nextSampleMs += stepMs;
      onProgress?.(outFrames.length, Math.min(totalSrcFrames, fps * maxSeconds));
    }
    elapsedMs += durMs;
    img.close();
  }
  decoder.close();
  return outFrames;
}

async function decodeVideoFrames(file, width, height, fps, maxSeconds, quality, onProgress) {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = url;

  try {
    await new Promise((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(new Error('Could not read that video file'));
    });

    const duration = Number.isFinite(video.duration) && video.duration > 0 ? Math.min(video.duration, maxSeconds) : maxSeconds;
    const targetCount = Math.max(1, Math.min(fps * maxSeconds, Math.floor(duration * fps)));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');

    const frames = [];
    let totalBytes = 12;

    for (let i = 0; i < targetCount; i++) {
      const t = Math.min(duration - 0.01, i / fps);
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        video.onseeked = () => { clearTimeout(timer); resolve(); };
        video.currentTime = Math.max(0, t);
      });
      drawAspectFit(ctx, video, video.videoWidth, video.videoHeight, width, height);
      const jpg = await canvasToJpegBytes(canvas, quality);
      if (totalBytes + 4 + jpg.length > FMJ_MAX_BYTES) break;
      frames.push(jpg);
      totalBytes += 4 + jpg.length;
      onProgress?.(i + 1, targetCount);
    }
    return frames;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function encodeMediaToFmj(file, opts = {}) {
  const width = opts.width || 240;
  const height = opts.height || 160;
  const fps = opts.fps || 8;
  const maxSeconds = opts.maxSeconds || 6;
  const quality = opts.quality || 0.62;
  const isGif = file.type === 'image/gif' || /\.gif$/i.test(file.name);

  let frames = isGif
    ? await decodeGifFrames(file, width, height, fps, maxSeconds, quality, opts.onProgress)
    : await decodeVideoFrames(file, width, height, fps, maxSeconds, quality, opts.onProgress);

  if (!frames.length) throw new Error('No frames could be extracted from that file');
  // Safety trim if somehow over budget
  while (frames.length > 1 && packFmj(frames, width, height, fps).length > FMJ_MAX_BYTES) {
    frames.pop();
  }
  const buffer = packFmj(frames, width, height, fps);
  return { buffer, width, height, fps, frameCount: frames.length };
}

export function decodeFmjForPreview(base64) {
  if (!base64) return null;
  const bin = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  if (bin.length < 16 || String.fromCharCode(bin[0], bin[1], bin[2], bin[3]) !== 'FMJ1') return null;
  const dv = new DataView(bin.buffer);
  const w = dv.getUint16(4, true);
  const h = dv.getUint16(6, true);
  const fps = dv.getUint16(8, true) || 8;
  const frames = dv.getUint16(10, true);
  const urls = [];
  let off = 12;
  for (let i = 0; i < frames && off + 4 <= bin.length; i++) {
    const len = dv.getUint32(off, true);
    off += 4;
    if (off + len > bin.length) break;
    urls.push(URL.createObjectURL(new Blob([bin.subarray(off, off + len)], { type: 'image/jpeg' })));
    off += len;
  }
  const images = urls.map((u) => {
    const img = new Image();
    img.src = u;
    return img;
  });
  return {
    w, h, fps, frameCount: images.length, images,
    revoke: () => urls.forEach((u) => URL.revokeObjectURL(u)),
  };
}
