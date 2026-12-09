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
async function fetchEntityResilient(token, label, collections, selects) {
  const errors = [];
  for (const collection of collections) {
    for (const select of selects) {
      let url = `${SERVER}/data/${collection}?$top=10000&cross-company=true`;
      if (select) url = `${SERVER}/data/${collection}?$select=${select}&$top=10000&cross-company=true`;
      const rows = [];
      let next = url;
      let ok = true;
      try {
        while (next) {
          const res = await fetch(next, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
          if (!res.ok) {
            const err = await odataErrorText(res);
            errors.push(`${collection} select=${select || "(none)"} -> ${err}`);
            console.log(`OData ${label} try ${collection} select=${select || "(none)"} failed: ${err}`);
            ok = false;
            break;
          }
          const data = await res.json();
          const page = Array.isArray(data.value) ? data.value : [];
          rows.push(...page);
          next = data["@odata.nextLink"] || null;
        }
      } catch (e) {
        errors.push(`${collection} select=${select || "(none)"} -> ${e && e.message ? e.message : e}`);
        console.log(`OData ${label} try ${collection} failed (network/parse): ${e && e.message ? e.message : e}`);
        ok = false;
      }
      if (ok) {
        console.log(`${label}: ${rows.length} rows via ${collection} select=${select || "(none)"}`);
        return { rows, ok: true, collection, selectUsed: select, errors };
      }
      // A $select failure means "try a smaller select on the SAME collection"
      // — do not jump to the next collection until all selects are tried.
    }
  }
  console.log(`OData ${label}: ALL variants failed. Errors: ${errors.join(" ;; ")}`);
  return { rows: [], ok: false, collection: null, selectUsed: null, errors };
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
  "AccountNum,TransDate,TransType,AmountCur,AmountMST,Invoice,Voucher,DueDate,SettleAmountCur,SettleAmountMST,Closed,CurrencyCode,PaymMode,PaymReference,Txt,DataAreaId",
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
async function fetchAllTry(token, collection, select) {
  const rows = [];
  let url = select
    ? `${SERVER}/data/${collection}?$select=${select}&$top=10000&cross-company=true`
    : `${SERVER}/data/${collection}?$top=10000&cross-company=true`;
  while (url) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
    if (!res.ok) throw new Error(await odataErrorText(res));
    const data = await res.json();
    const page = Array.isArray(data.value) ? data.value : [];
    rows.push(...page);
    url = data["@odata.nextLink"] || null;
  }
  return rows;
}
// Try the VendTrans-exposing entities in order. Returns the FIRST entity that
// returns usable rows (rows with vendor account + date + amount). If the first
// entity returns rows but most are unusable (missing fields), the next entity
// is tried and the more usable result wins; the attempt is logged either way.
async function fetchVendorTransactions(token) {
  const tried = [];
  let best = null;
  for (const attempt of VENDTRANS_ATTEMPTS) {
    for (const collection of attempt.collections) {
      for (const select of VENDTRANS_SELECTS) {
        let rows;
        try {
          rows = await fetchAllTry(token, collection, select);
        } catch (e) {
          console.log(`VendTrans try ${collection} select=${select ? "listed" : "none"} failed: ${e && e.message ? e.message : e}`);
          continue;
        }
        tried.push(collection);
        if (!rows.length) { console.log(`VendTrans try ${collection}: 0 rows`); continue; }
        const usable = rows.filter((r) => vtAccount(r) && vtDateStr(r) && (r.AmountMST != null || r.AmountCur != null || r.Amount != null)).length;
        const ratio = usable / rows.length;
        console.log(`VendTrans try ${collection} (${attempt.label}): ${rows.length} rows, usable ${usable} (${Math.round(ratio * 100)}%)`);
        const cand = { label: attempt.label, collection, rows, usable, total: rows.length, ratio };
        if (!best || cand.usable > best.usable) best = cand;
        if (ratio >= 0.8) return { ...cand, tried };
        // Otherwise keep looking: a later entity may expose the fields fully.
        break; // a select worked for this collection — do not retry other selects
      }
      if (best && best.ratio >= 0.8) break;
    }
    if (best && best.ratio >= 0.8) break;
  }
  if (best && best.usable > 0) return { ...best, tried };
  console.log(`PAYMENTS_ENTITY_NOT_FOUND: tried ${tried.join(", ") || VENDTRANS_ATTEMPTS.map((a) => a.label).join(", ")} — no VendTrans entity returned usable rows. Ask the AX admin to publish a custom VendTrans entity or check <AX_SERVER>/data/$metadata.`);
  return { label: null, collection: null, rows: [], usable: 0, total: 0, ratio: 0, tried };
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

  // ROOT CAUSE of run #1's 400 (best evidence, Microsoft Learn):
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
  // VendorName; ProductsV2 key is ProductNumber (not ItemNumber) — the item
  // number lives on ReleasedProductsV2 (ItemNumber). Inventory on-hand has
  // no standard public collection "InventoryOnHandAggregatedByWarehouse" in
  // many versions — the working collections are WarehousesOnHandV2 /
  // InventorySitesOnHandV2 — and on-hand entities carry no UnitCost.

  // Vendors / products first: they give names for vendor / family / material indexes.
  const vendors = track("VendorsV2", await fetchEntityResilient(token, "VendorsV2",
    ["VendorsV2", "Vendors"],
    ["VendorAccountNumber,VendorName,DataAreaId", "VendorAccountNumber,VendorName", null]));
  const products = track("Products", await fetchEntityResilient(token, "Products",
    ["ReleasedProductsV2", "ProductsV2", "ReleasedProducts"],
    ["ItemNumber,ProductName,ProductType,DataAreaId", "ItemNumber,ProductName", "ProductNumber,ProductName,ProductType", "ProductNumber,ProductName", null]));

  const vendorIdx = new Map();
  const vendorList = [];
  for (const v of vendors) {
    const id = pick(v, "VendorAccountNumber", "VendorAccount", "AccountNum", "VendorId") || "";
    if (!id || vendorIdx.has(id)) continue;
    vendorIdx.set(id, vendorList.length);
    vendorList.push([id, pick(v, "VendorName", "Name", "VendorSearchName") || id]);
  }
  const vendorOfItem = new Map(); // ItemNumber -> vendor id (filled from purchase lines below)
  const productName = new Map();
  for (const p of products) {
    const item = pick(p, "ItemNumber", "ProductNumber");
    if (item) productName.set(item, pick(p, "ProductName", "ProductSearchName") || item);
  }

  // Sales order headers: date (+ customer) per SalesOrderNumber.
  const salesHeaders = track("SalesOrderHeaders", await fetchEntityResilient(token, "SalesOrderHeaders",
    ["SalesOrderHeadersV2", "SalesOrderHeaders"],
    ["SalesOrderNumber,OrderingCustomerAccountNumber,InvoiceCustomerAccountNumber,RequestedReceiptDate,ConfirmedShippingDate,DataAreaId", "SalesOrderNumber,RequestedReceiptDate", "SalesOrderNumber", null]));
  const salesHeaderDate = new Map();
  for (const h of salesHeaders) {
    const no = pick(h, "SalesOrderNumber");
    const d = pick(h, "RequestedReceiptDate", "ConfirmedShippingDate", "DeliveryDate", "RequestedShippingDate", "SalesOrderDate");
    if (no && d) salesHeaderDate.set(String(no), d);
  }

  const salesLines = track("SalesOrderLines", await fetchEntityResilient(token, "SalesOrderLines",
    ["SalesOrderLines", "SalesOrderLinesV2"],
    ["SalesOrderNumber,ItemNumber,OrderedSalesQuantity,SalesPrice,LineAmount,RequestedShippingDate", "SalesOrderNumber,ItemNumber,OrderedSalesQuantity,SalesPrice,LineAmount", "SalesOrderNumber,ItemNumber,LineAmount", null]));

  // Purchase order headers: vendor + date per PurchaseOrderNumber.
  const purchaseHeaders = track("PurchaseOrderHeaders", await fetchEntityResilient(token, "PurchaseOrderHeaders",
    ["PurchaseOrderHeadersV2", "PurchaseOrderHeaders"],
    ["PurchaseOrderNumber,OrderVendorAccountNumber,RequestedDeliveryDate,DeliveryDate,DataAreaId", "PurchaseOrderNumber,OrderVendorAccountNumber", "PurchaseOrderNumber", null]));
  const purchaseHeader = new Map();
  for (const h of purchaseHeaders) {
    const no = pick(h, "PurchaseOrderNumber");
    if (!no) continue;
    purchaseHeader.set(String(no), {
      vendor: pick(h, "OrderVendorAccountNumber", "VendorAccount", "OrderAccount", "VendorAccountNumber"),
      date: pick(h, "RequestedDeliveryDate", "DeliveryDate", "RequestedReceiptDate", "PurchaseOrderDate"),
    });
  }

  const purchaseLines = track("PurchaseOrderLines", await fetchEntityResilient(token, "PurchaseOrderLines",
    ["PurchaseOrderLinesV2", "PurchaseOrderLines", "PurchaseOrderLine"],
    ["PurchaseOrderNumber,ItemNumber,OrderedPurchaseQuantity,PurchasePrice,LineAmount,RequestedDeliveryDate", "PurchaseOrderNumber,ItemNumber,OrderedPurchaseQuantity,PurchasePrice,LineAmount", "PurchaseOrderNumber,ItemNumber,LineAmount", null]));

  const inventory = track("InventoryOnHand", await fetchEntityResilient(token, "InventoryOnHand",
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
  const lastCost = new Map();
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
  const vendTrans = await fetchVendorTransactions(token);
  const paymentsSource = vendTrans.label || null;
  console.log(`VendTrans source: ${paymentsSource || "NONE"} (${vendTrans.collection || "-"}) rows=${vendTrans.total} usable=${vendTrans.usable}`);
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
  if (!paymentsSource) failedEntities.push("VendTrans");
  const partial = failedEntities.length > 0;
  const totalRows = salesRows.length + purchaseRows.length + inventoryRows.length + vendTransRows.length;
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
  };
  console.log(`Aggregated: salesRows=${salesRows.length} purchaseRows=${purchaseRows.length} inventoryRows=${inventoryRows.length} vendors=${vendorList.length}`);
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
