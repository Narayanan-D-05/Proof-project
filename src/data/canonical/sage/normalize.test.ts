import { describe, expect, it } from "vitest";
import { validateFinanceSet } from "../../../lib/check/validate";
import { SageError } from "./errors";
import { isCashAccount, money, normalizeAccount, normalizeBankEntry, normalizeInvoice, normalizeParty } from "./normalize";
import type { SageBankAccount, SageContact, SageInvoice, SageLedgerAccount, SageLedgerEntry } from "./raw/types";

// Shapes copied from real responses of a UK Accounting Standard trial business.
const ref = (id: string, displayed_as = id) => ({ id, displayed_as });

const account = (over: Partial<SageLedgerAccount> = {}): SageLedgerAccount => ({
  id: "acc7550",
  name: "Computer & Software",
  nominal_code: 7550,
  ledger_account_group: ref("EXPENSE"),
  ledger_account_type: ref("OVERHEADS"),
  updated_at: "2026-12-03T15:16:02Z",
  ...over,
});

const contact = (over: Partial<SageContact> = {}): SageContact => ({
  id: "con1",
  name: "Cloudy Software Ltd",
  contact_types: [ref("VENDOR")],
  updated_at: "2026-12-03T22:00:00Z",
  ...over,
});

const invoice = (over: Partial<SageInvoice> = {}): SageInvoice => ({
  id: "inv1",
  displayed_as: "SI-1",
  contact: ref("con1"),
  date: "2026-10-01",
  due_date: "2026-10-31",
  total_amount: "1200.0",
  outstanding_amount: "700.0",
  currency: ref("GBP"),
  status: ref("PART_PAID"),
  invoice_lines: [{ id: "l1", description: "Work", ledger_account: ref("acc4000"), net_amount: "1000.0" }],
  updated_at: "2026-12-03T17:50:49Z",
  ...over,
});

const entry = (over: Partial<SageLedgerEntry> = {}): SageLedgerEntry => ({
  id: "e1",
  date: "2025-12-31",
  debit: "55.0",
  credit: "0.0",
  deleted: false,
  description: null,
  contact: null,
  transaction: ref("t1", "56956"),
  ...over,
});

const fails = (fn: () => unknown, pattern: RegExp) => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SageError);
    expect((err as SageError).message).toMatch(pattern);
    return;
  }
  throw new Error("expected a SageError, nothing was thrown");
};

describe("money", () => {
  it("reads Sage's decimal strings and rounds to cents", () => {
    expect(money("x", "f", "55.0")).toBe(55);
    expect(money("x", "f", "-127305.34")).toBe(-127305.34);
    expect(money("x", "f", "0.1")).toBe(0.1);
  });
  it("never turns a missing or junk amount into 0", () => {
    fails(() => money("x", "total_amount", undefined), /missing/);
    fails(() => money("x", "total_amount", null), /missing/);
    fails(() => money("x", "total_amount", ""), /missing/);
    fails(() => money("x", "total_amount", "n/a"), /not a number/);
  });
});

describe("accounts", () => {
  it("maps Sage's account groups onto the five canonical types", () => {
    const type = (group: string) => normalizeAccount(account({ ledger_account_group: ref(group) })).type;
    expect(["ASSET", "LIABILITY", "CAPITAL", "INCOME", "EXPENSE"].map(type)).toEqual(["asset", "liability", "equity", "income", "expense"]);
  });
  it("keeps the name Sage gives, so 'software' can match it, and the id rule", () => {
    const a = normalizeAccount(account());
    expect(a).toMatchObject({ id: "sage:acc7550", sourceId: "acc7550", name: "Computer & Software", code: "7550", type: "expense" });
  });
  it("leaves the code absent when Sage has none, and fails on an unknown group", () => {
    expect("code" in normalizeAccount(account({ nominal_code: null }))).toBe(false);
    fails(() => normalizeAccount(account({ ledger_account_group: ref("MYSTERY") })), /unknown account group/);
    fails(() => normalizeAccount(account({ name: "" })), /name is missing/);
  });
});

describe("parties", () => {
  it("maps CUSTOMER, VENDOR and both, and leaves the email absent", () => {
    expect(normalizeParty(contact({ contact_types: [ref("CUSTOMER")] })).kind).toBe("customer");
    expect(normalizeParty(contact()).kind).toBe("supplier");
    expect(normalizeParty(contact({ contact_types: [ref("CUSTOMER"), ref("VENDOR")] })).kind).toBe("both");
    expect("email" in normalizeParty(contact())).toBe(false);
  });
  it("fails on a contact that is neither", () => {
    fails(() => normalizeParty(contact({ contact_types: [] })), /neither/);
  });
});

