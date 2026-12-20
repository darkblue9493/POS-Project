const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const root = __dirname;
const backend = process.env.VEDRIX_BACKEND || "default";
if (!["default","d1"].includes(backend)) throw Error("Unknown VEDRIX_BACKEND");
const d1 = backend === "d1" ? require("./vedrix-d1.js") : null;
let dataDir = process.env.DATA_DIR || path.join(root, "data");
let dbPath = path.join(dataDir, "pos-db.json");
const supabaseUrl = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const supabaseServiceRoleKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "");
const supabaseEnabled = Boolean(supabaseUrl && supabaseServiceRoleKey);
// A cloud host's local filesystem is temporary. Never quietly use it as the
// business database: a restart or deployment would appear to delete sales,
// receipts, and manager changes.
const persistentStorageRequired = String(process.env.PERSISTENCE_REQUIRED || "").toLowerCase() === "true" ||
  Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID || process.env.RENDER_EXTERNAL_URL);
const port = Number(process.env.PORT || 4188);
const posPin = String(process.env.POS_PIN || "1234");
const registerPin = String(process.env.REGISTER_PIN || posPin);
const backOfficePin = String(process.env.BACK_OFFICE_PIN || "4415");
const sessions = new Map();
const sessionCookieMaxAgeSeconds = 60 * 60 * 24 * 365;
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml"
};

