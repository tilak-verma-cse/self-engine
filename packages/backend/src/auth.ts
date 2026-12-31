import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export interface AuthUser {
  id: string;
  name: string;
  email: string | null;
  avatarUrl: string | null;
  provider: 'local' | 'google' | 'token';
}

export interface AuthConfig {
  requireAuth: boolean;
  coordinatorToken: string;
  authSecret: string;
  googleClientId?: string;
  googleClientSecret?: string;
  googleRedirectUri?: string;
  verifyExternalToken?: (token: string) => Promise<AuthUser | null>;
}

interface TokenPayload {
  sub: string;
  name: string;
  email: string | null;
  avatarUrl: string | null;
  provider: 'local' | 'google';
  iat: number;
  exp: number;
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export class AuthManager {
  readonly config: AuthConfig;
  private readonly externalTokenCache = new Map<string, { user: AuthUser; expiresAt: number }>();
  private static readonly MAX_EXTERNAL_TOKEN_CACHE = 2000;

  constructor(opts: Partial<AuthConfig> & { mode?: 'local' | 'supabase' | 'dynamodb' } = {}) {
    const coordinatorToken =
      opts.coordinatorToken ?? process.env.SELF_ENGINE_COORDINATOR_TOKEN ?? '';
    const requireAuth =
      opts.requireAuth ??
      (process.env.SELF_ENGINE_REQUIRE_AUTH === 'true' ||
        Boolean(coordinatorToken) ||
        opts.mode === 'supabase' ||
        opts.mode === 'dynamodb');

    const authSecret =
      opts.authSecret ??
      process.env.SELF_ENGINE_AUTH_SECRET ??
      (coordinatorToken || randomBytes(32).toString('hex'));

    this.config = {
      requireAuth,
      coordinatorToken,
      authSecret,
      googleClientId: opts.googleClientId ?? process.env.GOOGLE_CLIENT_ID,
      googleClientSecret: opts.googleClientSecret ?? process.env.GOOGLE_CLIENT_SECRET,
      googleRedirectUri: opts.googleRedirectUri ?? process.env.GOOGLE_REDIRECT_URI,
      verifyExternalToken: opts.verifyExternalToken
    };
  }

  get isAuthRequired(): boolean {
    return this.config.requireAuth;
  }

  get isGoogleEnabled(): boolean {
    return Boolean(this.config.googleClientId && this.config.googleClientSecret);
  }

  signUserToken(user: Omit<AuthUser, 'provider'> & { provider: 'local' | 'google' }, ttlSec = 604800): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payloadObj: TokenPayload = {
      sub: user.id,
      name: user.name,
      email: user.email,
      avatarUrl: user.avatarUrl,
      provider: user.provider,
      iat: nowSec,
      exp: nowSec + ttlSec
    };
    const payload = base64UrlEncode(JSON.stringify(payloadObj));
    const signingInput = `${header}.${payload}`;
    const sig = createHmac('sha256', this.config.authSecret).update(signingInput).digest();
    return `${signingInput}.${base64UrlEncode(sig)}`;
  }

  verifyToken(token: string): AuthUser | null {
    if (!token) return null;
    if (this.config.coordinatorToken && safeEqualString(token, this.config.coordinatorToken)) {
      return {
        id: 'coordinator',
        name: 'Antigravity CTO',
        email: null,
        avatarUrl: null,
        provider: 'token'
      };
    }

    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, payload, sig] = parts;
    const signingInput = `${header}.${payload}`;
    const expectedSig = base64UrlEncode(
      createHmac('sha256', this.config.authSecret).update(signingInput).digest()
    );
    if (!safeEqualString(sig, expectedSig)) return null;

