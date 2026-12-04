/**
 * The Sage HTTP client. Knows the base URL, the bearer token and the business
 * header, timeouts, retries and paging. Returns raw API shapes and nothing else;
 * the meaning of a record lives in normalize.ts.
 *
 * Rules it keeps:
 *  - A 401 refreshes the token once and retries; a second 401 is an error.
 *  - 429 and 5xx are retried a few times, honouring Retry-After. Then it throws.
 *  - A list is followed through every $next. A duplicate id, a page that fails,
 *    or a count that disagrees with $total throws: half a list is not a list.
 *  - An error is never turned into an empty list.
 */

import { authConfigFromEnv, getAccessToken, type SageAuthConfig } from "./auth";
import { SageError, describe } from "./errors";
import type { SageBusiness, SageEnvelope } from "./raw/types";

export const BASE_URL = "https://api.accounting.sage.com/v3.1/";
const TIMEOUT_MS = 20_000;
const MAX_RETRIES = 3;
const PAGE_SIZE = 200;
/** A guard against a link loop, far above any real business. */
const MAX_PAGES = 1000;

export interface SageClientOptions {
  config?: SageAuthConfig;
  businessId?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Replaces the token lookup; for tests. */
  token?: (force: boolean) => Promise<string>;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class SageClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly token: (force: boolean) => Promise<string>;
  readonly businessId: string | undefined;

  constructor(opts: SageClientOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? wait;
    this.token = opts.token ?? ((force) => getAccessToken(opts.config ?? authConfigFromEnv(), force));
    this.businessId = (opts.businessId ?? process.env.SAGE_BUSINESS_ID)?.trim() || undefined;
  }

  /** A full URL under the Sage base, from a path or from a $next link. Refuses any other host. */
  private resolve(pathOrLink: string): string {
    if (/^https?:\/\//i.test(pathOrLink)) {
      const u = new URL(pathOrLink);
      if (u.origin !== new URL(BASE_URL).origin) throw new SageError("shape", `Sage sent a link to another host: ${u.origin}`);
      return u.toString();
    }
    // "$next" looks like "/sales_invoices?page=2"; the base already ends in /v3.1/.
    return BASE_URL + pathOrLink.replace(/^\/+/, "").replace(/^v3\.1\//, "");
  }

  async get<T>(pathOrLink: string, opts: { business?: boolean } = {}): Promise<T> {
    const url = this.resolve(pathOrLink);
    const needsBusiness = opts.business !== false;
    if (needsBusiness && !this.businessId) {
      throw new SageError("config", "SAGE_BUSINESS_ID is not set. Run npm run sage:auth and copy your business id into .env.");
    }
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${await this.token(false)}`,
        Accept: "application/json",
      };
      if (needsBusiness) headers["X-Business"] = this.businessId as string;

      let res: Response;
      try {
        res = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch (err) {
        // A read can be repeated safely, so a slow or dropped answer is retried a few times first.
        if (attempt < MAX_RETRIES) {
          await this.sleep(500 * 2 ** attempt);
          continue;
        }
        if (err instanceof Error && err.name === "TimeoutError") throw new SageError("timeout", `Sage did not answer within ${TIMEOUT_MS / 1000}s after ${MAX_RETRIES + 1} tries: ${pathOnly(url)}`);
        throw new SageError("network", `Could not reach Sage: ${describe(err)}`);
      }

      if (res.status === 401 && !refreshed) {
        refreshed = true;
        await this.token(true); // refresh; the next loop reads the new token from disk
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        throw new SageError("auth", `Sage rejected the login or business for ${pathOnly(url)} (HTTP ${res.status})`, res.status);
      }
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
        const after = Number(res.headers.get("retry-after"));
        await this.sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1000 : 500 * 2 ** attempt);
        continue;
      }
      if (!res.ok) throw new SageError("http", `Sage answered ${pathOnly(url)} with HTTP ${res.status}`, res.status);
      const text = await res.text().catch(() => "");
      try {
        return JSON.parse(text) as T;
      } catch {
        if (attempt < MAX_RETRIES) {
          await this.sleep(500 * 2 ** attempt); // a truncated or error-page answer is worth another try
          continue;
        }
        const what =`HTTP ${res.status}, ${res.headers.get("content-type") ?? "no content-type"}, ${text.length} bytes, starts: ${JSON.stringify(text.slice(0, 80))}`;
        throw new SageError("shape", `Sage answered ${pathOnly(url)} with something that is not JSON (${what})`);
      }
    }
  }

  /** Every item of a list endpoint, following $next. Fails on duplicates or a count that does not add up. */
  async list<T extends { id: string }>(path: string, query: Record<string, string> = {}): Promise<T[]> {
    const q = new URLSearchParams({ items_per_page: String(PAGE_SIZE), ...query });
    let next: string | null = `${path}?${q.toString()}`;
    const items: T[] = [];
    const seen = new Set<string>();
    let total: number | undefined;
    for (let page = 1; next; page++) {
      if (page > MAX_PAGES) throw new SageError("shape", `${path} went past ${MAX_PAGES} pages; stopping`);
      const body: SageEnvelope<T> = await this.get<SageEnvelope<T>>(next);
      if (!Array.isArray(body?.$items)) throw new SageError("shape", `${path} page ${page} has no $items array`);
      total ??= typeof body.$total === "number" ? body.$total : undefined;
      for (const item of body.$items) {
        if (typeof item?.id !== "string" || !item.id) throw new SageError("shape", `${path} page ${page} holds a record without an id`);
        if (seen.has(item.id)) throw new SageError("data", `${path} returned the id ${item.id} twice; the pull is inconsistent`);
        seen.add(item.id);
        items.push(item);
      }
      next = typeof body.$next === "string" && body.$next ? body.$next : null;
    }
    if (total !== undefined && total !== items.length) {
      throw new SageError("data", `${path}: Sage reported ${total} records but ${items.length} arrived; the pull is incomplete or changed mid-way`);
    }
    return items;
  }

  /** Businesses this login can reach. The one call that takes no X-Business header. */
  async businesses(): Promise<SageBusiness[]> {
    const body = await this.get<SageEnvelope<SageBusiness>>("businesses", { business: false });
    if (!Array.isArray(body?.$items)) throw new SageError("shape", "The businesses answer has no $items array");
    return body.$items;
  }

  async business(): Promise<SageBusiness> {
    return this.get<SageBusiness>(`businesses/${this.businessId}`, { business: false });
  }
}

function pathOnly(url: string): string {
  const u = new URL(url);
  return u.pathname.replace(/^\/v3\.1/, "");
}