const defaultDb = {
  menuVersion: "thomaston-raceway-2026-06-27",
  stores: [
    { id: "thomaston-raceway", name: "Thomaston Raceway", address: "", pin: "1234" }
  ],
  registers: [
    { id: "main-register", name: "Main Register", storeId: "thomaston-raceway" }
  ],
  users: [],
  promotions: [],
  settings: {
    storeName: "Thomaston Raceway",
    taxRate: 8.25,
    receiptFooter: "Thank you for your order",
  },
  nextOrderNumber: 1001,
  orders: [],
  waste: [],
  coupons: [],
  items: [
    { id: "bonein-box-2", name: "2 Piece Bone-In Box", category: "Krunch Box Bone-In", price: 8.09, tender: false },
    { id: "bonein-box-3", name: "3 Piece Bone-In Box", category: "Krunch Box Bone-In", price: 9.59, tender: false },
    { id: "bonein-box-4", name: "4 Piece Bone-In Box", category: "Krunch Box Bone-In", price: 11.09, tender: false },
    { id: "chicken-biscuit-2", name: "2 Piece Chicken w/ Biscuit", category: "Chicken & Biscuit", price: 6.19, tender: false },
    { id: "chicken-biscuit-3", name: "3 Piece Chicken w/ Biscuit", category: "Chicken & Biscuit", price: 8.09, tender: false },
    { id: "chicken-biscuit-4", name: "4 Piece Chicken w/ Biscuit", category: "Chicken & Biscuit", price: 10.09, tender: false },
    { id: "tender-box-3", name: "3 Piece Tender Box", category: "Krunch Box Tenders", price: 8.49, tender: true },
    { id: "tender-box-4", name: "4 Piece Tender Box", category: "Krunch Box Tenders", price: 10.49, tender: true },
    { id: "tender-box-6", name: "6 Piece Tender Box", category: "Krunch Box Tenders", price: 13.49, tender: true },
    { id: "tender-biscuit-3", name: "3 Piece Tender w/ Biscuit", category: "Tender & Biscuit", price: 7.49, tender: true },
    { id: "tender-biscuit-4", name: "4 Piece Tender w/ Biscuit", category: "Tender & Biscuit", price: 8.99, tender: true },
    { id: "tender-biscuit-6", name: "6 Piece Tender w/ Biscuit", category: "Tender & Biscuit", price: 11.49, tender: true },
    { id: "wings-5", name: "5 Piece Wings", category: "Wings", price: 7.99, tender: false },
    { id: "wings-10", name: "10 Piece Wings", category: "Wings", price: 14.99, tender: false },
    { id: "wings-20", name: "20 Piece Wings", category: "Wings", price: 24.99, tender: false },
    { id: "shrimp-5", name: "5 Piece Shrimp w/ Biscuit", category: "Shrimp", price: 4.99, tender: false },
    { id: "shrimp-10", name: "10 Piece Shrimp w/ Biscuit", category: "Shrimp", price: 7.99, tender: false },
    { id: "sandwich", name: "Chicken Sandwich", category: "Sandwiches", price: 4.99, tender: false },
    { id: "sandwich-combo", name: "Chicken Sandwich Combo", category: "Sandwiches", price: 6.99, tender: false },
    { id: "family-chicken-tenders", name: "Family Chicken & Tenders", category: "Family Meals", price: 42.99, tender: true },
    { id: "family-chicken-only", name: "Family Chicken Only", category: "Family Meals", price: 32.99, tender: false },
    { id: "family-tenders-only", name: "Family Tenders Only", category: "Family Meals", price: 29.99, tender: true },
    { id: "biscuit-1", name: "Honey Butter Biscuit (1)", category: "Biscuits", price: 0.99, tender: false },
    { id: "biscuit-2", name: "Honey Butter Biscuits (2)", category: "Biscuits", price: 1.79, tender: false },
    { id: "biscuit-6", name: "Honey Butter Biscuits (6)", category: "Biscuits", price: 4.59, tender: false },
    { id: "wedges-small", name: "Wedges Small", category: "Sides", price: 2.49, tender: false },
    { id: "wedges-large", name: "Wedges Large", category: "Sides", price: 3.99, tender: false },
    { id: "wedges-family", name: "Wedges Family", category: "Sides", price: 5.49, tender: false },
    { id: "mashed-small", name: "Mashed Potatoes Small", category: "Sides", price: 2.59, tender: false },
    { id: "mashed-large", name: "Mashed Potatoes Large", category: "Sides", price: 4.59, tender: false },
    { id: "beans-small", name: "Red Beans & Rice Small", category: "Sides", price: 2.59, tender: false },
    { id: "beans-large", name: "Red Beans & Rice Large", category: "Sides", price: 4.59, tender: false },
    { id: "mac-small", name: "Mac n Cheese Small", category: "Sides", price: 2.59, tender: false },
    { id: "mac-large", name: "Mac n Cheese Large", category: "Sides", price: 4.59, tender: false },
    { id: "jambalaya-small", name: "Jambalaya Small", category: "Sides", price: 2.59, tender: false },
    { id: "jambalaya-large", name: "Jambalaya Large", category: "Sides", price: 4.59, tender: false },
    { id: "ala-leg", name: "Leg", category: "A La Carte", price: 2.59, tender: false },
    { id: "ala-thigh", name: "Thigh", category: "A La Carte", price: 2.59, tender: false },
    { id: "ala-wing", name: "Wing", category: "A La Carte", price: 2.29, tender: false },
    { id: "ala-tender", name: "Tender", category: "A La Carte", price: 2.29, tender: true },
    { id: "only-chicken-8", name: "Only Chicken 8 Piece", category: "Only Chicken", price: 16.99, tender: false },
    { id: "only-chicken-12", name: "Only Chicken 12 Piece", category: "Only Chicken", price: 24.99, tender: false },
    { id: "only-chicken-16", name: "Only Chicken 16 Piece", category: "Only Chicken", price: 32.99, tender: false },
    { id: "only-tenders-8", name: "Only Tenders 8 Piece", category: "Only Tenders", price: 15.99, tender: true },
    { id: "only-tenders-12", name: "Only Tenders 12 Piece", category: "Only Tenders", price: 23.99, tender: true },
    { id: "only-tenders-16", name: "Only Tenders 16 Piece", category: "Only Tenders", price: 31.99, tender: true },
    { id: "nuggets-biscuit-6", name: "6 Nuggets w/ Biscuit", category: "Nuggets", price: 5.49, tender: false },
    { id: "nuggets-biscuit-10", name: "10 Nuggets w/ Biscuit", category: "Nuggets", price: 7.49, tender: false },
    { id: "nuggets-box-6", name: "6 Nuggets Krunch Box", category: "Nuggets", price: 6.99, tender: false },
    { id: "nuggets-box-10", name: "10 Nuggets Krunch Box", category: "Nuggets", price: 8.99, tender: false },
    { id: "nuggets-6", name: "6 Nuggets", category: "Nuggets", price: 4.99, tender: false },
    { id: "nuggets-10", name: "10 Nuggets", category: "Nuggets", price: 6.99, tender: false },
    { id: "corn-dog", name: "Corn Dog", category: "Misc", price: 1.99, tender: false },
    { id: "egg-roll", name: "Egg Roll", category: "Misc", price: 2.19, tender: false }
  ]
};

