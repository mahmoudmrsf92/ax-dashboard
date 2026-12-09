// Update AX snapshot — Dynamics 365 Finance & Operations (AX) OData -> encrypted snap.json
// No external dependencies: built-in fetch / crypto / zlib only.
// Credentials come ONLY from environment variables (GitHub Secrets in Actions):
//   AX_TENANT_ID, AX_CLIENT_ID, AX_CLIENT_SECRET, AX_SERVER, DASHBOARD_PASSWORD
// Never print tokens, secrets, or credential values. Log only counts and entity names.
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { writeFileSync, readFileSync, existsSync } from "node:fs";

const REQUIRED = ["AX_TENANT_ID", "AX_CLIENT_ID", "AX_CLIENT_SECRET", "AX_SERVER", "DASHBOARD_PASSWORD"];
for (const name of REQUIRED) {
  if (!process.env[name]) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
}
const TENANT = process.env.AX_TENANT_ID;
const CLIENT_ID = process.env.AX_CLIENT_ID;
const CLIENT_SECRET = process.env.AX_CLIENT_SECRET;
const SERVER = process.env.AX_SERVER.replace(/\/$/, "");
const PASSWORD = process.env.DASHBOARD_PASSWORD;
const RUN = process.env.GITHUB_RUN_NUMBER || "1";

// --- Performance / observability (run #2 fix) ---
// Run #2 went silent for 18 minutes after SalesOrderHeaders: it fetched
// SalesOrderLines for ALL time with select=(none) (full-entity payloads,
// $top=10000, no per-page logs, no timeout) after the 400s had forced every
// entity onto the slow fallback. Fix: lean $select first, $top=5000,
// per-page progress, 60s per-request timeout, per-entity row cap, and
// 2026+ date filters in the query (HIST owns pre-2026 in the client).
const REQUEST_TIMEOUT_MS = 60000;
const PAGE_TOP = 5000;
const MAX_ROWS_PER_ENTITY = 200000;
const LIVE_FROM = "2026-01-01"; // updater only needs 2026+; HIST owns <2026