    try {
      const parsed = JSON.parse(base64UrlDecode(payload).toString('utf8')) as TokenPayload;
      if (typeof parsed.exp !== 'number' || parsed.exp < Math.floor(Date.now() / 1000)) {
        return null;
      }
      return {
        id: parsed.sub,
        name: parsed.name,
        email: parsed.email ?? null,
        avatarUrl: parsed.avatarUrl ?? null,
        provider: parsed.provider
      };
    } catch {
      return null;
    }
  }

  extractTokenFromRequest(req: IncomingMessage, requestUrl?: URL): string | null {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authHeader.slice('Bearer '.length).trim();
    }

    const cookieHeader = req.headers.cookie;
    if (cookieHeader) {
      for (const part of cookieHeader.split(';')) {
        const eq = part.indexOf('=');
        if (eq > 0) {
          const k = part.slice(0, eq).trim();
          const v = part.slice(eq + 1).trim();
          if (k === 'se_session' && v) {
            try {
              return decodeURIComponent(v);
            } catch {
              return null;
            }
          }
        }
      }
    }

    if (requestUrl) {
      const qToken = requestUrl.searchParams.get('token');
      if (qToken) return qToken;
    }
    return null;
  }

  authenticateRequest(req: IncomingMessage, requestUrl?: URL): AuthUser | null {
    const token = this.extractTokenFromRequest(req, requestUrl);
    if (!token) return null;
    return this.verifyToken(token);
  }

  async authenticateRequestAsync(req: IncomingMessage, requestUrl?: URL): Promise<AuthUser | null> {
    const token = this.extractTokenFromRequest(req, requestUrl);
    if (!token) return null;
    const localUser = this.verifyToken(token);
    if (localUser) return localUser;

    if (!this.config.verifyExternalToken) return null;
    const cached = this.externalTokenCache.get(token);
    if (cached) {
      if (cached.expiresAt > Date.now()) {
        return cached.user;
      }
      this.externalTokenCache.delete(token);
    }

    const externalUser = await this.config.verifyExternalToken(token);
    if (externalUser) {
      const now = Date.now();
      if (this.externalTokenCache.size >= AuthManager.MAX_EXTERNAL_TOKEN_CACHE) {
        for (const [k, entry] of this.externalTokenCache) {
          if (entry.expiresAt <= now) {
            this.externalTokenCache.delete(k);
          }
        }
        if (this.externalTokenCache.size >= AuthManager.MAX_EXTERNAL_TOKEN_CACHE) {
          const oldestKey = this.externalTokenCache.keys().next().value;
          if (oldestKey !== undefined) {
            this.externalTokenCache.delete(oldestKey);
          }
        }
      }
      this.externalTokenCache.set(token, {
        user: externalUser,
        expiresAt: now + 60_000
      });
    }
    return externalUser;
  }

  devLogin(name: string, email?: string | null): { token: string; user: AuthUser } {
    const trimmed = name.trim() || 'local-user';
    const user: AuthUser = {
      id: `local:${randomUUID()}`,
      name: trimmed,
      email: email ?? null,
      avatarUrl: null,
      provider: 'local'
    };
    const token = this.signUserToken({ ...user, provider: 'local' });
    return { token, user };
  }

  getGoogleAuthUrl(fallbackOrigin: string): { enabled: boolean; url: string | null } {
    if (!this.isGoogleEnabled) {
      return { enabled: false, url: null };
    }
    const redirectUri =
      this.config.googleRedirectUri || `${fallbackOrigin}/api/auth/google/callback`;
    const params = new URLSearchParams({
      client_id: this.config.googleClientId!,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      access_type: 'offline',
      prompt: 'select_account'
    });
    return {
      enabled: true,
      url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`
    };
  }

  async exchangeGoogleCode(
    code: string,
    fallbackOrigin: string
  ): Promise<{ token: string; user: AuthUser }> {
    if (!this.isGoogleEnabled) {
      throw new Error('Google OAuth is not configured');
    }
    const redirectUri =
      this.config.googleRedirectUri || `${fallbackOrigin}/api/auth/google/callback`;

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: this.config.googleClientId!,
        client_secret: this.config.googleClientSecret!,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code'
      })
    });
    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      throw new Error(`Google token exchange failed (${tokenRes.status}): ${errText}`);
    }
    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) {
      throw new Error('Google token exchange missing access_token');
    }

    const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` }
    });
    if (!userRes.ok) {
      throw new Error(`Google userinfo fetch failed (${userRes.status})`);
    }
    const profile = (await userRes.json()) as {
      sub?: string;
      name?: string;
      email?: string;
      picture?: string;
    };

    const user: AuthUser = {
      id: `google:${profile.sub ?? randomUUID()}`,
      name: profile.name || profile.email || 'Google User',
      email: profile.email ?? null,
      avatarUrl: profile.picture ?? null,
      provider: 'google'
    };
    const token = this.signUserToken({ ...user, provider: 'google' });
    return { token, user };
  }
}
