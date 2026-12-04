/**
 * Sage Accounting API v3.1 shapes, as the API returns them. Only the fields the
 * connector reads are listed. Sage sends money as strings ("55.0"), so they are
 * typed as strings here and parsed strictly in normalize.ts.
 *
 * Verified against real responses from a UK Accounting Standard trial business:
 * sales and purchase invoices (see sage-fixtures.ts). The other shapes are
 * marked where they were checked.
 */

export interface SageEnvelope<T> {
  $total?: number;
  $page?: number;
  $next?: string | null;
  $back?: string | null;
  $itemsPerPage?: number;
  $items: T[];
}

/** A reference to another Sage record. */
export interface SageRef {
  id: string;
  displayed_as?: string;
}

export interface SageBusiness {
  id: string;
  displayed_as: string;
  name?: string;
  subscriptions?: { id: string; active?: boolean; status?: string }[];
}

export interface SageInvoiceLine {
  id?: string;
  description?: string | null;
  ledger_account?: SageRef | null;
  net_amount?: string | null;
  total_amount?: string | null;
}

/** One body for sales_invoices and purchase_invoices; they share these fields. */
export interface SageInvoice {
  id: string;
  updated_at?: string;
  contact?: SageRef | null;
  displayed_as?: string;
  invoice_number?: string | number | null;
  /** On purchase invoices the supplier's number is `reference`/`vendor_reference`. */
  reference?: string | null;
  date?: string | null;
  due_date?: string | null;
  total_amount?: string | null;
  outstanding_amount?: string | null;
  currency?: SageRef | null;
  status?: SageRef | null;
  invoice_lines?: SageInvoiceLine[] | null;
}

/** Verified on the trial: ledger_account_group.id is ASSET | LIABILITY | CAPITAL | INCOME | EXPENSE. */
export interface SageLedgerAccount {
  id: string;
  displayed_as?: string;
  name?: string | null;
  nominal_code?: number | string | null;
  ledger_account_group?: SageRef | null;
  ledger_account_type?: SageRef | null;
  updated_at?: string;
}

/** Verified: `ledger_account` is the chart entry the bank's movements post to; `balance` is Sage's own figure. */
export interface SageBankAccount {
  id: string;
  displayed_as?: string;
  ledger_account?: SageRef | null;
  bank_account_type?: SageRef | null;
  is_active?: boolean;
  balance?: string | null;
  currency?: SageRef | null;
}

/** Verified: contact_types ids are CUSTOMER and VENDOR. The list carries no email. */
export interface SageContact {
  id: string;
  displayed_as?: string;
  name?: string | null;
  contact_types?: SageRef[] | null;
  updated_at?: string;
}

/** Verified: one row per posting to a ledger account. Sage has no bank_transactions endpoint (404). */
export interface SageLedgerEntry {
  id: string;
  date?: string | null;
  debit?: string | null;
  credit?: string | null;
  deleted?: boolean;
  description?: string | null;
  contact?: SageRef | null;
  transaction?: SageRef | null;
  updated_at?: string;
}

export interface SageFinancialSettings {
  base_currency?: SageRef | null;
}
