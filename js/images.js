// Image import.
//
// - Large photos are scaled down (longest side 2400 px) and saved as JPEG at 86% quality.
// - Photos that are already a sensible size are kept as they are, but their hidden details
//   (EXIF: GPS location, camera, date; XMP; IPTC; comments; trailing extras) are cut out
//   without touching the picture data, so there is no loss of quality.
// - If a photo relies on its EXIF "orientation" to show the right way up, it is re-drawn
//   upright instead, because removing that tag would leave it sideways.

const MAX_SIDE = 2400;
const KEEP_ORIGINAL_UNDER = 1.5 * 1024 * 1024;

/** Detect the real type from the first bytes (file.type is often empty or wrong). */
function sniff(b) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return '';
}

// ---------------------------------------------------------------- JPEG
function exifOrientation(b, start, end) {
  // b[start..end) is the APP1 payload, beginning "Exif\0\0".
  const t = start + 6;
  if (end - t < 8) return 1;
  const le = b[t] === 0x49; // "II" little-endian, "MM" big-endian
  const u16 = (o) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
  const u32 = (o) => (le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
    : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0);
  const ifd = t + u32(t + 4);
  if (ifd + 2 > end) return 1;
  const n = u16(ifd);
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > end) break;
    if (u16(e) === 0x0112) return u16(e + 8) || 1;
  }
  return 1;
}
const startsWith = (b, at, str) => [...str].every((c, k) => b[at + k] === c.charCodeAt(0));

/**
 * Returns { bytes, orientation } with metadata segments removed, or null if the JPEG
 * can't be parsed safely (the caller then re-draws it instead).
 */
export function stripJpeg(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  const out = [b.subarray(0, 2)];
  let i = 2, orientation = 1;
  for (;;) {
    if (i + 2 > b.length || b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; } // fill byte
    if (m === 0xd9) { out.push(b.subarray(i, i + 2)); break; } // end of image
    if (i + 4 > b.length) return null;
    const len = (b[i + 2] << 8) | b[i + 3];
    const segEnd = i + 2 + len;
    if (len < 2 || segEnd > b.length) return null;
    const payload = i + 4;
    let keep = true;
    if (m === 0xe1) { // APP1: Exif or XMP
      if (startsWith(b, payload, 'Exif\0\0')) orientation = exifOrientation(b, payload, segEnd);
      keep = false;
    } else if (m === 0xe2) { // APP2: keep the colour profile, drop MPF (extra embedded images)
      keep = startsWith(b, payload, 'ICC_PROFILE');
    } else if (m >= 0xe3 && m <= 0xef && m !== 0xee) { // APP3–APP15 except APP14 (Adobe colour info)
      keep = false;
    } else if (m === 0xfe) { // comment
      keep = false;
    }
    if (keep) out.push(b.subarray(i, segEnd));
    i = segEnd;
    if (m === 0xda) {
      // Start of scan: copy compressed picture data up to the next real marker.
      let j = i;
      while (j + 1 < b.length) {
        if (b[j] === 0xff) {
          const n = b[j + 1];
          if (n !== 0x00 && !(n >= 0xd0 && n <= 0xd7) && n !== 0xff) break;
        }
        j++;
      }
      if (j + 1 >= b.length) return null;
      out.push(b.subarray(i, j));
      i = j;
    }
  }
  // Anything after the end-of-image marker (phone "trailers", motion photos) is dropped.
  const total = out.reduce((n, p) => n + p.length, 0);
  const res = new Uint8Array(total);
  let o = 0;
  for (const p of out) { res.set(p, o); o += p.length; }
  return { bytes: res, orientation };
}

// ---------------------------------------------------------------- PNG / WebP
const PNG_DROP = new Set(['tEXt', 'zTXt', 'iTXt', 'tIME', 'eXIf']);
/** Removes text/EXIF chunks. Returns { bytes, hadExif } or null if unparseable. */
export function stripPng(b) {
  const out = [b.subarray(0, 8)];
  let i = 8, hadExif = false;
  while (i + 12 <= b.length) {
    const len = ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
    const type = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]);
    const end = i + 12 + len;
    if (end > b.length) return null;
    if (type === 'eXIf') hadExif = true;
    if (!PNG_DROP.has(type)) out.push(b.subarray(i, end));
    i = end;
    if (type === 'IEND') break;
  }
  const total = out.reduce((n, p) => n + p.length, 0);
  const res = new Uint8Array(total);
  let o = 0;
  for (const p of out) { res.set(p, o); o += p.length; }
  return { bytes: res, hadExif };
}

function webpHasMetadata(b) {
  let i = 12;
  while (i + 8 <= b.length) {
    const id = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
    const size = (b[i + 4] | (b[i + 5] << 8) | (b[i + 6] << 16) | (b[i + 7] << 24)) >>> 0;
    if (id === 'EXIF' || id === 'XMP ') return true;
    i += 8 + size + (size & 1);
  }
  return false;
}

// ---------------------------------------------------------------- import
/** file: a File or Blob. Returns { mime, bytes, width, height } ready to store. */
export async function prepareImage(file) {
  const original = new Uint8Array(await file.arrayBuffer());
  const type = sniff(original) || file.type;
  let bmp;
  try {
    // Applies the EXIF orientation, so re-drawn photos come out upright.
    bmp = await createImageBitmap(new Blob([original], { type: type || 'application/octet-stream' }));
  } catch {
    throw new Error(`Couldn't read "${file.name || 'image'}" as a picture.`);
  }
  const { width, height } = bmp;
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));

  // Small enough to keep as-is (minus its hidden details)?
  if (scale === 1 && original.length <= KEEP_ORIGINAL_UNDER) {
    let kept = null;
    if (type === 'image/jpeg') {
      const r = stripJpeg(original);
      if (r && r.orientation === 1) kept = r.bytes;
    } else if (type === 'image/png') {
      const r = stripPng(original);
      if (r && !r.hadExif) kept = r.bytes;
    } else if (type === 'image/webp') {
      if (!webpHasMetadata(original)) kept = original;
    } else if (type === 'image/gif') {
      kept = original; // GIFs carry no camera or location data
    }
    if (kept) { bmp.close?.(); return { mime: type, bytes: kept, width, height }; }
  }

  // Re-draw: scales down, makes it upright, and leaves every hidden detail behind.
  const w = Math.round(width * scale), h = Math.round(height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  const keepAlpha = ['image/png', 'image/webp', 'image/gif'].includes(type) && w * h < 1_500_000;
  if (!keepAlpha) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); }
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  const mime = keepAlpha ? 'image/png' : 'image/jpeg';
  const blob = await new Promise((res) => canvas.toBlob(res, mime, 0.86));
  return { mime, bytes: new Uint8Array(await blob.arrayBuffer()), width: w, height: h };
}

const urlCache = new Map();
/** Object URL for a stored image (cached for the session). */
export function imageUrl(journal, id) {
  if (urlCache.has(id)) return urlCache.get(id);
  const im = journal.getImage(id);
  if (!im) return null;
  const url = URL.createObjectURL(new Blob([im.data], { type: im.mime }));
  urlCache.set(id, url);
  return url;
}
export function clearImageUrls() {
  for (const u of urlCache.values()) URL.revokeObjectURL(u);
  urlCache.clear();
}