// --- STOP ORDER (2026-12-09, Mahmoud: "وقف الباقي" / "هات داتا العملا بس") ---
// CUSTOMERS-ONLY RUN: this run fetches CustomersV3 ONLY. Sales, purchases,
// inventory, VendTrans and supplier statements are PAUSED, not deleted —
// their code is intact below and is skipped via the CUSTOMERS_ONLY guards.
// To bring everything back, set CUSTOMERS_ONLY = false and re-run.
// The other tabs stay in the page; they simply show no new data until then.
const CUSTOMERS_ONLY = true;
const PAUSED_ENTITIES = ["sales", "purchases", "inventory", "suppliers", "salesYears", "monthly"];
const elapsed = (t0) => ((Date.now() - t0) / 1000).toFixed(1) + "s";
async function fetchWithTimeout(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function cairoNow() {
  return new Date().toLocaleString("en-CA", { timeZone: "Africa/Cairo", hour12: false })
    .replace(", ", " ").slice(0, 16);
}

async function odataErrorText(res) {
  // Read the FULL OData error body — F&O returns the real reason here
  // (e.g. "Could not find a property named 'SalesOrderDate' on type
  // 'Microsoft.Dynamics.DataEntities.SalesOrderLine'"), never just a status.
  // Truncated only for log size; never contains tokens or secrets.
  try {
    const txt = await res.text();
    if (!txt) return `HTTP ${res.status} (empty body)`;
    let msg = txt;
    try {
      const j = JSON.parse(txt);
      const inner = j?.error?.innererror?.message;
      const main = j?.error?.message;
      if (main || inner) msg = [main, inner].filter(Boolean).join(" | ");
    } catch { /* not JSON — keep raw text */ }
    return `HTTP ${res.status}: ${String(msg).slice(0, 2000)}`;
  } catch {
    return `HTTP ${res.status} (unreadable body)`;
  }
}

async function getToken() {
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    resource: SERVER,
  });
  const res = await fetch(`https://login.microsoftonline.com/${TENANT}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) throw new Error(`Token request failed: ${await odataErrorText(res)}`);
  const data = await res.json();
  if (!data.access_token) throw new Error("Token response had no access_token");
  return data.access_token;
}

// Resilient OData fetch: try collections in order, and for each collection try
// $select variants in order (full -> minimal -> no $select). First HTTP 200
// wins. On every failure the FULL OData error body is logged, so the next
// Actions log shows WHY, not just "HTTP 400". Never throws for an entity —
// returns { rows, ok, collection, selectUsed, errors } so the caller can
// publish a partial snapshot instead of failing the whole run.
async function fetchEntityResilient(token, label, collections, selects, opts = {}) {
  // opts: { filter?: string, maxRows?: number }
  // Tries collections x $select variants in order (lean first, select=(none)
  // LAST and only as fallback — it returns full-entity payloads and is slow).
  // First HTTP 200 wins. Logs progress on EVERY page, elapsed time, and the
  // FULL OData error body on every failure. Never throws: returns
  // { rows, ok, collection, selectUsed, errors, capped } so the caller can
  // publish a partial snapshot instead of failing the whole run.
  // If a $filter is given and every filtered variant returns 0 rows, retries
  // once without the filter (a date field may be sparsely populated) and logs
  // a warning — an empty result must never silently wipe the dashboard.
  const maxRows = opts.maxRows || MAX_ROWS_PER_ENTITY;
  async function attempt(filter) {
    const errors = [];
    for (const collection of collections) {
      for (const select of selects) {
        const params = new URLSearchParams();
        if (select) params.set("$select", select);
        params.set("$top", String(PAGE_TOP));
        params.set("cross-company", "true");
        if (filter) params.set("$filter", filter);
        const base = `${SERVER}/data/${collection}?${params.toString()}`;
        const rows = [];
        let next = base;
        let page = 0;
        let ok = true;
        let capped = false;
        const t0 = Date.now();
        try {
          while (next) {
            page++;
            let res;
            try {
              res = await fetchWithTimeout(next, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
            } catch (e) {
              const msg = e && e.name === "AbortError" ? `request timed out after ${REQUEST_TIMEOUT_MS / 1000}s` : (e && e.message ? e.message : String(e));
              errors.push(`${collection} select=${select || "(none)"} -> timeout/network: ${msg}`);
              console.log(`OData ${label} try ${collection} select=${select || "(none)"} failed (timeout/network): ${msg}`);
              ok = false; break;
            }
            if (!res.ok) {
              const err = await odataErrorText(res);
              errors.push(`${collection} select=${select || "(none)"} -> ${err}`);
              console.log(`OData ${label} try ${collection} select=${select || "(none)"} failed: ${err}`);
              ok = false; break;
            }
            const data = await res.json();
            const chunk = Array.isArray(data.value) ? data.value : [];
            rows.push(...chunk);
            console.log(`${label}: page ${page}, ${rows.length} rows so far (${elapsed(t0)}) via ${collection} select=${select || "(none)"}${filter ? " filter=" + filter : ""}`);
            if (rows.length >= maxRows) {
              capped = true;
              console.log(`WARNING ${label}: hit row cap ${maxRows} — stopping pagination, snapshot will be PARTIAL for this entity`);
              next = null; break;
            }
            next = data["@odata.nextLink"] || null;
          }
        } catch (e) {
          errors.push(`${collection} select=${select || "(none)"} -> ${e && e.message ? e.message : e}`);
          console.log(`OData ${label} try ${collection} failed (network/parse): ${e && e.message ? e.message : e}`);
          ok = false;
        }
        if (ok) {
          if (!select) console.log(`WARNING ${label}: using select=(none) fallback on ${collection} — full-entity payload, slow by design`);
          console.log(`${label}: DONE ${rows.length} rows via ${collection} select=${select || "(none)"} in ${elapsed(t0)}${capped ? " (CAPPED)" : ""}`);
          return { rows, ok: true, collection, selectUsed: select, errors, capped };
        }
      }
    }
    return { rows: [], ok: false, collection: null, selectUsed: null, errors, capped: false };
  }
  const t0 = Date.now();
  console.log(`Fetching ${label}...${opts.filter ? " filter=" + opts.filter : ""}`);
  let r = await attempt(opts.filter || null);
  if (r.ok && r.rows.length === 0 && opts.filter) {
    console.log(`WARNING ${label}: date filter returned 0 rows — retrying WITHOUT filter (date field may be sparsely populated)`);
    r = await attempt(null);
  }
  if (!r.ok && opts.filter) {
    // A bad filter (e.g. date-literal syntax the server rejects) must not
    // fail the whole entity: every variant above carried the same filter.
    console.log(`WARNING ${label}: all filtered variants failed — retrying WITHOUT filter`);
    r = await attempt(null);
  }
  if (!r.ok) console.log(`OData ${label}: ALL variants failed in ${elapsed(t0)}. Errors: ${r.errors.join(" ;; ")}`);
  return r;
}

async function fetchAll(token, entity, select) {
  // Backwards-compatible wrapper kept for call sites that expect rows only.
  // Prefer fetchEntityResilient for new code: this wrapper logs the full
  // OData error body before throwing.
  const r = await fetchEntityResilient(token, entity, [entity], select ? [select, null] : [null]);
  if (!r.ok) throw new Error(`OData ${entity} failed: ${r.errors.join(" ;; ")}`);
  return r.rows;
}

// Pick the first present field from a row (OData property names vary by
// entity version — e.g. VendorAccountNumber vs VendorAccount, ProductNumber
// vs ItemNumber). Returns undefined when none is present.
function pick(r, ...names) {
  for (const n of names) {
    const v = r?.[n];
    if (v != null && v !== "") return v;
  }
  return undefined;
}


// --- Vendor transactions (VendTrans) — the full supplier statement ---
// Payments DEFINITELY exist in AX: they live in the VendTrans table — one row
// per posted AP amount (invoice, payment, credit note), fields AccountNum,
// TransDate, TransType, AmountCur, AmountMST, Invoice, Voucher, SettleAmountMST,
// Closed, DueDate. Invoices and payments carry opposite signs in AmountMST,
// so balances are straight sums.
// There is NO standard OData public entity named exactly VendTrans /
// VendTransOpen out-of-the-box, BUT these public entities DO expose VendTrans
// data. Tried in order; the FIRST entity that returns usable rows wins.
// NOTE on OData collection names: VendTransBiEntity's collection is the PLURAL
// "VendTransBiEntities" (https://<env>/data/VendTransBiEntities), so both the
// plural and singular forms are tried for each entity.
// TransType is the LedgerTransType enum (stored as a number in OData, sometimes
// serialised as a string): 0 None, 1 Transfer, 2 Sales, 3 Purch, 4 Invent,
// 5 Production, 6 Project, 7 Interest, 8 Cust, 9 ExchAdjustment, 10 SummedUp,
// 11 Payroll, 12 FixedAssets, 13 CollectionLetter, 14 Vend, 15 Payment, 16 Tax,
// 17 Bank, 18 Conversion, 19 BillOfExchange, 20 PromissoryNote, 21 Cost,
// 22 Work, 23 Fee, 24 Settlement, 25 Allocation, 26 Elimination,
// 27 CashDiscount, 28 OverUnder, 29 PennyDifference, 30 CrossCompanySettlement,
// 31 PurchReq, 32 InflationAdjustment_MX, 33 PurchAdvanceApplication,
// 34 ConversionReporting, 35 WriteOff, 36 GeneralJournal, ...
// So: 15 Payment / 24 Settlement / 19 BillOfExchange = payment,
// 14 Vend / 3 Purch = invoice, 27 CashDiscount / 35 WriteOff = credit (reduces
// what is owed). String forms ("Payment", "Vend", "Purch", ...) are handled too.
const VENDTRANS_ATTEMPTS = [
  { label: "VendTransBiEntity", collections: ["VendTransBiEntities", "VendTransBiEntity"] },
  { label: "CustVendTrans", collections: ["CustVendTrans", "CustVendTransEntities"] },
  { label: "VendTransCDREntity", collections: ["VendTransCDREntities", "VendTransCDREntity"] },
  { label: "VendorPaymentJournalLineSettledInvoiceEntity", collections: ["VendorPaymentJournalLineSettledInvoiceEntities", "VendorPaymentJournalLineSettledInvoiceEntity"] },
  { label: "VendPaymentBIVendTransOpen", collections: ["VendPaymentBIVendTransOpen", "VendPaymentBIVendTransOpenEntities"] },
  { label: "VendorInvoiceTransactions", collections: ["VendorInvoiceTransactions", "VendorInvoiceTransactionsEntities"] },
  { label: "VendInvoiceJour", collections: ["VendInvoiceJour", "VendInvoiceJours"] },
];
const VENDTRANS_SELECTS = [
  "AccountNum,TransDate,TransType,AmountCur,AmountMST,Invoice,Voucher,DueDate,SettleAmountCur,SettleAmountMST,Closed,CurrencyCode,PaymMode,PaymReference,Txt", // NOTE: no DataAreaId — not a selectable OData property (live 400, run #2)
  "AccountNum,TransDate,TransType,AmountMST,Invoice,Voucher",
  "AccountNum,TransDate,TransType,AmountCur",
  null, // full entity, no $select — last resort if a field in the list is missing
];
function vtAccount(r) {
  return r.AccountNum || r.VendorAccount || r.Account || r.VendAccount || r.CustomerVendorAccount || r.AccountNumDisplay || "";
}
function vtDateStr(r) {
  const v = r.TransDate || r.TransactionDate || r.Date || r.TransDateTime;
  if (!v) return "";
  const d = parseDate(v);
  return d ? d.toISOString().slice(0, 10) : String(v).slice(0, 10);
}
function vtAmount(r) {
  // Prefer company currency; fall back to transaction currency. Amounts are
  // kept with the sign AX stored (do NOT invent a sign here).
  // NOTE: Number(null) is 0, so null/empty must be excluded explicitly.
  for (const k of ["AmountMST", "AmountCur", "Amount"]) {
    const v = r[k];
    if (v != null && v !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return 0;
}
function vtIsCancelled(r) {
  const c = r.Cancel ?? r.Cancelled;
  return c === 1 || c === "1" || c === true || c === "Yes" || c === "yes";
}
function vtIsVcheck(r) {
  const hay = [r.PaymMode, r.PaymReference, r.Txt, r.Voucher, r.Invoice, r.DocumentNum, r.JournalNum]
    .filter(Boolean).join(" ").toLowerCase();
  return hay.includes("vcheck");
}
function vtKind(r) {
  // Returns canonical kind: "Payment" | "Invoice" | "Credit" | "Other".
  const raw = r.TransType ?? r.TransactionType ?? r.Type ?? r.LedgerTransType;
  const txt = [r.PaymMode, r.PaymReference, r.Txt].filter(Boolean).join(" ").toLowerCase();
  const isVcheck = vtIsVcheck(r);
  if (raw != null && raw !== "") {
    const s = String(raw).trim();
    const n = Number(s);
    if (Number.isFinite(n) && String(n) === s) {
      if (n === 15 || n === 24 || n === 19) return "Payment";
      if (n === 14 || n === 3) return "Invoice";
      if (n === 27 || n === 35) return "Credit";
      if (n === 36) return (r.Invoice ? "Invoice" : "Other");
      return "Other";
    }
    const low = s.toLowerCase().replace(/^.*['"]/, "").replace(/['"]$/, "");
    if (/payment|paym|vcheck|check|settle|billofexchange/.test(low) || isVcheck) return "Payment";
    if (/credit|return|revers|correct|writeoff|cashdiscount/.test(low)) return "Credit";
    if (/invoice|purch|apchv|veninv|^vend$/.test(low)) return "Invoice";
    if (/^vend/.test(low)) return "Invoice";
    if (/generaljournal|transfer|interest|tax|fee|sales|cust/.test(low)) return "Other";
  }
  if (isVcheck) return "Payment";
  if (/payment|paym|settle/.test(txt)) return "Payment";
  if (r.Invoice) return "Invoice"; // Invoice field is empty on payment rows (per VendTrans docs)
  if (r.PaymMode || r.PaymId) return "Payment";
  return "Other";
}
async function fetchAllTry(token, collection, select, filter, label = "VendTrans") {
  // Paged fetch with 60s per-request timeout, $top=5000, per-page progress
  // and a row cap. Throws on HTTP error (caller logs the full OData body).
  const params = new URLSearchParams();
  if (select) params.set("$select", select);
  params.set("$top", String(PAGE_TOP));
  params.set("cross-company", "true");
  if (filter) params.set("$filter", filter);
  let url = `${SERVER}/data/${collection}?${params.toString()}`;
  const rows = [];
  let page = 0;
  const t0 = Date.now();
  while (url) {
    page++;
    let res;
    try {
      res = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
    } catch (e) {
      if (e && e.name === "AbortError") throw new Error(`request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`);
      throw e;
    }
    if (!res.ok) throw new Error(await odataErrorText(res));
    const data = await res.json();
    const chunk = Array.isArray(data.value) ? data.value : [];
    rows.push(...chunk);
    console.log(`${label} ${collection}: page ${page}, ${rows.length} rows so far (${elapsed(t0)})`);
    if (rows.length >= MAX_ROWS_PER_ENTITY) {
      console.log(`WARNING ${label} ${collection}: hit row cap ${MAX_ROWS_PER_ENTITY} — stopping pagination`);
      break;
    }
    url = data["@odata.nextLink"] || null;
  }
  return rows;
}
// Try the VendTrans-exposing entities in order. Returns the FIRST entity that
// returns usable rows (rows with vendor account + date + amount). If the first
// entity returns rows but most are unusable (missing fields), the next entity
// is tried and the more usable result wins; the attempt is logged either way.
async function fetchVendorTransactions(token) {
  // Tries entities in order; FIRST entity with usable rows wins. Tries the
  // 2026+ date filter FIRST (TransDate ge 2026-01-01 — pre-2026 is HIST/Drive
  // in the client); if NO entity returns usable filtered rows, retries the
  // whole list WITHOUT the filter and logs a warning, so a sparsely populated
  // TransDate can never silently wipe pre-2026 supplier history.
  const VT_FILTER = `TransDate ge ${LIVE_FROM}`;
  for (const filter of [VT_FILTER, null]) {
    if (filter === null) console.log("WARNING VendTrans: date filter returned nothing usable — retrying WITHOUT TransDate filter");
    const tried = [];
    let best = null;
    for (const attempt of VENDTRANS_ATTEMPTS) {
      for (const collection of attempt.collections) {
        for (const select of VENDTRANS_SELECTS) {
          let rows;
          try {
            rows = await fetchAllTry(token, collection, select, filter);
          } catch (e) {
            console.log(`VendTrans try ${collection} select=${select ? "listed" : "none"}${filter ? " filter=" + filter : ""} failed: ${e && e.message ? e.message : e}`);
            continue;
          }
          tried.push(collection);
          if (!rows.length) { console.log(`VendTrans try ${collection}: 0 rows`); continue; }
          const usable = rows.filter((r) => vtAccount(r) && vtDateStr(r) && (r.AmountMST != null || r.AmountCur != null || r.Amount != null)).length;
          const ratio = usable / rows.length;
          console.log(`VendTrans try ${collection} (${attempt.label}): ${rows.length} rows, usable ${usable} (${Math.round(ratio * 100)}%)${filter ? " filter=" + filter : ""}`);
          const cand = { label: attempt.label, collection, rows, usable, total: rows.length, ratio };
          if (!best || cand.usable > best.usable) best = cand;
          if (ratio >= 0.8) return { ...cand, tried, filterUsed: filter };
          break; // a select worked for this collection — do not retry other selects
        }
        if (best && best.ratio >= 0.8) break;
      }
      if (best && best.ratio >= 0.8) break;
    }
    if (best && best.usable > 0) return { ...best, tried, filterUsed: filter };
    console.log(`VendTrans pass filter=${filter || "(none)"}: no usable rows from ${tried.join(", ") || "any entity"}`);
  }
  console.log(`PAYMENTS_ENTITY_NOT_FOUND: tried ${VENDTRANS_ATTEMPTS.map((a) => a.label).join(", ")} — no VendTrans entity returned usable rows. Ask the AX admin to publish a custom VendTrans entity or check <AX_SERVER>/data/$metadata.`);
  return { label: null, collection: null, rows: [], usable: 0, total: 0, ratio: 0, tried: [], filterUsed: null };
}

// --- Customer transactions (CustTrans) — مديونية العملاء ---
// Same pattern as VendTrans, mirrored: CustTrans holds one row per posted AR
// amount (invoice, receipt/payment, credit note), fields AccountNum,
// TransDate, TransType, AmountCur, AmountMST, Invoice, Voucher, SettleAmountMST,
// Closed, DueDate. Invoices and receipts carry opposite signs in AmountMST,
// so the outstanding balance is a straight signed sum.
// Verified (Microsoft Learn / Dr Dynamics): CustTransBiEntity is the read-only
// BI/analytics entity for CustTrans, OData collection "CustTransBiEntities"
// (https://<env>/data/CustTransBiEntities), 96 fields including AccountNum,
// AmountCur, AmountMST, TransDate, TransType, Invoice, Voucher, DueDate,
// SettleAmountMST, Closed, CurrencyCode. There is no standard OData entity
// named exactly "CustTrans" out-of-the-box — the BI/CDR entities below expose it.
// TransType is the SAME LedgerTransType enum as VendTrans (stored as a number,
// sometimes serialised as a string): for CUSTOMERS, invoice = 2 Sales / 8 Cust,
// receipt (payment from customer) = 15 Payment / 24 Settlement /
// 19 BillOfExchange, credit = 27 CashDiscount / 35 WriteOff. Community confirms
// "Posted payment information is stored in CustTrans … filter by
// TransType = Payment" and "Invoices are also stored in CustTrans".
// BALANCE RULE — pre-2026 rows are OPENING BALANCES: unlike sales rows (where
// HIST owns <2026), a customer balance must include every open item, whatever
// its date. So the fetch below does TWO passes and dedupes: pass 1 with
// TransDate ge 2026-01-01 (live detail), pass 2 WITHOUT the filter (collects
// pre-2026 rows for the balance). Pre-2026 rows are counted in
// pre2026RowsIncluded and included in balances, never excluded from them.
const CUSTTRANS_ATTEMPTS = [
  { label: "CustTransBiEntity", collections: ["CustTransBiEntities", "CustTransBiEntity"] },
  { label: "CustVendTrans", collections: ["CustVendTrans", "CustVendTransEntities"] },
  { label: "CustTransCDREntity", collections: ["CustTransCDREntities", "CustTransCDREntity"] },
  { label: "CustTransEntity", collections: ["CustTransEntities", "CustTransEntity"] },
  { label: "BusinessDocumentCustTransEntity", collections: ["BusinessDocumentCustTransEntities", "BusinessDocumentCustTransEntity"] },
  { label: "CustomerInvoiceTransactions", collections: ["CustomerInvoiceTransactions", "CustomerInvoiceTransactionsEntities"] },
  { label: "CustInvoiceJour", collections: ["CustInvoiceJour", "CustInvoiceJours"] },
];
const CUSTTRANS_SELECTS = [
  "AccountNum,TransDate,TransType,AmountCur,AmountMST,Invoice,Voucher,DueDate,SettleAmountCur,SettleAmountMST,Closed,CurrencyCode,PaymMode,PaymReference,Txt", // NOTE: no DataAreaId — not a selectable OData property (live 400 on other entities)
  "AccountNum,TransDate,TransType,AmountMST,Invoice,Voucher",
  "AccountNum,TransDate,TransType,AmountCur",
  null, // full entity, no $select — last resort if a field in the list is missing
];
function ctAccount(r) {
  return r.AccountNum || r.CustomerAccount || r.Account || r.CustAccount || r.CustomerVendorAccount || "";
}
function ctDateStr(r) {
  const v = r.TransDate || r.TransactionDate || r.Date || r.TransDateTime;
  if (!v) return "";
  const d = parseDate(v);
  return d ? d.toISOString().slice(0, 10) : String(v).slice(0, 10);
}
function ctAmount(r) {
  // Same as vtAmount: prefer AmountMST, fall back to AmountCur; keep the sign
  // AX stored. Number(null) is 0, so null/empty must be excluded explicitly.
  for (const k of ["AmountMST", "AmountCur", "Amount"]) {
    const v = r[k];
    if (v != null && v !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return 0;
}
function ctIsCancelled(r) {
  // CustTrans uses CancelledPayment (not Cancel); accept all spellings.
  const c = r.CancelledPayment ?? r.Cancel ?? r.Cancelled;
  return c === 1 || c === "1" || c === true || c === "Yes" || c === "yes";
}
function ctKind(r) {
  // Returns canonical kind: "Payment" (receipt from customer) | "Invoice" |
  // "Credit" | "Other". Same LedgerTransType enum as VendTrans, with the
  // customer-side invoice codes: 2 Sales / 8 Cust = invoice (VendTrans used
  // 14 Vend / 3 Purch for the vendor side).
  const raw = r.TransType ?? r.TransactionType ?? r.Type ?? r.LedgerTransType;
  const txt = [r.PaymMode, r.PaymReference, r.Txt].filter(Boolean).join(" ").toLowerCase();
  if (raw != null && raw !== "") {
    const s = String(raw).trim();
    const n = Number(s);
    if (Number.isFinite(n) && String(n) === s) {
      if (n === 15 || n === 24 || n === 19) return "Payment";
      if (n === 2 || n === 8) return "Invoice";
      if (n === 27 || n === 35) return "Credit";
      if (n === 36) return (r.Invoice ? "Invoice" : "Other");
      return "Other";
    }
    const low = s.toLowerCase().replace(/^.*['"]/, "").replace(/['"]$/, "");
    if (/payment|receipt|paym|settle|billofexchange/.test(low)) return "Payment";
    if (/credit|return|revers|correct|writeoff|cashdiscount/.test(low)) return "Credit";
    if (/invoice|^sales$|^cust$/.test(low)) return "Invoice";
    if (/generaljournal|transfer|interest|tax|fee|vend|purch/.test(low)) return "Other";
  }
  if (/payment|receipt|paym|settle/.test(txt)) return "Payment";
  if (r.Invoice) return "Invoice"; // Invoice field is empty on payment rows (same as VendTrans)
  if (r.PaymMode || r.PaymId) return "Payment";
  return "Other";
}
async function fetchCustomerTransactions(token) {
  // Two passes, deduped by (account, date, voucher, invoice, amount):
  // pass 1 with TransDate ge 2026-01-01 (live detail), pass 2 WITHOUT the
  // filter (collects pre-2026 rows — they are OPENING BALANCES and must be
  // included in balances, never excluded). Each pass tries the CustTrans
  // entities in order; the first entity with >=80% usable rows wins the pass.
  // Returns merged rows from both passes.
  const CT_FILTER = `TransDate ge ${LIVE_FROM}`;
  const seen = new Set();
  const merged = [];
  let bestLabel = null, bestCollection = null;
  const triedAll = [];
  for (const filter of [CT_FILTER, null]) {
    let best = null;
    for (const attempt of CUSTTRANS_ATTEMPTS) {
      for (const collection of attempt.collections) {
        for (const select of CUSTTRANS_SELECTS) {
          let rows;
          try {
            rows = await fetchAllTry(token, collection, select, filter, "CustTrans");
          } catch (e) {
            console.log(`CustTrans try ${collection} select=${select ? "listed" : "none"}${filter ? " filter=" + filter : ""} failed: ${e && e.message ? e.message : e}`);
            continue;
          }
          triedAll.push(collection);
          if (!rows.length) { console.log(`CustTrans try ${collection}: 0 rows`); continue; }
          const usable = rows.filter((r) => ctAccount(r) && ctDateStr(r) && (r.AmountMST != null || r.AmountCur != null || r.Amount != null)).length;
          const ratio = usable / rows.length;
          console.log(`CustTrans try ${collection} (${attempt.label}): ${rows.length} rows, usable ${usable} (${Math.round(ratio * 100)}%)${filter ? " filter=" + filter : ""}`);
          const cand = { label: attempt.label, collection, rows, usable, total: rows.length, ratio };
          if (!best || cand.usable > best.usable) best = cand;
          if (ratio >= 0.8) break; // a select worked for this collection — do not retry other selects
        }
        if (best && best.ratio >= 0.8) break;
      }
      if (best && best.ratio >= 0.8) break;
    }
    if (best && best.usable > 0) {
      if (!bestLabel) { bestLabel = best.label; bestCollection = best.collection; }
      let added = 0;
      for (const r of best.rows) {
        const key = [ctAccount(r), ctDateStr(r), r.Voucher || "", r.Invoice || "", ctAmount(r)].join("|");
        if (seen.has(key)) continue;
        seen.add(key); merged.push(r); added++;
      }
      console.log(`CustTrans pass filter=${filter || "(none)"}: merged ${added} new rows (total ${merged.length}) from ${best.collection}`);
      if (filter === null) break; // unfiltered pass done — we have everything
      // else continue to the unfiltered pass to collect pre-2026 opening balances
    } else {
      console.log(`CustTrans pass filter=${filter || "(none)"}: no usable rows from ${triedAll.join(", ") || "any entity"}`);
      if (filter === null) break;
    }
  }
  if (!merged.length) {
    console.log(`CUSTTRANS_ENTITY_NOT_FOUND: tried ${CUSTTRANS_ATTEMPTS.map((a) => a.label).join(", ")} — no CustTrans entity returned usable rows. Ask the AX admin to publish a custom CustTrans entity or check <AX_SERVER>/data/$metadata. Balances will show "—".`);
    return { label: null, collection: null, rows: [], usable: 0, total: 0, ratio: 0, tried: triedAll, pre2026RowsIncluded: 0 };
  }
  const pre2026RowsIncluded = merged.filter((r) => {
    const d = parseDate(ctDateStr(r));
    return d && d.getUTCFullYear() < 2026;
  }).length;
  console.log(`CustTrans merged: ${merged.length} rows via ${bestLabel} (${bestCollection}), pre-2026 rows included in balances: ${pre2026RowsIncluded}`);
  return { label: bestLabel, collection: bestCollection, rows: merged, usable: merged.length, total: merged.length, ratio: 1, tried: triedAll, pre2026RowsIncluded };
}

function parseDate(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }

async function main() {
  const token = await getToken();
  console.log("Token acquired.");

  // --- Resilient fetches. Every entity tries collections x $select variants
  // and NEVER throws: a failed entity is recorded in failedEntities and the
  // run publishes a partial snapshot instead of exiting with no snap.json.
  // Only a token failure, or NO entity returning data at all, exits 1.
  const failedEntities = [];
  function track(label, r) { if (!r.ok) failedEntities.push(label); return r.rows; }

  // --- CUSTOMERS FIRST — this run's priority (Mahmoud: customers only, now). ---
  // ALL customers, master data, NO date filter. Fields verified from Microsoft
  // Learn (Customers V3 entity, OData public collection CustomersV3, entity
  // CustomerV3): CustomerAccount = PK, OrganizationName = org name (Customer
  // definitions calls it NAME), CustomerGroupId, SaleCurrencyCode (spelled
  // Sale-, not Sales-), PaymentTerms, PaymentMethod, PartyType,
  // PersonFirstName/PersonLastName, AddressCity, AddressCountryRegionId,
  // AddressDescription. NO DataAreaId in any $select (live 400 on other
  // entities — system field, not selectable). No Status/Blocked or phone field
  // exists on CustomersV3 — status shows PartyType, contact shows address.
  const customers = track("CustomersV3", await fetchEntityResilient(token, "CustomersV3",
    ["CustomersV3", "Customers", "CustomersV2"],
    ["CustomerAccount,OrganizationName,CustomerGroupId,SaleCurrencyCode,PaymentTerms,PaymentMethod,PartyType,PersonFirstName,PersonLastName,AddressCity,AddressCountryRegionId,AddressDescription",
     "CustomerAccount,OrganizationName",
     null]));
  const _custSeen = new Map();
  const customersRows = customers
    .map((r) => {
      const account = pick(r, "CustomerAccount", "CustomerNumber", "AccountNum", "CustomerId") || "";
      if (!account || _custSeen.has(account)) return null;
      _custSeen.set(account, true);
      const personName = [pick(r, "PersonFirstName"), pick(r, "PersonMiddleName"), pick(r, "PersonLastName")].filter(Boolean).join(" ");
      const name = pick(r, "OrganizationName", "Name", "CustomerName", "Organization", "SearchName") || personName || account;
      const contact = pick(r, "AddressDescription", "Phone", "PrimaryPhone", "Telephone", "Address") ||
        [pick(r, "AddressCity"), pick(r, "AddressState"), pick(r, "AddressCountryRegionId"), pick(r, "AddressZipCode")].filter(Boolean).join("، ") || "—";
      return [
        account,
        name,
        pick(r, "CustomerGroupId", "CustomerGroup", "GroupId") || "—",
        pick(r, "PaymentTerms", "PaymTermId", "TermsOfPayment") || "—",
        pick(r, "SaleCurrencyCode", "SalesCurrencyCode", "CurrencyCode", "Currency") || "—",
        pick(r, "Blocked", "Status", "PartyType") || "—",
        contact,
      ];
    })
    .filter(Boolean)
    .sort((a, b) => String(a[1]).localeCompare(String(b[1]), "ar"));
  const customersCount = customersRows.length;
  console.log(`Customers aggregated: ${customersCount} customersRows (CustomersV3, no date filter — master data)`);
  if (CUSTOMERS_ONLY) console.log(`CUSTOMERS-ONLY RUN: ${PAUSED_ENTITIES.join(", ")} paused (code kept) — other tabs will show no new data until CUSTOMERS_ONLY=false.`);

  // --- COMPANIES (legal entities) — "انت شايف كام شركه في الapi ده" ---
  // Companies are global, not per-company, so NO date filter; cross-company
  // is passed by fetchEntityResilient like every other entity.
  // Verified: CompaniesV2 is the standard "Legal entities" data entity
  // (CompanyInfo table underneath; a company ID is the 4-char DataArea, e.g.
  // USMF). CompanyInfoCDREntity is a verified read-only entity for the same
  // table: OData collection CompanyInfoCDREntities, key field DataArea
  // ("Company ID of the legal entity", SelectableDataArea) and Name (full
  // party name, mandatory, DirPartyName).
  // NOTE the distinction that bit us before: DataAreaId (with "Id") 400s as
  // a $select property on other entities — DataArea (without "Id") is the
  // documented field name here, and the resilient fetcher falls through to
  // "Name" then no $select if it 400s on CompaniesV2 anyway, so a wrong
  // field name can never fail this fetch. Company names/codes are business
  // data, not secrets — logging them is fine.
  const companiesRes = await fetchEntityResilient(token, "Companies",
    ["CompaniesV2", "Companies", "CompanyInfoCDREntities", "LegalEntities"],
    ["DataArea,Name", "Name", null]);
  if (!companiesRes.ok) failedEntities.push("Companies");
  const companiesSource = companiesRes.ok ? companiesRes.collection : null;
  const _coSeen = new Map();
  const companies = companiesRes.rows
    .map((r) => {
      const code = pick(r, "DataArea", "CompanyCode", "CompanyId", "LegalEntityId", "Id", "Code", "Name") || "";
      const name = pick(r, "Name", "LegalEntityName", "CompanyName", "DBA", "NameAlias") || code;
      if (!code) return null;
      if (_coSeen.has(code)) return null;
      _coSeen.set(code, true);
      return [code, name];
    })
    .filter(Boolean)
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]), "en"));
  const companiesCount = companies.length;
  console.log(`Companies: ${companiesCount} rows via ${companiesSource || "(none — failed)"}`);
  for (const [code, name] of companies) console.log(`Company: ${code} — ${name}`);
  if (!companiesSource) console.log("Companies unavailable: no Companies entity returned usable rows — customers still publish; per-company split needs DataAreaId, which is not selectable in CustomersV3.");

  // --- مديونية العملاء (customer outstanding balance) — from CustTrans ---
  // Balance per customer = total invoices − total receipts, from CustTrans
  // (NOT from sales orders — only posted transactions count). Sign is decided
  // FROM THE DATA, same as VendTrans: invoices and receipts carry opposite
  // signs in AmountMST, so signed sums are taken first and magnitudes are
  // used for the totals (invoices=|invSigned|, receipts=|paySigned|,
  // balance=invoices−receipts). Credit rows carry the opposite sign to
  // invoices, so adding their signed amount reduces the invoice total.
  // Pre-2026 CustTrans rows are OPENING BALANCES and ARE included in the
  // balance (see fetchCustomerTransactions — two passes, deduped).
  // customersRows get an 8th element: balance (number) or null when no
  // CustTrans source worked — the client shows "—", NEVER zero, in that case.
  const custTrans = await fetchCustomerTransactions(token);
  const custTransSource = custTrans.label || null;
  let custTransRows = [];
  let custTransSigns = null;
  let totalDebt = null;
  let debtorsCount = 0;
  if (custTransSource) {
    const classified = [];
    let cancelled = 0, skipped = 0;
    const kindCount = {};
    for (const r of custTrans.rows) {
      if (ctIsCancelled(r)) { cancelled++; continue; }
      const acct = ctAccount(r);
      const dstr = ctDateStr(r);
      if (!acct || !dstr) { skipped++; continue; }
      const kind = ctKind(r);
      kindCount[kind] = (kindCount[kind] || 0) + 1;
      classified.push({ acct, dstr, kind, amtMST: ctAmount(r), amtCur: num(r.AmountCur), invoice: r.Invoice || "", voucher: r.Voucher || "", due: r.DueDate ? String(r.DueDate).slice(0, 10) : "", settled: num(r.SettleAmountMST ?? r.SettleAmountCur), closed: r.Closed ? String(r.Closed).slice(0, 10) : "" });
    }
    console.log(`CustTrans classified: ${JSON.stringify(kindCount)} cancelled=${cancelled} skipped(no acct/date)=${skipped} pre2026RowsIncluded=${custTrans.pre2026RowsIncluded}`);
    const invSignedBy = new Map(); // account -> signed sum (invoice + credit rows)
    const paySignedBy = new Map(); // account -> signed sum (receipt rows)
    let invSignedTotal = 0, paySignedTotal = 0;
    for (const c of classified) {
      if (c.kind === "Payment") {
        paySignedBy.set(c.acct, (paySignedBy.get(c.acct) || 0) + c.amtMST);
        paySignedTotal += c.amtMST;
      } else if (c.kind === "Invoice" || c.kind === "Credit") {
        invSignedBy.set(c.acct, (invSignedBy.get(c.acct) || 0) + c.amtMST);
        invSignedTotal += c.amtMST;
      }
      // "Other" rows are kept in the detail table but do not enter totals.
    }
    const invSign = invSignedTotal === 0 ? 1 : Math.sign(invSignedTotal);
    const paySign = paySignedTotal === 0 ? 1 : Math.sign(paySignedTotal);
    custTransSigns = { inv: invSign, pay: paySign };
    console.log(`CustTrans sign decision: invSigned=${Math.round(invSignedTotal * 100) / 100} (sign ${invSign}) paySigned=${Math.round(paySignedTotal * 100) / 100} (sign ${paySign}) — totals use magnitudes, balance = invoices − receipts`);
    // Customer index map (account -> row in customersRows). Transactions for
    // accounts missing from the master list get a placeholder row so their
    // balance is never lost.
    const custIdxByAccount = new Map();
    customersRows.forEach((row, i) => custIdxByAccount.set(String(row[0]), i));
    let unknownAccounts = 0;
    const balanceByAccount = new Map();
    for (const acct of new Set([...invSignedBy.keys(), ...paySignedBy.keys()])) {
      const invoices = Math.abs(invSignedBy.get(acct) || 0);
      const receipts = Math.abs(paySignedBy.get(acct) || 0);
      balanceByAccount.set(acct, Math.round((invoices - receipts) * 100) / 100);
    }
    for (const [acct, balance] of balanceByAccount) {
      if (!custIdxByAccount.has(acct)) {
        unknownAccounts++;
        custIdxByAccount.set(acct, customersRows.length);
        customersRows.push([acct, acct, "—", "—", "—", "—", "—", balance]);
      } else {
        customersRows[custIdxByAccount.get(acct)][7] = balance;
      }
    }
    // Customers with no CustTrans rows owe nothing: balance 0 (real zero,
    // not "unknown" — the source worked).
    for (const row of customersRows) if (row[7] == null) row[7] = 0;
    custTransRows = classified
      .map((c) => [custIdxByAccount.get(c.acct), c.dstr, c.kind, c.invoice, c.voucher, Math.round(c.amtMST * 100) / 100, Math.round(c.amtCur * 100) / 100, c.due, Math.round(c.settled * 100) / 100, c.closed])
      .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[0] - b[0]));
    totalDebt = customersRows.reduce((a, r) => a + Math.max(0, num(r[7])), 0);
    totalDebt = Math.round(totalDebt * 100) / 100;
    debtorsCount = customersRows.filter((r) => num(r[7]) > 0).length;
    console.log(`CustTrans aggregates: custTransRows=${custTransRows.length} totalDebt=${totalDebt} debtors=${debtorsCount} unknownAccountsAdded=${unknownAccounts} customersCount=${customersRows.length}`);
  } else {
    // No CustTrans source: balances stay null — client shows "—", never 0.
    // Master data still publishes (partial, not exit 1).
    failedEntities.push("CustTrans");
    for (const row of customersRows) row[7] = null;
    console.log("CustTrans unavailable: balances null (shown as —), customers master data still publishing.");
  }

  // ROOT CAUSES (live evidence, runs #1-#2, + Microsoft Learn):
  // - Run #2: VendorName 400s on VendorV2 ("Could not find a property named
  //   'VendorName' on type 'Microsoft.Dynamics.DataEntities.VendorV2'") and
  //   ProductName 400s on ReleasedProductV2 — the name lives in
  //   OrganizationName (Vendors V2, mandatory) and in Products V2
  //   (ProductName, linked on ProductNumber); ReleasedProductV2's own name
  //   field is SearchName (Learn field list). DataAreaId 400s on
  //   SalesOrderHeaderV2 ("Could not find a property named 'DataAreaId'") —
  //   it is a system field, NEVER selectable in $select on any of these types.
  // - Run #2 then went SILENT for 18 min after SalesOrderHeaders (14670 rows):
  //   SalesOrderLines was fetched for ALL time with select=(none),
  //   $top=10000, no per-page log and no timeout. Fixed here with lean
  //   $select first, $top=5000, per-page logs, 60s timeouts, row caps and
  //   2026+ date filters in the query.
  // - Run #1's 400 (best evidence, Microsoft Learn):
  // "Sales order lines V2" OData public collection IS "SalesOrderLines"
  // (entity SalesOrderLine) — the collection name was NOT the problem.
  // The $select was: it asked for SalesOrderDate and CustomerAccount, which
  // are HEADER fields, not line fields. Learn lists the line fields as
  // InventoryLotId, DeliveryAddressLocationId, ItemNumber, LineAmount,
  // OrderedSalesQuantity, RequestedShippingDate, SalesOrderNumber, SalesPrice,
  // SalesUnitSymbol — no SalesOrderDate, no CustomerAccount. F&O OData
  // returns HTTP 400 for an unknown $select property, e.g.
  // "Could not find a property named 'SalesOrderDate' on type
  // 'Microsoft.Dynamics.DataEntities.SalesOrderLine'".
  // Fix: select only line fields, and get the order date from the HEADER
  // (SalesOrderHeadersV2), falling back to the line's RequestedShippingDate.
  // Same pattern everywhere: vendor/date live on the HEADER, not the line.
  // VendorsV2 key is VendorAccountNumber (not VendorAccount) and the name is
  // OrganizationName (not VendorName); ReleasedProductsV2 key is ItemNumber
  // (not ProductName — that lives on ProductsV2, linked on ProductNumber).
  // Inventory on-hand has
  // no standard public collection "InventoryOnHandAggregatedByWarehouse" in
  // many versions — the working collections are WarehousesOnHandV2 /
  // InventorySitesOnHandV2 — and on-hand entities carry no UnitCost.

  // Vendors / products first: they give names for vendor / family / material indexes.
  const vendors = CUSTOMERS_ONLY ? [] : track("VendorsV2", await fetchEntityResilient(token, "VendorsV2",
    ["VendorsV2", "Vendors"],
    ["VendorAccountNumber", "VendorAccountNumber,OrganizationName", null])); // NO DataAreaId, NO VendorName (both 400 live)
  const products = CUSTOMERS_ONLY ? [] : track("ReleasedProducts", await fetchEntityResilient(token, "ReleasedProducts",
    ["ReleasedProductsV2", "ReleasedProducts"],
    ["ItemNumber,ProductNumber", "ItemNumber,ProductNumber,SearchName,PrimaryVendorAccountNumber,UnitCost", null])); // NO ProductName here — it does not exist on ReleasedProductV2 (Learn); use ProductsV2 below
  const productsV2 = CUSTOMERS_ONLY ? [] : track("ProductsV2", await fetchEntityResilient(token, "ProductsV2",
    ["ProductsV2"],
    ["ProductNumber", "ProductNumber,ProductName", null]));

  const vendorIdx = new Map();
  const vendorList = [];
  for (const v of vendors) {
    const id = pick(v, "VendorAccountNumber", "VendorAccount", "AccountNum", "VendorId") || "";
    if (!id || vendorIdx.has(id)) continue;
    vendorIdx.set(id, vendorList.length);
    vendorList.push([id, pick(v, "OrganizationName", "VendorOrganizationName", "Name", "VendorName", "VendorSearchName", "SearchName") || id]);
  }
  const vendorOfItem = new Map(); // ItemNumber -> vendor id (filled from purchase lines below)
  const lastCostPre = new Map(); // UnitCost from ReleasedProductsV2, filled below
  const productName = new Map();
  const releasedPrimaryVendor = new Map(); // ItemNumber -> vendor account
  for (const p of products) {
    const item = pick(p, "ItemNumber", "ProductNumber");
    if (!item) continue;
    const nm = pick(p, "SearchName", "ProductSearchName");
    if (nm) productName.set(item, nm);
    const pv = pick(p, "PrimaryVendorAccountNumber");
    if (pv) releasedPrimaryVendor.set(item, pv);
    const uc = num(p.UnitCost);
    if (uc > 0 && !lastCostPre.has(item)) lastCostPre.set(item, uc); // UnitCost is a verified ReleasedProductsV2 field
  }
  for (const p of productsV2) {
    const pn = pick(p, "ProductNumber");
    const nm = pick(p, "ProductName", "ProductSearchName");
    if (pn && nm && !productName.has(pn)) productName.set(pn, nm);
  }

  // Sales order headers: date (+ customer) per SalesOrderNumber.
  const salesHeaders = CUSTOMERS_ONLY ? [] : track("SalesOrderHeaders", await fetchEntityResilient(token, "SalesOrderHeaders",
    ["SalesOrderHeadersV2", "SalesOrderHeaders"],
    ["SalesOrderNumber,RequestedReceiptDate", "SalesOrderNumber,RequestedReceiptDate,ConfirmedShippingDate,OrderingCustomerAccountNumber", null])); // NO DataAreaId (live 400 on SalesOrderHeaderV2)
  const salesHeaderDate = new Map();
  for (const h of salesHeaders) {
    const no = pick(h, "SalesOrderNumber");
    const d = pick(h, "RequestedReceiptDate", "ConfirmedShippingDate", "DeliveryDate", "RequestedShippingDate", "SalesOrderDate");
    if (no && d) salesHeaderDate.set(String(no), d);
  }

  // 2026+ ONLY in the query: HIST owns <2026 in the client, and 14670 headers
  // mean all-time lines would be enormous. Filtered first; if the filter
  // returns 0 rows the fetcher retries without it (see fetchEntityResilient).
  const salesLines = CUSTOMERS_ONLY ? [] : track("SalesOrderLines", await fetchEntityResilient(token, "SalesOrderLines",
    ["SalesOrderLines", "SalesOrderLinesV2"],
    ["SalesOrderNumber,ItemNumber,OrderedSalesQuantity,SalesPrice,LineAmount,RequestedShippingDate", "SalesOrderNumber,ItemNumber,OrderedSalesQuantity,SalesPrice,LineAmount", "SalesOrderNumber,ItemNumber,LineAmount", null],
    { filter: `RequestedShippingDate ge ${LIVE_FROM}` }));

  // Purchase order headers: vendor + date per PurchaseOrderNumber.
  const purchaseHeaders = CUSTOMERS_ONLY ? [] : track("PurchaseOrderHeaders", await fetchEntityResilient(token, "PurchaseOrderHeaders",
    ["PurchaseOrderHeadersV2", "PurchaseOrderHeaders"],
    ["PurchaseOrderNumber,OrderVendorAccountNumber", "PurchaseOrderNumber,OrderVendorAccountNumber,RequestedDeliveryDate", null])); // NO DataAreaId
  const purchaseHeader = new Map();
  for (const h of purchaseHeaders) {
    const no = pick(h, "PurchaseOrderNumber");
    if (!no) continue;
    purchaseHeader.set(String(no), {
      vendor: pick(h, "OrderVendorAccountNumber", "VendorAccount", "OrderAccount", "VendorAccountNumber"),
      date: pick(h, "RequestedDeliveryDate", "DeliveryDate", "RequestedReceiptDate", "PurchaseOrderDate"),
    });
  }

  const purchaseLines = CUSTOMERS_ONLY ? [] : track("PurchaseOrderLines", await fetchEntityResilient(token, "PurchaseOrderLines",
    ["PurchaseOrderLinesV2", "PurchaseOrderLines", "PurchaseOrderLine"],
    ["PurchaseOrderNumber,ItemNumber,OrderedPurchaseQuantity,PurchasePrice,LineAmount", "PurchaseOrderNumber,ItemNumber,OrderedPurchaseQuantity,PurchasePrice,LineAmount,RequestedDeliveryDate", "PurchaseOrderNumber,ItemNumber,LineAmount", null],
    { filter: `RequestedDeliveryDate ge ${LIVE_FROM}` }));

  const inventory = CUSTOMERS_ONLY ? [] : track("InventoryOnHand", await fetchEntityResilient(token, "InventoryOnHand",
    ["WarehousesOnHandV2", "InventorySitesOnHandV2", "InventoryOnHandAggregatedByWarehouse", "CDSInventoryOnHand"],
    ["ItemNumber,InventorySiteId,InventoryWarehouseId,AvailableOnHandQuantity,PhysicalQuantity", "ItemNumber,AvailableOnHandQuantity", null]));


  // Family / material: derived from the item number prefix when AX has no
  // explicit family field on these entities. Keep the indexes stable and
  // human-readable: family = first segment before "-" if present, else item.
  const families = [];
  const familyIdx = new Map();
  const materials = [];
  const materialIdx = new Map();
  function famOf(item) {
    const f = String(item || "").split("-")[0] || "عام";
    if (!familyIdx.has(f)) { familyIdx.set(f, families.length); families.push(f); }
    return familyIdx.get(f);
  }
  function matOf(item) {
    const m = String(item || "");
    if (!materialIdx.has(m)) { materialIdx.set(m, materials.length); materials.push(m); }
    return materialIdx.get(m);
  }
  // Vendor per item: PrimaryVendorAccountNumber from ReleasedProductsV2
  // first (verified field), then purchase lines (vendor lives on the HEADER).
  for (const [item, vend] of releasedPrimaryVendor) if (!vendorOfItem.has(item)) vendorOfItem.set(item, vend);
  // Vendor per item from purchase lines (most recent purchase wins for naming).
  // Vendor lives on the purchase HEADER, not the line.
  for (const l of purchaseLines) {
    const item = pick(l, "ItemNumber", "ProductNumber");
    const po = pick(l, "PurchaseOrderNumber");
    const vend = pick(l, "OrderVendorAccountNumber", "VendorAccount", "OrderAccount", "VendorAccountNumber")
      || (po != null ? purchaseHeader.get(String(po))?.vendor : undefined);
    if (item && vend) vendorOfItem.set(item, vend);
  }
  function vendorIndexFor(item, fallback) {
    const id = fallback || vendorOfItem.get(item) || "";
    if (!id) return 0;
    if (!vendorIdx.has(id)) { vendorIdx.set(id, vendorList.length); vendorList.push([id, id]); }
    return vendorIdx.get(id);
  }
  // Ensure vendor index 0 exists as a fallback label.
  if (vendorList.length === 0) vendorList.push(["—", "—"]);

  // Cost per item: last purchase price seen (used only when a sales line has
  // no cost of its own). Profit = sales - cost; null when no cost is known.
  const lastCost = new Map(lastCostPre); // seed: UnitCost from ReleasedProductsV2
  for (const l of purchaseLines) {
    const item = pick(l, "ItemNumber", "ProductNumber");
    if (item && num(l.PurchasePrice) > 0) lastCost.set(item, num(l.PurchasePrice));
  }

  const salesRows = [];
  for (const l of salesLines) {
    const item = pick(l, "ItemNumber", "ProductNumber") || "";
    const so = pick(l, "SalesOrderNumber");
    // Date: HEADER date first (line has no SalesOrderDate), then the line's
    // RequestedShippingDate, then any created timestamp.
    const d = parseDate(
      (so != null ? salesHeaderDate.get(String(so)) : undefined)
      || pick(l, "RequestedShippingDate", "RequestedReceiptDate", "ConfirmedShippingDate", "SalesOrderDate", "CreatedDateTime"));
    if (!d) continue;
    const qty = num(l.OrderedSalesQuantity);
    const sales = num(l.LineAmount) || qty * num(l.SalesPrice);
    if (!sales && !qty) continue;
    const costUnit = lastCost.get(item);
    const profit = costUnit != null ? sales - qty * costUnit : null;
    salesRows.push([
      d.getUTCFullYear(), d.getUTCMonth() + 1,
      vendorIndexFor(item, undefined),
      famOf(item), matOf(item),
      Math.round(sales * 100) / 100,
      profit == null ? null : Math.round(profit * 100) / 100,
    ]);
  }

  const purchaseRows = [];
  for (const l of purchaseLines) {
    const item = pick(l, "ItemNumber", "ProductNumber") || "";
    const po = pick(l, "PurchaseOrderNumber");
    const hdr = po != null ? purchaseHeader.get(String(po)) : undefined;
    const d = parseDate(
      hdr?.date
      || pick(l, "RequestedDeliveryDate", "DeliveryDate", "RequestedReceiptDate", "CreatedDateTime"));
    if (!d) continue;
    const qty = num(l.OrderedPurchaseQuantity);
    const amount = num(l.LineAmount) || qty * num(l.PurchasePrice);
    if (!amount && !qty) continue;
    purchaseRows.push([
      d.getUTCFullYear(), d.getUTCMonth() + 1,
      vendorIndexFor(item, pick(l, "OrderVendorAccountNumber", "VendorAccount", "OrderAccount") || hdr?.vendor),
      famOf(item), matOf(item),
      Math.round(amount * 100) / 100, Math.round(qty * 100) / 100,
    ]);
  }

  const inventoryRows = [];
  for (const r of inventory) {
    // On-hand entities carry no UnitCost in most versions — value is 0
    // unless a cost field happens to be present; quantity is the real data.
    const item = pick(r, "ItemNumber", "ProductNumber", "ItemId") || "—";
    const qty = num(pick(r, "AvailableOnHandQuantity", "PhysicalQuantity", "OnHandQuantity", "Quantity"));
    const unitCost = num(pick(r, "UnitCost", "CostPrice", "AverageCost"));
    const value = Math.round(qty * unitCost * 100) / 100;
    if (!qty && !value) continue;
    inventoryRows.push([
      item, famOf(item), matOf(item),
      [pick(r, "InventorySiteId", "InventSiteId", "SiteId"), pick(r, "InventoryWarehouseId", "InventLocationId", "WarehouseId")].filter(Boolean).join(" / ") || "—",
      Math.round(qty * 100) / 100, Math.round(unitCost * 100) / 100, value,
    ]);
  }

  // --- Supplier statements (كشوف الموردين) + sales-by-years live part ---
  // MERGE RULE (pre-2026 vs 2026+): HIST is the source of truth before 2026
  // for SALES. The updater therefore EXCLUDES y<2026 rows from salesYearsRows
  // — the client merges the embedded HIST_BOX (<2026) with these AX rows
  // (>=2026), deduped by (year,month,vendor,family,material).
  // For SUPPLIER STATEMENTS the rule is different: there is no encrypted HIST
  // for suppliers, and VendTrans IS the statement — so supplierRows /
  // supplierMonthlyRows / vendTransRows below cover ALL years from VendTrans.
  // Invoices = VendTrans invoice rows (signed AmountMST — APCHV/VENINV returns
  // and discounts already reduce them, same netting as the supplier dashboard:
  // registered purchases net of APCHV/VENINV returns and discounts).
  // Payments = VendTrans payment rows (TransType 15 Payment / 24 Settlement /
  // 19 BillOfExchange, or TransType text containing payment/Paym/VCHECK/check).
  // A returned VCHECK check SUBTRACTS from payments: if a VCHECK row's amount
  // has the same sign as normal payments it is flipped before summing, so it
  // reduces the payment total instead of adding a new payment. If AX already
  // stored it with the opposite sign, it is left as-is (it already subtracts).
  // Sign convention is decided FROM THE DATA, not assumed: invoices and
  // payments carry opposite signs in AmountMST, so signed sums are taken first
  // and magnitudes are used for the totals (invoices=|invSigned|,
  // payments=|paySigned|, balance=invoices-payments). The raw signed AmountMST
  // is kept untouched in vendTransRows, with vendTransSigns recorded so the
  // client can rebuild a running balance without inventing a sign.
  const vendTrans = CUSTOMERS_ONLY ? { label: null, collection: null, total: 0, usable: 0, rows: [], filterUsed: null } : await fetchVendorTransactions(token);
  const paymentsSource = vendTrans.label || null;
  console.log(`VendTrans source: ${paymentsSource || "NONE"} (${vendTrans.collection || "-"}) rows=${vendTrans.total} usable=${vendTrans.usable} filterUsed=${vendTrans.filterUsed || "(none)"}`);
  let supplierRows = [];
  let supplierMonthlyRows = [];
  let vendTransRows = [];
  let vendTransSigns = null;
  let pre2026Purchase = 0;
  if (paymentsSource) {
    // Classify VendTrans rows.
    const classified = [];
    let cancelled = 0, skipped = 0;
    const kindCount = {};
    for (const r of vendTrans.rows) {
      if (vtIsCancelled(r)) { cancelled++; continue; }
      const acct = vtAccount(r);
      const dstr = vtDateStr(r);
      if (!acct || !dstr) { skipped++; continue; }
      const kind = vtKind(r);
      kindCount[kind] = (kindCount[kind] || 0) + 1;
      classified.push({ acct, dstr, kind, amtMST: vtAmount(r), amtCur: num(r.AmountCur), invoice: r.Invoice || "", voucher: r.Voucher || "", due: r.DueDate ? String(r.DueDate).slice(0, 10) : "", settled: num(r.SettleAmountMST ?? r.SettleAmountCur), closed: r.Closed ? String(r.Closed).slice(0, 10) : "", vcheck: vtIsVcheck(r) });
    }
    console.log(`VendTrans classified: ${JSON.stringify(kindCount)} cancelled=${cancelled} skipped(no acct/date)=${skipped}`);
    // Normal payment sign: signed sum of non-VCHECK payment rows.
    const paySignedNoVcheck = classified.filter((c) => c.kind === "Payment" && !c.vcheck).reduce((a, c) => a + c.amtMST, 0);
    const normalPaySign = paySignedNoVcheck === 0 ? 1 : Math.sign(paySignedNoVcheck);
    let vcheckCount = 0, vcheckFlipped = 0;
    const invSignedBy = new Map(); // key vIdx -> signed sum (invoice + credit rows)
    const paySignedBy = new Map();
    const invSignedMonthly = new Map();
    const paySignedMonthly = new Map();
    let invSignedTotal = 0, paySignedTotal = 0;
    for (const c of classified) {
      const d = parseDate(c.dstr);
      if (!d) continue;
      const vIdx = vendorIndexFor(null, c.acct);
      let amt = c.amtMST;
      if (c.kind === "Payment") {
        if (c.vcheck) {
          vcheckCount++;
          if (Math.sign(amt) === normalPaySign && amt !== 0) { amt = -amt; vcheckFlipped++; }
        }
        paySignedBy.set(vIdx, (paySignedBy.get(vIdx) || 0) + amt);
        paySignedTotal += amt;
        const mk = `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${vIdx}`;
        paySignedMonthly.set(mk, (paySignedMonthly.get(mk) || 0) + amt);
      } else if (c.kind === "Invoice" || c.kind === "Credit") {
        // Credit rows carry the opposite sign to invoices in VendTrans, so
        // adding the signed amount reduces the invoice total — as stored.
        invSignedBy.set(vIdx, (invSignedBy.get(vIdx) || 0) + amt);
        invSignedTotal += amt;
        const mk = `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${vIdx}`;
        invSignedMonthly.set(mk, (invSignedMonthly.get(mk) || 0) + amt);
      }
      // "Other" rows (GeneralJournal, interest, tax, ...) are kept in the
      // detail table below but do not enter invoice/payment totals.
    }
    const invSign = invSignedTotal === 0 ? 1 : Math.sign(invSignedTotal);
    const paySign = paySignedTotal === 0 ? 1 : Math.sign(paySignedTotal);
    vendTransSigns = { inv: invSign, pay: paySign };
    console.log(`VendTrans sign decision: invSigned=${Math.round(invSignedTotal * 100) / 100} (sign ${invSign}) paySigned=${Math.round(paySignedTotal * 100) / 100} (sign ${paySign}) vcheckRows=${vcheckCount} vcheckFlipped=${vcheckFlipped} — totals use magnitudes, balance = invoices - payments`);
    const allV = new Set([...invSignedBy.keys(), ...paySignedBy.keys()]);
    supplierRows = [...allV].map((v) => {
      const invoices = Math.abs(invSignedBy.get(v) || 0);
      const payments = Math.abs(paySignedBy.get(v) || 0);
      const balance = invoices - payments;
      return [v, Math.round(invoices * 100) / 100, Math.round(payments * 100) / 100, Math.round(balance * 100) / 100, balance > 0 ? "دائن" : balance < 0 ? "مدين" : "متوازن"];
    }).sort((a, b) => b[1] - a[1]);
    const monthKeys = new Set([...invSignedMonthly.keys(), ...paySignedMonthly.keys()]);
    supplierMonthlyRows = [...monthKeys].map((mk) => {
      const [y, m, v] = mk.split("-").map(Number);
      const invoices = Math.abs(invSignedMonthly.get(mk) || 0);
      const payments = Math.abs(paySignedMonthly.get(mk) || 0);
      return [y, m, v, Math.round(invoices * 100) / 100, Math.round(payments * 100) / 100];
    }).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    // Detail rows: every usable VendTrans row, raw signed AmountMST as stored
    // in AX (no invented sign), chronological order per vendor for running balances.
    vendTransRows = classified
      .map((c) => {
        const d = parseDate(c.dstr);
        return [vendorIndexFor(null, c.acct), c.dstr, c.kind, c.invoice, c.voucher, Math.round(c.amtMST * 100) / 100, Math.round(c.amtCur * 100) / 100, c.due, Math.round(c.settled * 100) / 100, c.closed];
      })
      .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[0] - b[0]));
    console.log(`VendTrans aggregates: supplierRows=${supplierRows.length} supplierMonthlyRows=${supplierMonthlyRows.length} vendTransRows=${vendTransRows.length}`);
    // Purchase-order invoices are kept only as a cross-check in the log (no
    // double counting): VendTrans posted invoices are the statement source.
    const poInvTotal = purchaseLines.reduce((a, l) => a + (num(l.LineAmount) || num(l.OrderedPurchaseQuantity) * num(l.PurchasePrice)), 0);
    console.log(`Cross-check: VendTrans invoices total=${Math.round(Math.abs(invSignedTotal) * 100) / 100} vs PurchaseOrderLines invoices total=${Math.round(poInvTotal * 100) / 100}`);
  } else {
    // FALLBACK (no VendTrans entity returned usable rows): invoices from
    // PurchaseOrderLines as before, payments null — NOT zero. The client shows
    // "—" and the note explains how to publish a VendTrans entity.
    const fbByVendor = new Map();
    const fbMonthly = new Map();
    for (const l of purchaseLines) {
      const item = pick(l, "ItemNumber", "ProductNumber") || "";
      const po = pick(l, "PurchaseOrderNumber");
      const hdr = po != null ? purchaseHeader.get(String(po)) : undefined;
      const d = parseDate(hdr?.date || pick(l, "RequestedDeliveryDate", "DeliveryDate", "RequestedReceiptDate", "CreatedDateTime"));
      if (!d) continue;
      if (d.getUTCFullYear() < 2026) { pre2026Purchase++; continue; }
      const vIdx = vendorIndexFor(item, pick(l, "OrderVendorAccountNumber", "VendorAccount", "OrderAccount") || hdr?.vendor);
      const qty = num(l.OrderedPurchaseQuantity);
      const amount = num(l.LineAmount) || qty * num(l.PurchasePrice);
      const cur = fbByVendor.get(vIdx) || { invoices: 0, balance: 0 };
      cur.invoices += amount; cur.balance += amount;
      fbByVendor.set(vIdx, cur);
      const mk = `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${vIdx}`;
      const mc = fbMonthly.get(mk) || { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, v: vIdx, invoices: 0 };
      mc.invoices += amount;
      fbMonthly.set(mk, mc);
    }
    supplierRows = [...fbByVendor.entries()].map(([v, c]) => [
      v, Math.round(c.invoices * 100) / 100, null,
      Math.round(c.balance * 100) / 100,
      c.balance > 0 ? "دائن" : c.balance < 0 ? "مدين" : "متوازن",
    ]);
    supplierMonthlyRows = [...fbMonthly.values()]
      .sort((a, b) => a.y - b.y || a.m - b.m)
      .map(c => [c.y, c.m, c.v, Math.round(c.invoices * 100) / 100, null]);
  }
  // Sales-by-years live part: AX >=2026 only (client adds HIST <2026).
  const salesYearsRows = salesRows.filter(r => r[0] >= 2026);
  const pre2026Sales = salesRows.length - salesYearsRows.length;

  /* OPTIONAL DRIVE FALLBACK (not active — needs Drive access, not AX credentials):
     To feed exact pre-2026 supplier payments / supplierHistRows from the original
     supplier-dashboard source ("حركات الموردين.xlsx" on Google Drive, or its
     published live file), fetch that file here, aggregate payments per vendor
     (returned VCHECK rows are negative and reduce payments), and push rows with
     y<2026 into supplierHistRows / supplierHistMonthlyRows in the same formats
     as supplierRows / supplierMonthlyRows above. AX remains primary for >=2026.
     Do NOT enable this without the Drive file ID / access; leave it commented. */

  // VendTrans failure is also a partial failure (supplier statement falls
  // back to purchase lines with payments null) — record it, don't throw.
  if (!CUSTOMERS_ONLY && !paymentsSource) failedEntities.push("VendTrans");
  const partial = failedEntities.length > 0;
  const totalRows = customersRows.length + companies.length + salesRows.length + purchaseRows.length + inventoryRows.length + vendTransRows.length + custTransRows.length;
  if (totalRows === 0) {
    // NOTHING returned usable data from any entity — publishing an empty
    // snapshot would wipe the dashboard, so fail loudly instead. The log
    // above already carries the full OData error bodies for each entity.
    throw new Error(`No entity returned data. Failed entities: ${failedEntities.join(", ") || "(none recorded)"}. See OData error bodies logged above.`);
  }
  if (partial) console.log(`PARTIAL snapshot: failed entities = ${failedEntities.join(", ")} — publishing what succeeded (${totalRows} rows total) instead of failing the run.`);

  const payload = {
    generatedAt: new Date().toISOString().slice(0, 16).replace("T", " "),
    source: "AX OData",
    partial,
    failedEntities,
    vendors: vendorList,
    families,
    materials,
    salesRows,
    purchaseRows,
    inventoryRows,
    salesYearsRows,
    supplierRows,
    supplierMonthlyRows,
    supplierHistRows: [],
    supplierHistMonthlyRows: [],
    paymentsSource,
    vendTransRows,
    vendTransSigns,
    customersRows,
    customersCount: customersRows.length,
    companies,
    companiesCount,
    companiesSource,
    customersOnly: CUSTOMERS_ONLY,
    pausedEntities: CUSTOMERS_ONLY ? PAUSED_ENTITIES : [],
    custTransRows,
    custTransSource,
    custTransSigns,
    totalDebt,
    debtorsCount,
  };
  console.log(`Aggregated: customersRows=${customersRows.length} salesRows=${salesRows.length} purchaseRows=${purchaseRows.length} inventoryRows=${inventoryRows.length} vendors=${vendorList.length} companies=${companies.length} companiesSource=${companiesSource || "NONE"}`);
  console.log(`Merge: salesYearsRows(AX >=2026)=${salesYearsRows.length} pre-2026 AX sales rows excluded (HIST owns <2026)=${pre2026Sales}; supplierRows=${supplierRows.length} supplierMonthlyRows=${supplierMonthlyRows.length} vendTransRows=${vendTransRows.length} paymentsSource=${paymentsSource || "NONE"} pre-2026 AX purchase rows excluded (fallback only)=${pre2026Purchase}`);

  // Encrypt: gzip, then AES-GCM-256 with PBKDF2 310000 / SHA-256 — same as sales-dashboard.
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = pbkdf2Sync(PASSWORD, salt, 310000, 32, "sha256");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const gz = gzipSync(Buffer.from(JSON.stringify(payload), "utf8"));
  // WebCrypto AES-GCM expects the 16-byte auth tag appended to the ciphertext.
  const enc = Buffer.concat([cipher.update(gz), cipher.final(), cipher.getAuthTag()]);
  const snap = {
    s: salt.toString("base64"),
    n: 310000,
    i: iv.toString("base64"),
    c: enc.toString("base64"),
  };

  const prev = existsSync("snap.json") ? readFileSync("snap.json", "utf8") : "";
  const next = JSON.stringify(snap);
  const changed = prev !== next;
  writeFileSync("snap.json", next);
  const status = {
    checkedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    checkedAtCairo: cairoNow(),
    liveChanged: changed,
    run: Number(RUN) || 1,
    partial,
    failedEntities,
  };
  writeFileSync("updater-status.json", JSON.stringify(status, null, 0));
  console.log(changed ? "Snapshot updated." : "Source unchanged; refreshing actual update date.");
}
main().catch((e) => { console.error("Updater failed:", e && e.message ? e.message : e); process.exit(1); });
