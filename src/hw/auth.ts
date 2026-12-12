import crypto from 'crypto';

export const SESSION_COOKIE_NAME = 'ert_session';

export function sha256Digest(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export function constantTimeEqualToken(candidate: string, expectedDigest: Buffer): boolean {
  if (!candidate) return false;
  const candidateDigest = sha256Digest(candidate);
  if (candidateDigest.length !== expectedDigest.length) return false;
  return crypto.timingSafeEqual(candidateDigest, expectedDigest);
}

export function deriveSessionCookieValue(apiTokenDigest: Buffer): string {
  return crypto
    .createHmac('sha256', apiTokenDigest)
    .update('ert-session-cookie-v1')
    .digest('hex');
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const pair of cookieHeader.split(';')) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = pair.slice(0, eqIdx).trim();
    const rawVal = pair.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

export function hasValidSessionCookie(
  cookieHeader: string | undefined,
  expectedCookieDigest: Buffer
): boolean {
  const cookies = parseCookies(cookieHeader);
  const raw = cookies[SESSION_COOKIE_NAME] || '';
  return constantTimeEqualToken(raw, expectedCookieDigest);
}

export function extractBearerToken(authHeader?: string): string {
  if (!authHeader) return '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

export interface HeaderGetter {
  secure?: boolean;
  get(name: string): string | string[] | undefined;
}

function getHeaderString(req: HeaderGetter, name: string): string {
  const raw = req.get(name);
  if (Array.isArray(raw)) return raw[0] || '';
  return typeof raw === 'string' ? raw : '';
}

export function originMatchesHost(req: HeaderGetter): boolean {
  const forwardedHost = getHeaderString(req, 'x-forwarded-host').split(',')[0].trim().toLowerCase();
  const hostHeader = (forwardedHost || getHeaderString(req, 'host')).trim().toLowerCase();

  const originHeader = getHeaderString(req, 'origin').trim();
  if (originHeader) {
    try {
      const parsed = new URL(originHeader);
      return Boolean(hostHeader) && parsed.host.toLowerCase() === hostHeader;
    } catch {
      return false;
    }
  }

  const refererHeader = getHeaderString(req, 'referer').trim();
  if (refererHeader) {
    try {
      const parsed = new URL(refererHeader);
      return Boolean(hostHeader) && parsed.host.toLowerCase() === hostHeader;
    } catch {
      return false;
    }
  }

  return true;
}

export function buildSessionCookieHeader(
  req: HeaderGetter,
  value: string,
  clear = false
): string {
  const forwardedProto = getHeaderString(req, 'x-forwarded-proto').split(',')[0].trim().toLowerCase();
  const isHttps = Boolean(req.secure) || forwardedProto === 'https';
  const fetchSite = getHeaderString(req, 'sec-fetch-site').trim().toLowerCase();
  const isCrossSiteHttps = isHttps && (fetchSite === 'cross-site' || Boolean(process.env.K_SERVICE));

  const parts = [
    `${SESSION_COOKIE_NAME}=${clear ? '' : encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
  ];

  if (clear) {
    parts.push('Max-Age=0');
  }

  if (isCrossSiteHttps) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Strict');
    if (isHttps) {
      parts.push('Secure');
    }
  }

  return parts.join('; ');
}
