// In-memory Bearer token + HttpOnly cookie session helper (never persisted in localStorage/sessionStorage)

let inMemoryBearerToken: string | null = null;
let sessionPromise: Promise<{ authenticated: boolean; tokenRequired: boolean }> | null = null;

export function setAuthToken(token: string | null): void {
  inMemoryBearerToken = token && token.trim() ? token.trim() : null;
}

export function getAuthToken(): string | null {
  return inMemoryBearerToken;
}

export async function loginWithToken(token: string): Promise<{ ok: boolean; error?: string }> {
  const clean = token.trim();
  if (!clean) {
    return { ok: false, error: 'Ingrese un token válido.' };
  }
  const res = await fetch('/api/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
    },
    body: JSON.stringify({ token: clean }),
  });

  let payload: { error?: string } = {};
  try {
    payload = await res.json();
  } catch {
    // ignore
  }

  if (!res.ok) {
    return { ok: false, error: payload.error || 'Token inválido.' };
  }

  inMemoryBearerToken = clean;
  sessionPromise = Promise.resolve({ authenticated: true, tokenRequired: false });
  return { ok: true };
}

export async function logoutSession(): Promise<void> {
  try {
    await fetch('/api/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
      },
    });
  } finally {
    inMemoryBearerToken = null;
    sessionPromise = null;
  }
}

export async function bootstrapAuthSession(): Promise<{ authenticated: boolean; tokenRequired: boolean }> {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      try {
        const res = await fetch('/api/auth/session', { credentials: 'same-origin' });
        if (!res.ok) {
          return { authenticated: false, tokenRequired: true };
        }
        const data = (await res.json()) as {
          authenticated?: boolean;
          tokenRequired?: boolean;
          sessionToken?: string;
        };

        if (data.authenticated) {
          return { authenticated: true, tokenRequired: false };
        }

        if (data.sessionToken) {
          const loginRes = await loginWithToken(String(data.sessionToken));
          if (loginRes.ok) {
            return { authenticated: true, tokenRequired: false };
          }
        }

        return {
          authenticated: false,
          tokenRequired: data.tokenRequired !== false,
        };
      } catch {
        return { authenticated: false, tokenRequired: true };
      }
    })();
  }
  return sessionPromise;
}

export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && !inMemoryBearerToken) {
    await bootstrapAuthSession();
  }

  const headers = new Headers(init.headers || {});
  if (inMemoryBearerToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${inMemoryBearerToken}`);
  }
  if (method !== 'GET' && method !== 'HEAD' && !headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'XMLHttpRequest');
  }

  return fetch(input, {
    ...init,
    credentials: init.credentials ?? 'same-origin',
    headers,
  });
}
