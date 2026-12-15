// R2 helpers: object keys and streaming uploads.

export const PART_SIZE = 10 * 1024 * 1024; // R2 multipart: every part except the last must be the same size (>= 5 MiB)

export class TooLargeError extends Error {}

const EXT_BY_TYPE = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
};

export async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function pickExtension(filename, contentType) {
  const fromName = (filename || '').match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase();
  if (fromName) return fromName;
  const ct = (contentType || '').split(';')[0].trim().toLowerCase();
  return EXT_BY_TYPE[ct] || 'bin';
}

export function contentTypeFor(ext, fallback) {
  const map = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp3: 'audio/mpeg', m4a: 'audio/mp4' };
  const ct = (fallback || '').split(';')[0].trim();
  if (ct && ct !== 'application/octet-stream') return ct;
  return map[ext] || 'application/octet-stream';
}

/** e.g. media/tiktok/2026-12/7301234567890-2.mp4 */
export function objectKey({ platform, postId, hash, index, count, ext, now = new Date() }) {
  const month = now.toISOString().slice(0, 7);
  const base = (postId || hash.slice(0, 16)).replace(/[^A-Za-z0-9_-]/g, '');
  const suffix = count > 1 ? `-${index + 1}` : '';
  return `media/${platform}/${month}/${base}${suffix}.${ext}`;
}

/**
 * Streams a fetch Response body into R2 without holding the whole file in memory.
 * Uses a single put when the length is known, otherwise a multipart upload.
 */
export async function putResponse(bucket, key, res, { maxBytes, httpMetadata, customMetadata }) {
  const declared = Number(res.headers.get('content-length')) || 0;
  if (maxBytes && declared > maxBytes) {
    res.body?.cancel();
    throw new TooLargeError(`File is ${fmtBytes(declared)}, over the ${fmtBytes(maxBytes)} limit.`);
  }
  const opts = { httpMetadata, customMetadata };

  if (declared > 0 && typeof FixedLengthStream !== 'undefined') {
    // eslint-disable-next-line no-undef
    const { readable, writable } = new FixedLengthStream(declared);
    const pipe = res.body.pipeTo(writable);
    const [obj] = await Promise.all([bucket.put(key, readable, opts), pipe]);
    return obj;
  }

  // Unknown length (chunked tunnel responses): read in PART_SIZE pieces.
  const reader = res.body.getReader();
  let upload = null;
  const parts = [];
  let buf = new Uint8Array(PART_SIZE);
  let fill = 0;
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (maxBytes && total > maxBytes) {
        throw new TooLargeError(`File is over the ${fmtBytes(maxBytes)} limit.`);
      }
      let off = 0;
      while (off < value.byteLength) {
        const n = Math.min(PART_SIZE - fill, value.byteLength - off);
        buf.set(value.subarray(off, off + n), fill);
        fill += n;
        off += n;
        if (fill === PART_SIZE) {
          upload ||= await bucket.createMultipartUpload(key, opts);
          parts.push(await upload.uploadPart(parts.length + 1, buf));
          buf = new Uint8Array(PART_SIZE);
          fill = 0;
        }
      }
    }
    if (!upload) return await bucket.put(key, buf.slice(0, fill), opts);
    if (fill > 0) parts.push(await upload.uploadPart(parts.length + 1, buf.slice(0, fill)));
    return await upload.complete(parts);
  } catch (err) {
    reader.cancel().catch(() => {});
    if (upload) await upload.abort().catch(() => {});
    throw err;
  }
}

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