function send(res, status, body, type = "text/plain; charset=utf-8") {
  res.writeHead(status, { "content-type": type });
  res.end(body);
}

function sendJson(res, status, data) {
  send(res, status, JSON.stringify(data), "application/json; charset=utf-8");
}

async function readBody(req, limit = 1_000_000) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) {
      req.resume();
      throw Object.assign(new Error("Request is too large"), { status: 413 });
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch (error) {
    throw new Error("Invalid JSON");
  }
}

function getCookie(req, name) {
  const cookies = String(req.headers.cookie || "").split(";").map((part) => part.trim());
  const found = cookies.find((part) => part.startsWith(`${name}=`));
  return found ? decodeURIComponent(found.slice(name.length + 1)) : "";
}

function getSession(req) {
  const token = getCookie(req, "pos_session");
  const session = sessions.get(token);
  if (!session) return null;
  return session;
}

function isAuthenticated(req) {
  return Boolean(getSession(req));
}

function ensureDataFile() {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch (error) {
    dataDir = path.join(os.tmpdir(), "pos-project-data");
    dbPath = path.join(dataDir, "pos-db.json");
    fs.mkdirSync(dataDir, { recursive: true });
  }
  if (!fs.existsSync(dbPath)) {
    fs.writeFileSync(dbPath, JSON.stringify(withBarcodes(defaultDb), null, 2));
  }
}

function withBarcodes(db) {
  const stores = (Array.isArray(db.stores) && db.stores.length ? db.stores : defaultDb.stores).map((store) => ({
    ...store,
    pin: String(store.pin || registerPin)
  }));
  return {
    ...db,
    stores,
    registers: Array.isArray(db.registers) && db.registers.length ? db.registers : defaultDb.registers,
    users: Array.isArray(db.users) ? db.users : [],
    promotions: Array.isArray(db.promotions) ? db.promotions : [],
    waste: Array.isArray(db.waste) ? db.waste : [],
    coupons: Array.isArray(db.coupons) ? db.coupons : [],
    items: (db.items || []).map((item) => ({
      ...item,
      storeId: item.storeId || "thomaston-raceway",
      stock: Number(item.stock) || 0,
      cost: Number(item.cost) || 0,
      barcode: cdbBarcodeFor(item)
    }))
  };
}

function cdbBarcodeFor(item) {
  const saved = String(item.barcode || item.sku || "");
  const retailBarcode = retailEan13BarcodeFor(item);
  // Move only the old Vedrix-generated UPC labels to the new retail EAN-13
  // catalog. A barcode typed or scanned by the manager remains untouched.
  if (retailBarcode && (!saved || saved === item.id || saved === legacyCdbBarcodeFor(item))) return retailBarcode;
  if (saved && saved !== item.id) return saved;
  return retailBarcode || item.id;
}

function retailEan13BarcodeFor(item) {
  const index = defaultDb.items.findIndex((candidate) => candidate.id === item.id);
  if (index < 0) return "";
  const base = String(899011000609 + index);
  const sum = base.split("").reduce((total, digit, position) => total + Number(digit) * (position % 2 === 0 ? 1 : 3), 0);
  return `${base}${(10 - (sum % 10)) % 10}`;
}

function legacyCdbBarcodeFor(item) {
  const index = defaultDb.items.findIndex((candidate) => candidate.id === item.id);
  if (index < 0) return "";
  const lookup = `4${String(index + 1).padStart(10, "0")}`;
  const sum = lookup.split("").reduce((total, digit, position) => total + Number(digit) * (position % 2 === 0 ? 3 : 1), 0);
  return `${lookup}${(10 - (sum % 10)) % 10}`;
}

function normalizeDb(saved) {
  return withBarcodes({
    ...defaultDb,
    ...saved,
    settings: { ...defaultDb.settings, ...saved.settings },
    items: Array.isArray(saved.items) ? saved.items : defaultDb.items,
    orders: Array.isArray(saved.orders) ? saved.orders : []
  });
}

function readDbFile() {
  ensureDataFile();
  const saved = JSON.parse(fs.readFileSync(dbPath, "utf8"));
  return normalizeDb(saved);
}

