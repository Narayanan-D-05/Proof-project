import { describe, expect, it } from "vitest";
import { SageClient } from "./client";
import { SageError } from "./errors";

type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; raw?: string };

/** A fake Sage: replies in order and remembers every call. */
function fake(replies: Reply[]) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const tokens: boolean[] = [];
  const sleeps: number[] = [];
  let i = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), headers: init.headers as Record<string, string> });
    const r = replies[Math.min(i++, replies.length - 1)];
    return new Response(r.raw ?? JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: r.headers });
  }) as unknown as typeof fetch;
  const client = new SageClient({
    fetchImpl,
    businessId: "biz1",
    sleep: async (ms) => void sleeps.push(ms),
    token: async (force) => {
      tokens.push(force);
      return force ? "fresh" : "stale";
    },
  });
  return { client, calls, tokens, sleeps };
}

const page = (ids: string[], extra: Record<string, unknown> = {}) => ({ body: { $total: ids.length, $page: 1, $next: null, $items: ids.map((id) => ({ id })), ...extra } });
const kindOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return err instanceof SageError ? err.kind : "other";
  }
  return "none";
};

describe("SageClient.get", () => {
  it("sends the bearer token and the business header", async () => {
    const { client, calls } = fake([{ body: { ok: 1 } }]);
    await client.get("sales_invoices");
    expect(calls[0].url).toBe("https://api.accounting.sage.com/v3.1/sales_invoices");
    expect(calls[0].headers).toMatchObject({ Authorization: "Bearer stale", "X-Business": "biz1" });
  });
  it("leaves the business header off when asked, as GET /businesses needs", async () => {
    const { client, calls } = fake([{ body: { $items: [] } }]);
    await client.businesses();
    expect(calls[0].headers["X-Business"]).toBeUndefined();
  });
  it("refuses to call a business-scoped endpoint with no business id", async () => {
    const client = new SageClient({ fetchImpl: (async () => new Response("{}")) as unknown as typeof fetch, businessId: undefined, token: async () => "t" });
    delete process.env.SAGE_BUSINESS_ID;
    expect(await kindOf(client.get("contacts"))).toBe("config");
  });
  it("refreshes the token once on a 401 and retries with the new one", async () => {
    const { client, calls, tokens } = fake([{ status: 401 }, { body: { ok: 1 } }]);
    await client.get("contacts");
    expect(tokens).toEqual([false, true, false]);
    expect(calls).toHaveLength(2);
  });
  it("gives up on a second 401 instead of looping", async () => {
    const { client } = fake([{ status: 401 }, { status: 401 }]);
    expect(await kindOf(client.get("contacts"))).toBe("auth");
  });
  it("waits and retries on 429, honouring Retry-After, then succeeds", async () => {
    const { client, sleeps, calls } = fake([{ status: 429, headers: { "retry-after": "2" } }, { body: { ok: 1 } }]);
    await client.get("contacts");
    expect(sleeps).toEqual([2000]);
    expect(calls).toHaveLength(2);
  });
  it("retries a 500 with growing waits and then fails, not returns nothing", async () => {
    const { client, sleeps, calls } = fake([{ status: 500 }]);
    expect(await kindOf(client.get("contacts"))).toBe("http");
    expect(calls).toHaveLength(4);
    expect(sleeps).toEqual([500, 1000, 2000]);
  });
  it("retries a request that times out, then succeeds", async () => {
    const sleeps: number[] = [];
    let n = 0;
    const client = new SageClient({
      businessId: "biz1",
      token: async () => "t",
      sleep: async (ms) => void sleeps.push(ms),
      fetchImpl: (async () => {
        if (n++ < 2) throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
        return new Response(JSON.stringify({ ok: 1 }));
      }) as unknown as typeof fetch,
    });
    expect(await client.get("contacts")).toEqual({ ok: 1 });
    expect(sleeps).toEqual([500, 1000]);
  });
  it("reports a timeout, after its retries, when Sage never answers", async () => {
    const client = new SageClient({
      businessId: "biz1",
      token: async () => "t",
      sleep: async () => undefined,
      fetchImpl: (async () => {
        throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      }) as unknown as typeof fetch,
    });
    expect(await kindOf(client.get("contacts"))).toBe("timeout");
  });
  it("does not turn a 404 into an empty result", async () => {
    const { client } = fake([{ status: 404 }]);
    expect(await kindOf(client.list("bank_transactions"))).toBe("http");
  });
  it("rejects an answer that is never JSON, after retrying, and says what it got", async () => {
    const { client, calls } = fake([{ raw: "<html>maintenance</html>" }]);
    const err = await client.get("contacts").catch((e) => e);
    expect(err).toBeInstanceOf(SageError);
    expect((err as SageError).kind).toBe("shape");
    expect((err as SageError).message).toContain("<html>maintenance");
    expect(calls).toHaveLength(4);
  });
  it("recovers when one answer is cut off but the next is whole", async () => {
    const { client } = fake([{ raw: '{"$items":[{"id":"a"' }, { body: { ok: 1 } }]);
    expect(await client.get("contacts")).toEqual({ ok: 1 });
  });
  it("will not follow a link to another host", async () => {
    const { client } = fake([page(["a"], { $total: 2, $next: "https://evil.example/v3.1/contacts?page=2" })]);
    expect(await kindOf(client.list("contacts"))).toBe("shape");
  });
});

