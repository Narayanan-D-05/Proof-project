/**
 * Sage OAuth: the authorize URL, the one-time code exchange, the token file and
 * the refresh.
 *
 * Two facts shape this file. Sage's refresh token works ONCE: the answer to a
 * refresh carries the next one, and presenting the old one again fails. So a
 * new token pair is written to disk before anything else uses it, and only one
 * refresh is ever in flight in this process. Access tokens last 300 seconds,
 * so every caller asks getAccessToken() rather than keeping one.
 *
 * Tokens live in .data/sage-tokens.json, which is gitignored.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SageError, describe } from "./errors";

const AUTHORIZE_URL = "https://www.sageone.com/oauth2/auth/central";
const TOKEN_URL = "https://oauth.accounting.sage.com/token";
const TIMEOUT_MS = 20_000;
/** Refresh a little early so a token never expires between the check and the call. */
const EARLY_MS = 30_000;

export interface SageAuthConfig {
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
  scope: string;
  tokenFile: string;
}

export interface SageTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export function authConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SageAuthConfig {
  const clientId = env.SAGE_CLIENT_ID?.trim();
  const clientSecret = env.SAGE_CLIENT_SECRET?.trim();
  const callbackUrl = env.SAGE_CALLBACK_URL?.trim();
  if (!clientId || !clientSecret || !callbackUrl) {
    throw new SageError("config", "SAGE_CLIENT_ID, SAGE_CLIENT_SECRET and SAGE_CALLBACK_URL must all be set in .env");
  }
  return {
    clientId,
    clientSecret,
    callbackUrl,
    // The connector only reads, so it asks only to read.
    scope: env.SAGE_SCOPE?.trim() || "readonly",
    tokenFile: env.SAGE_TOKEN_FILE?.trim() || join(process.cwd(), ".data", "sage-tokens.json"),
  };
}

export function authorizeUrl(config: SageAuthConfig, state: string): string {
  const u = new URL(AUTHORIZE_URL);
  u.searchParams.set("filter", "apiv3.1");
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", config.clientId);
  u.searchParams.set("redirect_uri", config.callbackUrl);
  u.searchParams.set("scope", config.scope);
  u.searchParams.set("country", "gb");
  u.searchParams.set("state", state);
  return u.toString();
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  error?: unknown;
  error_description?: unknown;
}

/** POST to the token endpoint, form encoded. Returns the new pair or throws a SageError. */
async function requestToken(config: SageAuthConfig, form: Record<string, string>): Promise<SageTokens> {
  const body = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...form });
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") throw new SageError("timeout", `Sage did not answer the token request within ${TIMEOUT_MS / 1000}s`);
    throw new SageError("network", `Could not reach Sage to get a token: ${describe(err)}`);
  }
  let json: TokenResponse = {};
  try {
    json = (await res.json()) as TokenResponse;
  } catch {
    /* handled below */
  }
  if (!res.ok) {
    const why = typeof json.error === "string" ? json.error : `HTTP ${res.status}`;
    // 400/401 on a refresh means the token is used up, revoked or expired: only a person can fix that.
    if (form.grant_type === "refresh_token" && (res.status === 400 || res.status === 401)) {
      throw new SageError("reconnect", `Sage will not refresh the login (${why}). Run npm run sage:auth to reconnect.`, res.status);
    }
    throw new SageError("auth", `Sage refused the token request (${why})`, res.status);
  }
  if (typeof json.access_token !== "string" || typeof json.refresh_token !== "string" || typeof json.expires_in !== "number") {
    throw new SageError("shape", "Sage's token answer has no access_token, refresh_token or expires_in");
  }
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresAt: Date.now() + json.expires_in * 1000,
  };
}

/** Write to a temp file and rename, so a crash never leaves half a token file. */
async function save(config: SageAuthConfig, tokens: SageTokens): Promise<void> {
  await mkdir(dirname(config.tokenFile), { recursive: true });
  const tmp = `${config.tokenFile}.tmp`;
  await writeFile(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 });
  await rename(tmp, config.tokenFile);
}

export async function loadTokens(config: SageAuthConfig): Promise<SageTokens | null> {
  let text: string;
  try {
    text = await readFile(config.tokenFile, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SageError("config", `Cannot read ${config.tokenFile}: ${describe(err)}`);
  }
  try {
    const t = JSON.parse(text) as Partial<SageTokens>;
    if (typeof t.accessToken === "string" && typeof t.refreshToken === "string" && typeof t.expiresAt === "number") {
      return { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt };
    }
  } catch {
    /* fall through */
  }
  throw new SageError("reconnect", `${config.tokenFile} is damaged. Run npm run sage:auth to reconnect.`);
}

/** One-time step: trade the code from the callback for the first token pair and keep it. */
export async function exchangeCode(config: SageAuthConfig, code: string): Promise<SageTokens> {
  const tokens = await requestToken(config, { grant_type: "authorization_code", code, redirect_uri: config.callbackUrl });
  await save(config, tokens);
  return tokens;
}

let inFlight: Promise<SageTokens> | null = null;

/** Refresh once, shared by everyone who asks at the same time. The new pair is on disk before it is returned. */
function refresh(config: SageAuthConfig): Promise<SageTokens> {
  inFlight ??= (async () => {
    const current = await loadTokens(config);
    if (!current) throw new SageError("reconnect", "Sage is not connected yet. Run npm run sage:auth.");
    const next = await requestToken(config, { grant_type: "refresh_token", refresh_token: current.refreshToken });
    await save(config, next);
    return next;
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** A usable access token, refreshed first when it is about to expire. */
export async function getAccessToken(config: SageAuthConfig, forceRefresh = false): Promise<string> {
  if (!forceRefresh) {
    const t = await loadTokens(config);
    if (!t) throw new SageError("reconnect", "Sage is not connected yet. Run npm run sage:auth.");
    if (t.expiresAt - EARLY_MS > Date.now()) return t.accessToken;
  }
  return (await refresh(config)).accessToken;
}
