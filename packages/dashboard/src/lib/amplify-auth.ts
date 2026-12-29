export interface CognitoUser {
  id: string;
  name: string;
  email: string | null;
  avatarUrl?: string | null;
  provider: 'google';
}

const COGNITO_DOMAIN = (import.meta.env.VITE_COGNITO_DOMAIN as string | undefined)?.replace(/\/+$/, '') || '';
const COGNITO_CLIENT_ID = (import.meta.env.VITE_COGNITO_CLIENT_ID as string | undefined) || '';
export const VITE_HUB_API_URL =
  (import.meta.env.VITE_HUB_API_URL as string | undefined)?.replace(/\/+$/, '') || '';

const VERIFIER_KEY = 'se_cognito_pkce_verifier';
const STATE_KEY = 'se_cognito_oauth_state';
const ID_TOKEN_KEY = 'se_cognito_id_token';
const REFRESH_TOKEN_KEY = 'se_cognito_refresh_token';

export function isCognitoConfigured(): boolean {
  return Boolean(COGNITO_DOMAIN && COGNITO_CLIENT_ID);
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Base64Url(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return base64UrlEncode(new Uint8Array(digest));
}

function randomString(len = 48): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    return JSON.parse(atob(padded)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function userFromCognitoIdToken(idToken: string): CognitoUser | null {
  const payload = decodeJwtPayload(idToken);
  if (!payload || typeof payload.sub !== 'string') return null;
  const email = typeof payload.email === 'string' ? payload.email : null;
  return {
    id: payload.sub,
    name:
      (typeof payload.name === 'string' && payload.name) ||
      email ||
      'Google User',
    email,
    avatarUrl: typeof payload.picture === 'string' ? payload.picture : null,
    provider: 'google'
  };
}

export async function startCognitoGoogleSignIn(redirectUri = window.location.origin): Promise<void> {
  if (!isCognitoConfigured()) {
    throw new Error('AWS Cognito is not configured (set VITE_COGNITO_DOMAIN and VITE_COGNITO_CLIENT_ID).');
  }
  const verifier = randomString(48);
  const challenge = await sha256Base64Url(verifier);
  const state = randomString(24);
  sessionStorage.setItem(VERIFIER_KEY, verifier);
  sessionStorage.setItem(STATE_KEY, state);

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: COGNITO_CLIENT_ID,
    redirect_uri: redirectUri,
    scope: 'openid email profile',
    identity_provider: 'Google',
    code_challenge_method: 'S256',
    code_challenge: challenge,
    state
  });
  window.location.href = `${COGNITO_DOMAIN}/oauth2/authorize?${params.toString()}`;
}

export async function captureCognitoOAuthCallback(
  redirectUri = window.location.origin
): Promise<{ idToken: string; user: CognitoUser } | null> {
  if (!isCognitoConfigured()) return null;
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  const returnedState = params.get('state');
  if (!code) return null;

  const expectedState = sessionStorage.getItem(STATE_KEY);
  const verifier = sessionStorage.getItem(VERIFIER_KEY);
  sessionStorage.removeItem(STATE_KEY);
  sessionStorage.removeItem(VERIFIER_KEY);

  // Clean OAuth params from URL immediately
  const cleanUrl = `${window.location.pathname}${window.location.hash}`;
  window.history.replaceState({}, document.title, cleanUrl);

  if (!verifier || (expectedState && returnedState !== expectedState)) {
    return null;
  }

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: COGNITO_CLIENT_ID,
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier
  });

  const res = await fetch(`${COGNITO_DOMAIN}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });
  if (!res.ok) return null;

  const tokens = (await res.json()) as {
    id_token?: string;
    refresh_token?: string;
  };
  if (!tokens.id_token) return null;

  localStorage.setItem(ID_TOKEN_KEY, tokens.id_token);
  if (tokens.refresh_token) {
    localStorage.setItem(REFRESH_TOKEN_KEY, tokens.refresh_token);
  }
  const user = userFromCognitoIdToken(tokens.id_token);
  if (!user) return null;
  return { idToken: tokens.id_token, user };
}

export function getStoredCognitoSession(): { idToken: string; user: CognitoUser } | null {
  const idToken = localStorage.getItem(ID_TOKEN_KEY);
  if (!idToken) return null;
  const payload = decodeJwtPayload(idToken);
  const exp = typeof payload?.exp === 'number' ? payload.exp : 0;
  if (exp > 0 && exp <= Math.floor(Date.now() / 1000)) {
    return null;
  }
  const user = userFromCognitoIdToken(idToken);
  return user ? { idToken, user } : null;
}

export function clearCognitoSession(): void {
  localStorage.removeItem(ID_TOKEN_KEY);
  localStorage.removeItem(REFRESH_TOKEN_KEY);
  sessionStorage.removeItem(VERIFIER_KEY);
  sessionStorage.removeItem(STATE_KEY);
}

export function getCognitoLogoutUrl(logoutUri = window.location.origin): string | null {
  if (!isCognitoConfigured()) return null;
  const params = new URLSearchParams({
    client_id: COGNITO_CLIENT_ID,
    logout_uri: logoutUri
  });
  return `${COGNITO_DOMAIN}/logout?${params.toString()}`;
}
