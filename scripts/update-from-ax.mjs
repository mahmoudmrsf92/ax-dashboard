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
  if (!res.ok) throw new Error(`Token request failed: HTTP ${res.status}`);
  const data = await res.json();
  if (!data.access_token) throw new Error("Token response had no access_token");
  return data.access_token;
}

async function fetchAll(token, entity, select) {
  const rows = [];
  let url = `${SERVER}/data/${entity}?$select=${select}&$top=10000&cross-company=true`;
  while (url) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
    if (!res.ok) throw new Error(`OData ${entity} failed: HTTP ${res.status}`);
    const data = await res.json();
    const page = Array.isArray(data.value) ? data.value : [];
    rows.push(...page);
    url = data["@odata.nextLink"] || null;
  }
  console.log(`${entity}: ${rows.length} rows`);
  return rows;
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

  // Vendors / products first: they give names for vendor / family / material indexes.
  const vendors = await fetchAll(token, "VendorsV2",
    "VendorAccount,Name,DataAreaId").catch(() => []);
  const products = await fetchAll(token, "ProductsV2",
    "ItemNumber,ProductName,ProductType,DataAreaId").catch(() => []);

  const vendorIdx = new Map();
  const vendorList = [];
  for (const v of vendors) {
    const id = v.VendorAccount || v.VendorId || "";
    if (!id || vendorIdx.has(id)) continue;
    vendorIdx.set(id, vendorList.length);
    vendorList.push([id, v.Name || v.VendorName || id]);
  }
  const vendorOfItem = new Map(); // ItemNumber -> vendor id (filled from purchase lines below)
  const productName = new Map();
  for (const p of products) if (p.ItemNumber) productName.set(p.ItemNumber, p.ProductName || p.ItemNumber);

  const salesLines = await fetchAll(token, "SalesOrderLines",
    "SalesOrderNumber,ItemNumber,OrderedSalesQuantity,SalesPrice,LineAmount,SalesOrderDate,CustomerAccount");
  const purchaseLines = await fetchAll(token, "PurchaseOrderLines",
    "PurchaseOrderNumber,ItemNumber,OrderedPurchaseQuantity,PurchasePrice,LineAmount,VendorAccount,DeliveryDate");
  const inventory = await fetchAll(token, "InventoryOnHandAggregatedByWarehouse",
    "ItemNumber,InventSiteId,InventLocationId,AvailableOnHandQuantity,PhysicalQuantity,UnitCost,DataAreaId")
    .catch(() => []);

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
  for (const l of purchaseLines) {
    if (l.ItemNumber && l.VendorAccount) vendorOfItem.set(l.ItemNumber, l.VendorAccount);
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
    if (l.ItemNumber && num(l.PurchasePrice) > 0) lastCost.set(l.ItemNumber, num(l.PurchasePrice));
  }

  const salesRows = [];
  for (const l of salesLines) {
    const d = parseDate(l.SalesOrderDate || l.RequestedShippingDate || l.CreatedDateTime);
    if (!d) continue;
    const qty = num(l.OrderedSalesQuantity);
    const sales = num(l.LineAmount) || qty * num(l.SalesPrice);
    if (!sales && !qty) continue;
    const costUnit = lastCost.get(l.ItemNumber);
    const profit = costUnit != null ? sales - qty * costUnit : null;
    salesRows.push([
      d.getUTCFullYear(), d.getUTCMonth() + 1,
      vendorIndexFor(l.ItemNumber, undefined),
      famOf(l.ItemNumber), matOf(l.ItemNumber),
      Math.round(sales * 100) / 100,
      profit == null ? null : Math.round(profit * 100) / 100,
    ]);
  }

  const purchaseRows = [];
  for (const l of purchaseLines) {
    const d = parseDate(l.DeliveryDate || l.RequestedDeliveryDate || l.CreatedDateTime);
    if (!d) continue;
    const qty = num(l.OrderedPurchaseQuantity);
    const amount = num(l.LineAmount) || qty * num(l.PurchasePrice);
    if (!amount && !qty) continue;
    purchaseRows.push([
      d.getUTCFullYear(), d.getUTCMonth() + 1,
      vendorIndexFor(l.ItemNumber, l.VendorAccount),
      famOf(l.ItemNumber), matOf(l.ItemNumber),
      Math.round(amount * 100) / 100, Math.round(qty * 100) / 100,
    ]);
  }

  const inventoryRows = [];
  for (const r of inventory) {
    const qty = num(r.AvailableOnHandQuantity ?? r.PhysicalQuantity);
    const unitCost = num(r.UnitCost);
    const value = Math.round(qty * unitCost * 100) / 100;
    if (!qty && !value) continue;
    inventoryRows.push([
      r.ItemNumber || "—", famOf(r.ItemNumber), matOf(r.ItemNumber),
      [r.InventSiteId, r.InventLocationId].filter(Boolean).join(" / ") || "—",
      Math.round(qty * 100) / 100, Math.round(unitCost * 100) / 100, value,
    ]);
  }

  const payload = {
    generatedAt: new Date().toISOString().slice(0, 16).replace("T", " "),
    source: "AX OData",
    vendors: vendorList,
    families,
    materials,
    salesRows,
    purchaseRows,
    inventoryRows,
  };
  console.log(`Aggregated: salesRows=${salesRows.length} purchaseRows=${purchaseRows.length} inventoryRows=${inventoryRows.length} vendors=${vendorList.length}`);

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
  };
  writeFileSync("updater-status.json", JSON.stringify(status, null, 0));
  console.log(changed ? "Snapshot updated." : "Source unchanged; refreshing actual update date.");
}
main().catch((e) => { console.error("Updater failed:", e && e.message ? e.message : e); process.exit(1); });
