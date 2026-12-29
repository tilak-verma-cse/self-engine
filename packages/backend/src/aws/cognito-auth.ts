import { createPublicKey, verify, type JsonWebKey } from 'node:crypto';
import type { AuthUser } from '../auth.js';

export interface CognitoVerifyOptions {
  region: string;
  userPoolId: string;
  clientId?: string;
  jwksCacheTtlMs?: number;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

interface JwkWithKid extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

interface JwksResponse {
  keys: JwkWithKid[];
}

interface CachedJwks {
  keys: JwkWithKid[];
  expiresAt: number;
}

const jwksCache = new Map<string, CachedJwks>();

function decodeBase64UrlJson<T>(segment: string): T {
  const buf = Buffer.from(segment, 'base64url');
  return JSON.parse(buf.toString('utf8')) as T;
}

async function getJwks(
  issuer: string,
  ttlMs: number,
  fetchImpl: typeof fetch,
  nowMs: () => number
): Promise<JwkWithKid[]> {
  const cached = jwksCache.get(issuer);
  if (cached && cached.expiresAt > nowMs()) {
    return cached.keys;
  }

  const res = await fetchImpl(`${issuer}/.well-known/jwks.json`);
  if (!res.ok) {
    throw new Error(`Failed to fetch Cognito JWKS: HTTP ${res.status}`);
  }
  const body = (await res.json()) as JwksResponse;
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache.set(issuer, { keys, expiresAt: nowMs() + ttlMs });
  return keys;
}

export function clearCognitoJwksCache(): void {
  jwksCache.clear();
}

export async function verifyCognitoJwt(
  token: string,
  opts: CognitoVerifyOptions
): Promise<AuthUser | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerSeg, payloadSeg, sigSeg] = parts;
  let header: { alg?: string; kid?: string };
  let payload: Record<string, unknown>;
  try {
    header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(headerSeg);
    payload = decodeBase64UrlJson<Record<string, unknown>>(payloadSeg);
  } catch {
    return null;
  }

  if (header.alg !== 'RS256' || !header.kid) {
    return null;
  }

  const issuer = `https://cognito-idp.${opts.region}.amazonaws.com/${opts.userPoolId}`;
  const nowSec = Math.floor((opts.nowMs ?? Date.now)() / 1000);

  if (payload.iss !== issuer) return null;

  const exp = typeof payload.exp === 'number' ? payload.exp : 0;
  if (exp <= nowSec) return null;

  const tokenUse = typeof payload.token_use === 'string' ? payload.token_use : '';
  if (tokenUse !== 'id' && tokenUse !== 'access') return null;

  if (opts.clientId) {
    const aud = typeof payload.aud === 'string' ? payload.aud : undefined;
    const cid = typeof payload.client_id === 'string' ? payload.client_id : undefined;
    if (aud !== opts.clientId && cid !== opts.clientId) return null;
  }

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const nowMs = opts.nowMs ?? Date.now;
  const ttlMs = opts.jwksCacheTtlMs ?? 60 * 60 * 1000;

  let keys: JwkWithKid[];
  try {
    keys = await getJwks(issuer, ttlMs, fetchImpl, nowMs);
  } catch {
    return null;
  }

  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) return null;

  try {
    const keyObj = createPublicKey({ key: jwk, format: 'jwk' });
    const signedData = Buffer.from(`${headerSeg}.${payloadSeg}`, 'utf8');
    const signature = Buffer.from(sigSeg, 'base64url');
    const ok = verify('RSA-SHA256', signedData, keyObj, signature);
    if (!ok) return null;
  } catch {
    return null;
  }

  const sub = typeof payload.sub === 'string' ? payload.sub : '';
  if (!sub) return null;

  const email = typeof payload.email === 'string' ? payload.email : null;
  const name =
    (typeof payload.name === 'string' && payload.name) ||
    (typeof payload['cognito:username'] === 'string' && payload['cognito:username']) ||
    email ||
    'Cognito User';
  const avatarUrl = typeof payload.picture === 'string' ? payload.picture : null;

  return {
    id: sub,
    name,
    email,
    avatarUrl,
    provider: 'google'
  };
}
