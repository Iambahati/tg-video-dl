// Signed, expiring links so the bucket stays private but you can still stream or
// download big files (over Telegram's 50 MB bot upload limit) from the Worker.

const enc = new TextEncoder();

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return b64url(new Uint8Array(sig));
}

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function signedUrl(
  baseUrl: string,
  key: string,
  secret: string,
  { ttlSeconds, download = false, now = Date.now() }: { ttlSeconds: number; download?: boolean; now?: number }
): Promise<string> {
  const exp = Math.floor(now / 1000) + ttlSeconds;
  const sig = await hmac(secret, `${key}:${exp}`);
  const path = key.split('/').map(encodeURIComponent).join('/');
  const u = new URL(`/f/${path}`, baseUrl);
  u.searchParams.set('exp', String(exp));
  u.searchParams.set('sig', sig);
  if (download) u.searchParams.set('dl', '1');
  return u.toString();
}

/** Returns the object key if the request's signature is valid and unexpired, else null. */
export async function verifySigned(url: URL, secret: string, now = Date.now()): Promise<string | null> {
  if (!url.pathname.startsWith('/f/')) return null;
  const key = url.pathname.slice(3).split('/').map(decodeURIComponent).join('/');
  const exp = Number(url.searchParams.get('exp'));
  const sig = url.searchParams.get('sig') || '';
  if (!key || !exp || exp < Math.floor(now / 1000)) return null;
  const expected = await hmac(secret, `${key}:${exp}`);
  return safeEqual(sig, expected) ? key : null;
}
