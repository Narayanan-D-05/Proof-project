import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authConfigFromEnv, authorizeUrl, exchangeCode, getAccessToken, loadTokens, type SageAuthConfig } from "./auth";
import { SageError } from "./errors";

async function config(): Promise<SageAuthConfig> {
  const dir = await mkdtemp(join(tmpdir(), "sage-auth-"));
  return { clientId: "id/part", clientSecret: "secret", callbackUrl: "http://localhost:3000/api/sage/callback", scope: "readonly", tokenFile: join(dir, "sage-tokens.json") };
}

const old = { accessToken: "old-access", refreshToken: "old-refresh", expiresAt: Date.now() - 1000 };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const good = { access_token: "new-access", refresh_token: "new-refresh", expires_in: 300 };

afterEach(() => vi.unstubAllGlobals());

describe("token refresh", () => {
  it("returns the stored access token while it is still fresh, without calling Sage", async () => {
    const c = await config();
    await writeFile(c.tokenFile, JSON.stringify({ ...old, expiresAt: Date.now() + 120_000 }));
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect(await getAccessToken(c)).toBe("old-access");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refreshes an expired token, and keeps the NEW refresh token on disk", async () => {
    const c = await config();
    await writeFile(c.tokenFile, JSON.stringify(old));
    const fetchSpy = vi.fn(async () => reply(200, good));
    vi.stubGlobal("fetch", fetchSpy);
    expect(await getAccessToken(c)).toBe("new-access");
    const sent = String((fetchSpy.mock.calls[0] as unknown[])[1] && ((fetchSpy.mock.calls[0] as unknown[])[1] as { body: URLSearchParams }).body);
    expect(sent).toContain("grant_type=refresh_token");
    expect(sent).toContain("refresh_token=old-refresh");
    expect((await loadTokens(c))?.refreshToken).toBe("new-refresh");
  });

  it("makes ONE refresh when many callers ask at once, because a refresh token works only once", async () => {
    const c = await config();
    await writeFile(c.tokenFile, JSON.stringify(old));
    const fetchSpy = vi.fn(async () => reply(200, good));
    vi.stubGlobal("fetch", fetchSpy);
    const tokens = await Promise.all([getAccessToken(c, true), getAccessToken(c, true), getAccessToken(c, true), getAccessToken(c)]);
    expect(tokens).toEqual(Array(4).fill("new-access"));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("asks for a reconnect, and keeps the old token file, when Sage will not refresh", async () => {
    const c = await config();
    await writeFile(c.tokenFile, JSON.stringify(old));
    vi.stubGlobal("fetch", vi.fn(async () => reply(400, { error: "invalid_grant" })));
    const err = await getAccessToken(c).catch((e) => e);
    expect(err).toBeInstanceOf(SageError);
    expect((err as SageError).kind).toBe("reconnect");
    expect((err as SageError).message).toMatch(/sage:auth/);
    expect(JSON.parse(await readFile(c.tokenFile, "utf8")).refreshToken).toBe("old-refresh");
  });

  it("asks for a connect when no token has ever been saved, and when the file is damaged", async () => {
    const c = await config();
    expect(await getAccessToken(c).catch((e: SageError) => e.kind)).toBe("reconnect");
    await writeFile(c.tokenFile, "{not json");
    expect(await getAccessToken(c).catch((e: SageError) => e.kind)).toBe("reconnect");
  });

  it("does not treat a network failure as a reason to reconnect", async () => {
    const c = await config();
    await writeFile(c.tokenFile, JSON.stringify(old));
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect(await getAccessToken(c).catch((e: SageError) => e.kind)).toBe("network");
  });
});

describe("first authorization", () => {
  it("exchanges the one-time code and stores the pair", async () => {
    const c = await config();
    const fetchSpy = vi.fn(async () => reply(200, good));
    vi.stubGlobal("fetch", fetchSpy);
    await exchangeCode(c, "GB/abc");
    expect(String(((fetchSpy.mock.calls[0] as unknown[])[1] as { body: URLSearchParams }).body)).toContain("grant_type=authorization_code");
    expect((await loadTokens(c))?.accessToken).toBe("new-access");
  });
  it("builds an authorize URL that carries the callback and a read-only scope", () => {
    const u = new URL(authorizeUrl({ clientId: "id/part", clientSecret: "s", callbackUrl: "http://localhost:3000/api/sage/callback", scope: "readonly", tokenFile: "x" }, "st"));
    expect(u.searchParams.get("client_id")).toBe("id/part");
    expect(u.searchParams.get("redirect_uri")).toBe("http://localhost:3000/api/sage/callback");
    expect(u.searchParams.get("scope")).toBe("readonly");
    expect(u.searchParams.get("state")).toBe("st");
  });
  it("refuses to start without its settings", () => {
    expect(() => authConfigFromEnv({})).toThrow(/SAGE_CLIENT_ID/);
  });
});