function writeDbFile(db) {
  ensureDataFile();
  const temporaryPath = `${dbPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(db, null, 2));
  fs.renameSync(temporaryPath, dbPath);
}

async function supabaseRequest(pathname, options = {}) {
  const response = await fetch(`${supabaseUrl}${pathname}`, {
    signal: AbortSignal.timeout(15_000),
    ...options,
    headers: {
      apikey: supabaseServiceRoleKey,
      authorization: `Bearer ${supabaseServiceRoleKey}`,
      "content-type": "application/json",
      ...(options.headers || {})
    }
  });
  if (response.status === 402) {
    // Expose only known categories, never raw provider errors or credentials.
    const body = await response.text().catch(() => "");
    const reasons = [];
    if (/exceed(?:ed)?_(?:cached_)?egress_quota/i.test(body)) reasons.push("data transfer limit");
    if (/exceed(?:ed)?_(?:db|storage)_size_quota/i.test(body)) reasons.push("storage limit");
    if (/overdue_payment/i.test(body)) reasons.push("overdue invoice");
    const cause = reasons.length ? " (" + reasons.join(", ") + ")" : "";
    throw Object.assign(new Error("Supabase access restricted (402)" + cause +
      ". Ask the manager to check Usage and Billing."), { status: 503 });
  }
  if (!response.ok) throw new Error(`Supabase storage request failed (${response.status})`);
  return response;
}

let localRevision = crypto.randomUUID();
// Never use a cached snapshot without checking its revision with the database.
// Cache a string, since each checkout mutates its own copy before the CAS write.
let snapshot;

async function readDb(known) {
  if (d1) {
    const result = await d1.read(known);
    if (!result.unchanged) result.state = normalizeDb(result.state);
    return result;
  }
  if (!supabaseEnabled) {
    if (persistentStorageRequired) {
      throw new Error("Persistent storage is not configured. Add SUPABASE_SERVICE_ROLE_KEY in Render before using Vedrix POS.");
    }
    return { state: readDbFile(), revision: localRevision };
  }

  if (known || snapshot) {
    const check = await supabaseRequest("/rest/v1/pos_state?id=eq.primary&select=updated_at");
    const revision = (await check.json())[0]?.updated_at;
    if (revision && known === revision) return { unchanged: true, revision };
    if (revision && snapshot?.revision === revision) {
      return { state: normalizeDb(JSON.parse(snapshot.json)), revision };
    }
  }
  const response = await supabaseRequest("/rest/v1/pos_state?id=eq.primary&select=state,updated_at");
  const rows = await response.json();
  if (!rows[0]?.state || !rows[0]?.updated_at) {
    throw new Error("The primary Supabase state is missing. Check persistent storage before accepting orders.");
  }
  snapshot = { json: JSON.stringify(rows[0].state), revision: rows[0].updated_at };
  return { state: normalizeDb(rows[0].state), revision: rows[0].updated_at };
}

async function writeDb(db, revision) {
  if (d1) return d1.write(db,revision);
  if (!supabaseEnabled) {
    if (revision !== localRevision) return null;
    writeDbFile(db);
    localRevision = crypto.randomUUID();
    return localRevision;
  }

  const updatedAt = new Date(Math.max(Date.now(), Date.parse(revision) + 1)).toISOString();
  const query = new URLSearchParams({ id: "eq.primary", updated_at: `eq.${revision}`, select: "updated_at" });
  const response = await supabaseRequest(`/rest/v1/pos_state?${query}`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({ state: db, updated_at: updatedAt })
  });
  const rows = await response.json();
  const saved = rows[0]?.updated_at;
  if (saved) snapshot = { json: JSON.stringify(db), revision: saved };
  return saved || null;
}

async function recordOrder(req, res, session) {
  const { order, couponCode } = await readBody(req);
  if (!order || typeof order.checkoutId !== "string" || !order.checkoutId ||
      !Array.isArray(order.items) || !order.items.length ||
      !order.items.every((item) => item && Number.isSafeInteger(item.qty) && item.qty > 0) ||
      !Number.isFinite(Date.parse(order.createdAt)) || !Number.isFinite(order.totals?.total)) {
    return sendJson(res, 400, { message: "The checkout data is incomplete." });
  }
  if (session.storeId && session.storeId !== order.storeId) {
    return sendJson(res, 403, { message: "This register is signed in to a different store." });
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const { state, revision } = await readDb();
    const existing = state.orders.find((saved) => saved.checkoutId === order.checkoutId && saved.storeId === order.storeId);
    if (existing) return sendJson(res, 200, { order: existing, state, revision });
    // An older checkout ID could already be in the archive. Leave the
    // ticket pending for manager reconciliation instead of selling it twice.
    if (Date.parse(order.createdAt) < Date.now() - 15 * 86400000) {
      return sendJson(res, 409, { message: "This ticket is over 15 days old. Check the archive with a manager before recording the sale." });
    }
    if (!state.stores.some((store) => store.id === order.storeId)) {
      return sendJson(res, 409, { message: "The order’s store is no longer available." });
    }
    const redeemed = couponCode && state.coupons.find((coupon) =>
      coupon.storeId === order.storeId && coupon.code === couponCode && !coupon.redeemedAt
    );
    if (couponCode && !redeemed) {
      return sendJson(res, 422, { message: "This coupon has already been used or is unavailable." });
    }
    const id = state.orders.reduce((next, saved) => Math.max(next, (Number(saved.id) || 0) + 1), Number(state.nextOrderNumber) || 1001);
    const completed = { ...order, id };
    if (redeemed) redeemed.redeemedAt = completed.createdAt;
    if (completed.issuedCoupon) state.coupons.unshift(completed.issuedCoupon);
    for (const line of completed.items) {
      const item = state.items.find((candidate) => candidate.id === line.id && candidate.storeId === completed.storeId);
      if (item) item.stock = Math.max(0, (Number(item.stock) || 0) - line.qty);
    }
    state.orders.unshift(completed);
    state.nextOrderNumber = id + 1;
    const savedRevision = await writeDb(state, revision);
    if (savedRevision) return sendJson(res, 201, { order: completed, state, revision: savedRevision });
  }
  sendJson(res, 409, { message: "Other registers are saving orders. Retry this checkout." });
}

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/storage-status") {
    if (d1) {
      await d1.read();
      return sendJson(res, 200, {ok:true, persistent:true, backend:"Cloudflare D1", readAccess:true});
    }
    if (!supabaseEnabled) {
      sendJson(res, 503, { ok: false, persistent: false, message: "SUPABASE_SERVICE_ROLE_KEY is missing." });
      return;
    }
    try {
      await supabaseRequest("/rest/v1/pos_state?select=id&limit=1");
      // Reading an RLS-protected table can succeed with an anon key while
      // returning no rows. A short-lived probe proves the server can perform
      // the writes Vedrix needs before we call storage healthy.
      const probeId = "__vedrix_connection_probe__";
      await supabaseRequest("/rest/v1/pos_state", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify([{ id: probeId, state: {}, updated_at: new Date().toISOString() }])
      });
      await supabaseRequest(`/rest/v1/pos_state?id=eq.${probeId}`, { method: "DELETE" });
      sendJson(res, 200, { ok: true, persistent: true, backend: "Supabase", writeAccess: true });
    } catch (error) {
      sendJson(res, 503, { ok: false, persistent: false, message: error.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/login") {
    const body = await readBody(req);
    const role = body.mode === "back-office" ? "back-office" : "register";
    const { state: db, revision } = await readDb();
    const requestedStore = db.stores.find((store) => store.id === body.storeId);
    const pin = String(body.pin || "");
    let loginStore = null;
    let loginUser = null;
    let registerAccessPin = "";
    if (role === "register") {
      if (requestedStore) {
        loginStore = requestedStore;
        registerAccessPin = String(requestedStore.pin || registerPin);
      } else {
        const storeMatches = db.stores.filter((store) => String(store.pin || registerPin) === pin);
        const userMatches = db.users.filter((user) => String(user.pin || "") === pin);
        const matches = [
          ...storeMatches.map((store) => ({ storeId: store.id, pin: String(store.pin || registerPin) })),
          ...userMatches.map((user) => ({ storeId: user.storeId, pin: String(user.pin) }))
        ];
        if (matches.length === 1) {
          loginStore = db.stores.find((store) => store.id === matches[0].storeId) || null;
          loginUser = userMatches.find((user) => user.storeId === matches[0].storeId && String(user.pin) === matches[0].pin) || null;
          registerAccessPin = matches[0].pin;
        }
        if (matches.length > 1) {
          sendJson(res, 400, { ok: false, message: "More than one store uses this PIN. Give each store a different register PIN." });
          return;
        }
      }
    }
    const expectedPin = role === "back-office" ? backOfficePin : String(registerAccessPin || registerPin);
    if (pin !== expectedPin) {
      sendJson(res, 401, { ok: false, message: "Wrong PIN" });
      return;
    }
    const token = crypto.randomBytes(24).toString("hex");
    sessions.set(token, { createdAt: Date.now(), role, storeId: loginStore?.id || null, cashierName: loginUser?.name || "Cashier 1" });
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "set-cookie": `pos_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${sessionCookieMaxAgeSeconds}`
    });
    res.end(JSON.stringify({ ok: true, storeId: loginStore?.id || null, cashierName: loginUser?.name || "Cashier 1", state: db, revision }));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/logout") {
    sessions.delete(getCookie(req, "pos_session"));
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "set-cookie": "pos_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (!isAuthenticated(req)) {
    sendJson(res, 401, { ok: false, message: "Login required" });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    res.setHeader("Cache-Control", "private, no-store");
    const known = req.headers["x-vedrix-revision"];
    const result = await readDb(known);
    if (result.unchanged) return sendJson(res, 200, { ok: true, ...result });
    const session = getSession(req);
    sendJson(res, 200, { ok: true, ...result, session: { role: session?.role, storeId: session?.storeId, cashierName: session?.cashierName || "Cashier 1" } });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/orders") {
    await recordOrder(req, res, getSession(req));
    return;
  }

  if (req.method === "PUT" && url.pathname === "/api/state") {
    const body = await readBody(req, 32_000_000);
    const { state, revision } = await readDb();
    if (revision !== body.revision) {
      return sendJson(res, 409, { message: "Shared data changed. Reload before retrying your changes." });
    }
    const savedRevision = await writeDb({
      ...state,
      menuVersion: body.menuVersion || defaultDb.menuVersion,
      stores: Array.isArray(body.stores) && body.stores.length ? body.stores : defaultDb.stores,
      registers: Array.isArray(body.registers) && body.registers.length ? body.registers : defaultDb.registers,
      users: Array.isArray(body.users) ? body.users : [],
      promotions: Array.isArray(body.promotions) ? body.promotions : [],
      waste: Array.isArray(body.waste) ? body.waste : [],
      coupons: Array.isArray(body.coupons) ? body.coupons : [],
      settings: body.settings || defaultDb.settings,
      nextOrderNumber: Number(body.nextOrderNumber) || 1001,
      items: Array.isArray(body.items) ? body.items : [],
      orders: Array.isArray(body.orders) ? body.orders : []
    }, revision);
    if (!savedRevision) {
      return sendJson(res, 409, { message: "Shared data changed. Reload before retrying your changes." });
    }
    sendJson(res, 200, { ok: true, revision: savedRevision });
    return;
  }

  sendJson(res, 404, { ok: false, message: "Not found" });
}

function getLocalAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((item) => item && item.family === "IPv4" && !item.internal)
    .map((item) => item.address);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname.startsWith("/api/")) {
    handleApi(req, res, url).catch((error) => sendJson(res, error.status || 400, { ok: false, message: error.message }));
    return;
  }

  const pathname = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
  const requested = path.normalize(path.join(root, pathname));

  const relative = path.relative(root, requested);
  if (relative.startsWith("..") || path.isAbsolute(relative) ||
      relative.split(path.sep).some(segment => segment.startsWith(".")) ||
      /^(?:server\.js|vedrix-d1\.js|import-vedrix\.cjs|data(?:[\\/]|$))/i.test(relative) ||
      /\.(?:csv|sql|env|db|sqlite|sqlite3|bak)$/i.test(relative)) {
    send(res, 403, "Forbidden");
    return;
  }

  fs.readFile(requested, (error, data) => {
    if (error) {
      send(res, 404, "Not found");
      return;
    }
    send(res, 200, data, types[path.extname(requested).toLowerCase()] || "application/octet-stream");
  });
});

server.listen(port, "0.0.0.0", () => {
  console.log(`POS Project is running at http://localhost:${port}`);
  getLocalAddresses().forEach((address) => {
    console.log(`Same Wi-Fi device: http://${address}:${port}`);
  });
});
