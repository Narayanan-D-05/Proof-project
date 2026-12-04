/**
 * Sage to canonical. Pure: no I/O, the only file that knows both shapes.
 *
 * The rule that matters most: a field Sage cannot supply is ABSENT in the
 * canonical record, never defaulted. A due date Sage does not hold stays
 * missing; so does an updated-at. A REQUIRED field that is missing, a status or
 * account group this code does not know, or an amount that is not a plain
 * number is an error, not a guess: a wrong figure that reads as fact is worse
 * than a failed sync that keeps the old data.
 *
 * Amounts: Sage sends strings like "55.0". `total` and `outstanding` are kept
 * exactly as Sage reports them (never recomputed from payments or credits);
 * line `net` is Sage's net_amount, before VAT.
 */

import type { BankTransaction, Invoice, InvoiceLine, LedgerAccount, Party } from "../types";
import { SageError } from "./errors";
import type {
  SageBankAccount,
  SageContact,
  SageInvoice,
  SageLedgerAccount,
  SageLedgerEntry,
  SageRef,
} from "./raw/types";

export const cid = (sourceId: string): string => `sage:${sourceId}`;

const bad = (what: string, why: string): never => {
  throw new SageError("data", `${what}: ${why}`);
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function text(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

function need(what: string, field: string, v: unknown): string {
  return text(v) ?? bad(what, `required field ${field} is missing`);
}

function date(what: string, field: string, v: unknown): string {
  const s = need(what, field, v);
  return ISO_DATE.test(s) ? s : bad(what, `${field} "${s}" is not a YYYY-MM-DD date`);
}

/** A plain decimal number, rounded to cents. Never `|| 0`: a missing amount is an error. */
export function money(what: string, field: string, v: unknown): number {
  const s = typeof v === "number" ? String(v) : need(what, field, v);
  if (!/^-?\d+(\.\d+)?$/.test(s.trim())) bad(what, `${field} "${s}" is not a number`);
  return Math.round(Number(s) * 100) / 100;
}

function refId(what: string, field: string, ref: SageRef | null | undefined): string {
  return need(what, field, ref?.id);
}

const GROUPS: Record<string, LedgerAccount["type"]> = {
  ASSET: "asset",
  LIABILITY: "liability",
  CAPITAL: "equity",
  INCOME: "income",
  EXPENSE: "expense",
};

export function normalizeAccount(raw: SageLedgerAccount): LedgerAccount {
  const what = `ledger account ${raw.id}`;
  const group = refId(what, "ledger_account_group", raw.ledger_account_group);
  const type = GROUPS[group] ?? bad(what, `unknown account group "${group}"`);
  const out: LedgerAccount = {
    id: cid(raw.id),
    source: "sage",
    sourceId: raw.id,
    name: need(what, "name", raw.name),
    type,
  };
  if (raw.nominal_code !== null && raw.nominal_code !== undefined && String(raw.nominal_code).trim() !== "") out.code = String(raw.nominal_code);
  if (text(raw.updated_at)) out.sourceUpdatedAt = raw.updated_at;
  return out;
}

export function normalizeParty(raw: SageContact): Party {
  const what = `contact ${raw.id}`;
  const types = new Set((raw.contact_types ?? []).map((t) => t.id));
  const customer = types.has("CUSTOMER");
  const supplier = types.has("VENDOR");
  if (!customer && !supplier) bad(what, "is neither a CUSTOMER nor a VENDOR");
  const out: Party = {
    id: cid(raw.id),
    source: "sage",
    sourceId: raw.id,
    name: need(what, "name", raw.name),
    kind: customer && supplier ? "both" : customer ? "customer" : "supplier",
  };
  // Sage's contact list carries no email; it stays absent rather than being fetched per contact.
  if (text(raw.updated_at)) out.sourceUpdatedAt = raw.updated_at;
  return out;
}

const STATUS: Record<string, Invoice["status"]> = {
  DRAFT: "draft",
  UNPAID: "unpaid",
  PART_PAID: "part_paid",
  PAID: "paid",
  VOID: "void",
};

export function normalizeInvoice(raw: SageInvoice, kind: Invoice["kind"]): Invoice {
  const what = `${kind} invoice ${raw.id}`;
  const statusId = refId(what, "status", raw.status);
  const status = STATUS[statusId] ?? bad(what, `unknown status "${statusId}"`);
  if (!Array.isArray(raw.invoice_lines)) bad(what, "required field invoice_lines is missing");
  const lines: InvoiceLine[] = (raw.invoice_lines ?? []).map((l, i) => {
    const lw = `${what} line ${i + 1}`;
    return {
      description: text(l.description) ?? need(lw, "description", (l as { displayed_as?: string }).displayed_as),
      accountId: cid(refId(lw, "ledger_account", l.ledger_account)),
      net: money(lw, "net_amount", l.net_amount),
    };
  });
  const out: Invoice = {
    id: cid(raw.id),
    source: "sage",
    sourceId: raw.id,
    kind,
    partyId: cid(refId(what, "contact", raw.contact)),
    date: date(what, "date", raw.date),
    status,
    currency: refId(what, "currency", raw.currency),
    total: money(what, "total_amount", raw.total_amount),
    outstanding: money(what, "outstanding_amount", raw.outstanding_amount),
    lines,
  };
  const number = text(raw.displayed_as);
  if (number) out.number = number;
  if (raw.due_date !== null && raw.due_date !== undefined) out.dueDate = date(what, "due_date", raw.due_date);
  if (text(raw.updated_at)) out.sourceUpdatedAt = raw.updated_at;
  return out;
}

/** Bank accounts that count as cash. A credit card is a liability, not cash. */
export const isCashAccount = (b: SageBankAccount): boolean => b.bank_account_type?.id !== "CREDIT_CARD" && Boolean(b.ledger_account?.id);

/**
 * One ledger entry on a bank account's ledger account becomes one bank
 * movement. Sage posts a bank account as an asset: debit is money in
 * (positive), credit is money out (negative). Summed per account these equal
 * the balance Sage itself shows. Opening balances arrive the same way.
 */
export function normalizeBankEntry(raw: SageLedgerEntry, bankLedgerId: string, currency: string): BankTransaction {
  const what = `bank entry ${raw.id}`;
  const debit = money(what, "debit", raw.debit);
  const credit = money(what, "credit", raw.credit);
  const out: BankTransaction = {
    id: cid(raw.id),
    source: "sage",
    sourceId: raw.id,
    bankAccountId: cid(bankLedgerId),
    date: date(what, "date", raw.date),
    amount: Math.round((debit - credit) * 100) / 100,
    currency,
    // Payments carry no text of their own; they name the contact. That is Sage's own text, not an invented label.
    description: text(raw.description) ?? text(raw.transaction?.displayed_as) ?? need(what, "description, transaction or contact name", raw.contact?.displayed_as),
  };
  if (raw.contact?.id) out.partyId = cid(raw.contact.id);
  if (text(raw.updated_at)) out.sourceUpdatedAt = raw.updated_at;
  return out;
}
