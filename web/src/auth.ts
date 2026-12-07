/** Cognito managed login with the authorization code flow and PKCE. */

export type AuthConfig = { cognitoDomain: string; clientId: string };
type Tokens = { accessToken: string; refreshToken?: string; expiresAt: number };

const TOKENS = "tokens";
const PENDING = "pkce";

export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function randomString(byteLength = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function codeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export function authorizeUrl(config: AuthConfig, redirectUri: string, challenge: string, state: string): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: redirectUri,
    scope: "openid",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    // マネージドログインを日本語で表示する。
    lang: "ja",
  });
  return `${config.cognitoDomain}/oauth2/authorize?${params}`;
}

const redirectUri = () => `${location.origin}/`;

export async function login(config: AuthConfig): Promise<void> {
  const verifier = randomString();
  const state = randomString(16);
  sessionStorage.setItem(PENDING, JSON.stringify({ verifier, state, returnTo: location.hash }));
  location.assign(authorizeUrl(config, redirectUri(), await codeChallenge(verifier), state));
}

/** Exchange the authorization code in the URL for tokens. Returns true when the URL carried a callback. */
export async function handleCallback(config: AuthConfig): Promise<boolean> {
  const params = new URLSearchParams(location.search);
  const code = params.get("code");
  if (!code) return false;
  const pending = JSON.parse(sessionStorage.getItem(PENDING) ?? "null");
  sessionStorage.removeItem(PENDING);
  history.replaceState(null, "", `/${pending?.returnTo ?? ""}`);
  // stateが一致しない応答は、ほかのサイトから送り込まれた可能性があるので捨てる。
  if (!pending || pending.state !== params.get("state")) return true;
  await requestTokens(config, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri(),
    code_verifier: pending.verifier,
  });
  return true;
}

async function requestTokens(config: AuthConfig, body: Record<string, string>): Promise<Tokens | null> {
  const res = await fetch(`${config.cognitoDomain}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: config.clientId, ...body }),
  });
  if (!res.ok) return null;
  const json = await res.json();
  const previous = readTokens();
  const tokens: Tokens = {
    accessToken: json.access_token,
    refreshToken: json.refresh_token ?? previous?.refreshToken,
    expiresAt: Date.now() + json.expires_in * 1000,
  };
  sessionStorage.setItem(TOKENS, JSON.stringify(tokens));
  return tokens;
}

function readTokens(): Tokens | null {
  return JSON.parse(sessionStorage.getItem(TOKENS) ?? "null");
}

/** Return a valid access token, refreshing it when it expires within a minute. */
export async function accessToken(config: AuthConfig): Promise<string | null> {
  const tokens = readTokens();
  if (!tokens) return null;
  if (tokens.expiresAt - Date.now() > 60_000) return tokens.accessToken;
  if (!tokens.refreshToken) return null;
  return (
    (await requestTokens(config, { grant_type: "refresh_token", refresh_token: tokens.refreshToken }))?.accessToken ??
    null
  );
}

export function logout(config: AuthConfig): void {
  sessionStorage.removeItem(TOKENS);
  const params = new URLSearchParams({ client_id: config.clientId, logout_uri: redirectUri() });
  location.assign(`${config.cognitoDomain}/logout?${params}`);
}