describe("SageClient.list", () => {
  it("follows every $next link and returns all pages in order", async () => {
    const { client, calls } = fake([
      { body: { $total: 3, $next: "/contacts?page=2&items_per_page=2", $items: [{ id: "a" }, { id: "b" }] } },
      { body: { $total: 3, $next: null, $items: [{ id: "c" }] } },
    ]);
    const items = await client.list<{ id: string }>("contacts");
    expect(items.map((x) => x.id)).toEqual(["a", "b", "c"]);
    expect(calls[1].url).toBe("https://api.accounting.sage.com/v3.1/contacts?page=2&items_per_page=2");
  });
  it("fails the whole pull when an id appears twice across pages", async () => {
    const { client } = fake([
      { body: { $total: 3, $next: "/x?page=2", $items: [{ id: "a" }, { id: "b" }] } },
      { body: { $total: 3, $next: null, $items: [{ id: "b" }] } },
    ]);
    expect(await kindOf(client.list("x"))).toBe("data");
  });
  it("fails the whole pull when a later page fails, and returns nothing partial", async () => {
    const { client } = fake([{ body: { $total: 3, $next: "/x?page=2", $items: [{ id: "a" }, { id: "b" }] } }, { status: 500 }]);
    expect(await kindOf(client.list("x"))).toBe("http");
  });
  it("fails when the records that arrived do not match $total", async () => {
    const { client } = fake([{ body: { $total: 5, $next: null, $items: [{ id: "a" }] } }]);
    expect(await kindOf(client.list("x"))).toBe("data");
  });
  it("fails on a page with no $items and on a record with no id", async () => {
    expect(await kindOf(fake([{ body: { $total: 0 } }]).client.list("x"))).toBe("shape");
    expect(await kindOf(fake([{ body: { $total: 1, $items: [{ name: "no id" }] } }]).client.list("x"))).toBe("shape");
  });
  it("accepts a genuinely empty list", async () => {
    const { client } = fake([page([])]);
    expect(await client.list("x")).toEqual([]);
  });
  it("copes with more than 200 records over two pages", async () => {
    const first = Array.from({ length: 200 }, (_, i) => ({ id: `i${i}` }));
    const second = Array.from({ length: 16 }, (_, i) => ({ id: `j${i}` }));
    const { client } = fake([
      { body: { $total: 216, $next: "/sales_invoices?page=2&items_per_page=200", $items: first } },
      { body: { $total: 216, $next: null, $items: second } },
    ]);
    expect(await client.list("sales_invoices")).toHaveLength(216);
  });
});