describe("invoices", () => {
  it("keeps total and outstanding exactly as Sage reports them, and line net before VAT", () => {
    const inv = normalizeInvoice(invoice(), "sales");
    expect(inv).toMatchObject({
      id: "sage:inv1",
      kind: "sales",
      partyId: "sage:con1",
      number: "SI-1",
      date: "2026-10-01",
      dueDate: "2026-10-31",
      status: "part_paid",
      currency: "GBP",
      total: 1200,
      outstanding: 700,
      lines: [{ description: "Work", accountId: "sage:acc4000", net: 1000 }],
    });
  });
  it("maps every Sage status, void included", () => {
    const status = (s: string) => normalizeInvoice(invoice({ status: ref(s) }), "sales").status;
    expect(["DRAFT", "UNPAID", "PART_PAID", "PAID", "VOID"].map(status)).toEqual(["draft", "unpaid", "part_paid", "paid", "void"]);
  });
  it("leaves a missing due date ABSENT, not null, empty or a guess", () => {
    for (const due of [null, undefined]) {
      const inv = normalizeInvoice(invoice({ due_date: due }), "sales");
      expect("dueDate" in inv).toBe(false);
    }
  });
  it("leaves the number and updated-at absent when Sage has none", () => {
    const inv = normalizeInvoice(invoice({ displayed_as: undefined, updated_at: undefined }), "sales");
    expect("number" in inv).toBe(false);
    expect("sourceUpdatedAt" in inv).toBe(false);
  });
  it("fails, rather than guesses, on an unknown status, a missing amount, currency or customer", () => {
    fails(() => normalizeInvoice(invoice({ status: ref("SPECIAL") }), "sales"), /unknown status/);
    fails(() => normalizeInvoice(invoice({ outstanding_amount: null }), "sales"), /outstanding_amount is missing/);
    fails(() => normalizeInvoice(invoice({ currency: null }), "sales"), /currency is missing/);
    fails(() => normalizeInvoice(invoice({ contact: null }), "sales"), /contact is missing/);
    fails(() => normalizeInvoice(invoice({ date: "03/10/2026" }), "sales"), /not a YYYY-MM-DD/);
  });
  it("keeps the ledger account of each purchase line so software spend can be found", () => {
    const inv = normalizeInvoice(invoice({ invoice_lines: [{ description: "Annual software subscription", ledger_account: ref("acc7550"), net_amount: "250.0" }] }), "purchase");
    expect(inv.lines).toEqual([{ description: "Annual software subscription", accountId: "sage:acc7550", net: 250 }]);
  });
});

describe("bank movements", () => {
  it("makes a debit money in and a credit money out, with the sum of both preserved", () => {
    expect(normalizeBankEntry(entry({ debit: "55.0", credit: "0.0" }), "bank1", "GBP").amount).toBe(55);
    expect(normalizeBankEntry(entry({ debit: "0.0", credit: "370.71" }), "bank1", "GBP").amount).toBe(-370.71);
  });
  it("posts against the bank's ledger account and uses Sage's own text", () => {
    const t = normalizeBankEntry(entry(), "bank1", "GBP");
    expect(t).toMatchObject({ id: "sage:e1", bankAccountId: "sage:bank1", currency: "GBP", description: "56956" });
    expect("partyId" in t).toBe(false);
  });
  it("names a payment after its contact when Sage gives it no text, and fails when there is nothing at all", () => {
    const payment = entry({ transaction: ref("t2", null as unknown as string), contact: ref("con9", "Concept Stationery Supplies (CON001)") });
    const t = normalizeBankEntry(payment, "bank1", "GBP");
    expect(t.description).toBe("Concept Stationery Supplies (CON001)");
    expect(t.partyId).toBe("sage:con9");
    fails(() => normalizeBankEntry(entry({ transaction: null, contact: null }), "bank1", "GBP"), /description, transaction or contact name/);
  });
  it("does not count a credit card as cash", () => {
    const bank = (type: string): SageBankAccount => ({ id: "b", bank_account_type: ref(type), ledger_account: ref("l") });
    expect(isCashAccount(bank("CHECKING"))).toBe(true);
    expect(isCashAccount(bank("CASH_IN_HAND"))).toBe(true);
    expect(isCashAccount(bank("CREDIT_CARD"))).toBe(false);
  });
});

describe("the whole mapped set", () => {
  it("passes the kit's own validator with no errors", () => {
    const set = {
      accounts: [normalizeAccount(account()), normalizeAccount(account({ id: "bank1", name: "Bank Account", ledger_account_group: ref("ASSET") })), normalizeAccount(account({ id: "acc4000", name: "Sales", ledger_account_group: ref("INCOME") }))],
      parties: [normalizeParty(contact())],
      invoices: [normalizeInvoice(invoice(), "sales"), normalizeInvoice(invoice({ id: "inv2", due_date: null, status: ref("VOID"), outstanding_amount: "0.0" }), "sales")],
      bankTransactions: [normalizeBankEntry(entry(), "bank1", "GBP")],
    };
    const result = validateFinanceSet({ source: "sage", syncedAt: "2026-12-04T00:00:00Z", ...set });
    expect(result.errors).toEqual([]);
  });
});
