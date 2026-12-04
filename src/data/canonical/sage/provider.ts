/**
 * The Sage provider: the one object the registry hands to the rest of the app.
 * It wires client + normalize and adds two guards.
 *
 * Guard 1, health: says which business is connected and whether its
 * subscription is active, or exactly what is wrong (including "reconnect").
 *
 * Guard 2, empty results: the kit's sync accepts an empty list as a success and
 * replaces the stored records with it. A Sage that suddenly returns nothing
 * where records were on file is far more likely a fault than a business that
 * deleted everything, so that case throws and the previous snapshot stays.
 *
 * Cash: Sage has no bank-transactions endpoint. Each bank account's ledger
 * entries are used instead (opening balances included); summed per account
 * they equal the balance Sage shows. Credit cards are left out of cash.
 */

import { readStore } from "../../../lib/store/store";
import type { FinanceProvider } from "../providers/types";
import { SageClient } from "./client";
import { SageError, describe } from "./errors";
import {
  isCashAccount,
  normalizeAccount,
  normalizeBankEntry,
  normalizeInvoice,
  normalizeParty,
} from "./normalize";
import type {
  SageBankAccount,
  SageContact,
  SageFinancialSettings,
  SageInvoice,
  SageLedgerAccount,
  SageLedgerEntry,
} from "./raw/types";

type Collection = "accounts" | "parties" | "invoices" | "bankTransactions";

async function notEmptyIfPreviouslyFull<T>(name: Collection, next: T[]): Promise<T[]> {
  if (next.length > 0) return next;
  const before = (await readStore()).finance[name].length;
  if (before > 0) {
    throw new SageError("shape", `Sage returned no ${name} but ${before} are on file; keeping the old data instead of replacing it with nothing`);
  }
  return next;
}

export const sageProvider: FinanceProvider = {
  source: "sage",

  async health() {
    try {
      const client = new SageClient();
      if (!client.businessId) {
        const all = await client.businesses();
        return { ok: false, detail: `config: SAGE_BUSINESS_ID is not set; this login can reach ${all.length} business(es): ${all.map((b) => `${b.displayed_as} (${b.id})`).join(", ")}` };
      }
      const b = await client.business();
      const sub = b.subscriptions?.find((s) => s.active) ?? b.subscriptions?.[0];
      if (!sub?.active) return { ok: false, detail: `Business "${b.displayed_as}" (${b.id}) has no active Sage subscription` };
      return { ok: true, detail: `Connected to "${b.displayed_as}" (${b.id}), subscription ${sub.id} ${sub.status ?? "active"}` };
    } catch (err) {
      const kind = err instanceof SageError ? err.kind : "unknown";
      return { ok: false, detail: `${kind}: ${describe(err)}` };
    }
  },

  async accounts() {
    const raw = await new SageClient().list<SageLedgerAccount>("ledger_accounts", { attributes: "all" });
    return notEmptyIfPreviouslyFull("accounts", raw.map(normalizeAccount));
  },

  async parties() {
    const raw = await new SageClient().list<SageContact>("contacts", { attributes: "all" });
    return notEmptyIfPreviouslyFull("parties", raw.map(normalizeParty));
  },

  async invoices() {
    const client = new SageClient();
    // Both lists at once: invoices are the slowest pull, and the client retries a 429.
    const [sales, purchases] = await Promise.all([
      client.list<SageInvoice>("sales_invoices", { attributes: "all" }),
      client.list<SageInvoice>("purchase_invoices", { attributes: "all" }),
    ]);
    const all = [...sales.map((r) => normalizeInvoice(r, "sales")), ...purchases.map((r) => normalizeInvoice(r, "purchase"))];
    return notEmptyIfPreviouslyFull("invoices", all);
  },

  async bankTransactions() {
    const client = new SageClient();
    const settings = await client.get<SageFinancialSettings>("financial_settings");
    const base = settings.base_currency?.id;
    if (!base) throw new SageError("data", "financial_settings has no base_currency, so bank amounts have no currency");
    const banks = (await client.list<SageBankAccount>("bank_accounts", { attributes: "all" })).filter(isCashAccount);
    const out = [];
    for (const bank of banks) {
      const ledgerId = bank.ledger_account?.id as string;
      const entries = await client.list<SageLedgerEntry>("ledger_entries", { ledger_account_id: ledgerId, attributes: "all" });
      for (const e of entries) {
        if (e.deleted === true) continue;
        out.push(normalizeBankEntry(e, ledgerId, bank.currency?.id ?? base));
      }
    }
    return notEmptyIfPreviouslyFull("bankTransactions", out);
  },
};
