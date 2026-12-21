const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const zlib = require("zlib");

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
const posPin = String(process.env.POS_PIN || "");
const registerPin = String(process.env.REGISTER_PIN || posPin);
const backOfficePin = String(process.env.BACK_OFFICE_PIN || "");
const sessions = new Map();
const loginFailures = new Map();
// Sessions expire server-side as well as in the cookie: a register shift is
// 12 hours, back-office 8 hours (SESSION_TTL_HOURS overrides, clamped 1-24).
const sessionTtlMs = (role) => {
  const override = Number(process.env.SESSION_TTL_HOURS);
  const hours = Number.isFinite(override) && override > 0
    ? Math.min(24, Math.max(1, override))
    : (role === "back-office" ? 8 : 12);
  return hours * 60 * 60 * 1000;
};
const LOGIN_FAILURE_LIMIT = 10;
const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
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
    { id: "thomaston-raceway", name: "Thomaston Raceway", address: "" }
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
  archivedOrders: [],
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

// Bandwidth: Render egress is metered, and the full-state JSON / static
// bundle dominated it. Compress compressible bodies with Node's stdlib zlib
// (brotli preferred, gzip fallback; no new dependencies) whenever the client
// advertises support. Small bodies stay identity: compression overhead and
// CPU would cost more than they save.
const COMPRESS_MIN_BYTES = 1024;
const COMPRESSIBLE_TYPE = /^(?:text\/|application\/(?:json|manifest\+json|javascript)|image\/svg\+xml)/;
function acceptedEncoding(req) {
  const header = String(req?.headers?.["accept-encoding"] || "");
  if (!header) return null;
  const quality = {};
  for (const part of header.split(",")) {
    const [name, ...params] = part.trim().split(";");
    let q = 1;
    for (const param of params) {
      const match = /^q=([0-9.]+)$/.exec(param.trim());
      if (match) q = Number(match[1]);
    }
    if (name) quality[name.toLowerCase()] = q;
  }
  const allows = (name) => (quality[name] ?? quality["*"] ?? 0) > 0;
  if (allows("br") && typeof zlib.brotliCompressSync === "function") return "br";
  if (allows("gzip")) return "gzip";
  return null;
}
function compressBody(body, encoding) {
  return encoding === "br"
    ? zlib.brotliCompressSync(body, { params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
    : zlib.gzipSync(body, { level: 6 });
}
// Headers already set via res.setHeader (cache-control, set-cookie, etag...)
// are preserved; only content negotiation headers are added here.
function send(res, status, body, type = "text/plain; charset=utf-8") {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const headers = { "content-type": type, vary: "Accept-Encoding" };
  let payload = buffer;
  const encoding = buffer.length >= COMPRESS_MIN_BYTES &&
    COMPRESSIBLE_TYPE.test(type) ? acceptedEncoding(res.req) : null;
  if (encoding) {
    payload = compressBody(buffer, encoding);
    headers["content-encoding"] = encoding;
  }
  headers["content-length"] = payload.length;
  res.writeHead(status, headers);
  res.end(res.req?.method === "HEAD" ? undefined : payload);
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
  if (!session.expiresAt || session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  return session;
}

function isAuthenticated(req) {
  return Boolean(getSession(req));
}

function isSecureRequest(req) {
  if (String(process.env.COOKIE_SECURE || "").toLowerCase() === "true") return true;
  if (String(process.env.COOKIE_SECURE || "").toLowerCase() === "false") return false;
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  // Secure on HTTPS / behind the cloud host's TLS proxy; plain-HTTP LAN
  // registers keep working because a Secure cookie would never be sent back.
  return Boolean(req.socket?.encrypted) || proto === "https" ||
    Boolean(process.env.RENDER || process.env.RENDER_EXTERNAL_URL);
}

function sessionCookie(req, token, maxAgeSeconds) {
  const parts = [`pos_session=${encodeURIComponent(token)}`, "HttpOnly", "SameSite=Lax", "Path=/", `Max-Age=${maxAgeSeconds}`];
  if (isSecureRequest(req)) parts.push("Secure");
  return parts.join("; ");
}

function clientIp(req) {
  if (process.env.RENDER || process.env.RENDER_EXTERNAL_URL) {
    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket?.remoteAddress || "unknown";
}

// Failed-login rate limit: 10 failures per IP+role+store in 15 minutes.
// Retries while blocked do not extend the window.
function loginRetryAfterSeconds(req, role, storeId) {
  const key = `${clientIp(req)}|${role}`;
  const now = Date.now();
  const failures = (loginFailures.get(key) || []).filter((at) => now - at < LOGIN_FAILURE_WINDOW_MS);
  if (failures.length) loginFailures.set(key, failures); else loginFailures.delete(key);
  if (failures.length < LOGIN_FAILURE_LIMIT) return 0;
  return Math.max(1, Math.ceil((failures[0] + LOGIN_FAILURE_WINDOW_MS - now) / 1000));
}
function recordLoginFailure(req, role, storeId) {
  const key = `${clientIp(req)}|${role}`;
  const now = Date.now();
  const failures = (loginFailures.get(key) || []).filter((at) => now - at < LOGIN_FAILURE_WINDOW_MS);
  failures.push(now);
  loginFailures.set(key, failures);
  if (loginFailures.size > 5000) {
    for (const [k, v] of loginFailures) if (!v.some((at) => now - at < LOGIN_FAILURE_WINDOW_MS)) loginFailures.delete(k);
  }
}
function clearLoginFailures(req, role, storeId) {
  loginFailures.delete(`${clientIp(req)}|${role}`);
}

// PINs are stored only as scrypt hashes (pinHash). Plaintext `pin` fields
// from older state or a back-office PIN change are migrated on read/write
// and are never returned to a client.
const pinHashCache = new Map();
function hashPin(pin) {
  const value = String(pin);
  const cacheKey = crypto.createHash("sha256").update(value).digest("hex");
  if (pinHashCache.has(cacheKey)) return pinHashCache.get(cacheKey);
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(value, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const stored = `scrypt$16384$8$1$${salt.toString("base64")}$${hash.toString("base64")}`;
  if (pinHashCache.size > 1000) pinHashCache.clear();
  pinHashCache.set(cacheKey, stored);
  return stored;
}
function isPinHash(value) {
  return typeof value === "string" && /^scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/.test(value);
}
function timingEqual(a, b) {
  const da = crypto.createHash("sha256").update(String(a)).digest();
  const db = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(da, db);
}
const verifyPinCache = new Map();
function verifyPin(pin, entry) {
  if (!entry || pin === "" || pin == null) return false;
  if (isPinHash(entry.pinHash)) {
    const cacheKey = crypto.createHash("sha256").update(String(pin) + "\0" + entry.pinHash).digest("hex");
    if (verifyPinCache.has(cacheKey)) return verifyPinCache.get(cacheKey);
    const result = verifyPinUncached(pin, entry);
    if (verifyPinCache.size > 1000) verifyPinCache.clear();
    verifyPinCache.set(cacheKey, result);
    return result;
  }
  return false;
}
function verifyPinUncached(pin, entry) {
  if (isPinHash(entry.pinHash)) {
    try {
      const [, n, r, p, salt, expected] = entry.pinHash.split("$");
      const actual = crypto.scryptSync(String(pin), Buffer.from(salt, "base64"), 32,
        { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
      const wanted = Buffer.from(expected, "base64");
      return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
    } catch { return false; }
  }
  return false;
}
function migratePinFields(entry, fallbackPin, envOverride = false) {
  const copy = { ...entry };
  const plaintext = copy.pin != null && String(copy.pin) !== "" ? String(copy.pin) : "";
  delete copy.pin;
  // An explicitly configured REGISTER_PIN replaces only the factory-default
  // store PIN (1234); a manager-chosen PIN is never overridden by the env.
  const useEnvPin = envOverride && fallbackPin && fallbackPin !== "1234";
  if (plaintext) copy.pinHash = hashPin(useEnvPin && plaintext === "1234" ? fallbackPin : plaintext);
  else if (!isPinHash(copy.pinHash)) {
    delete copy.pinHash;
    if (fallbackPin) copy.pinHash = hashPin(fallbackPin);
  } else if (useEnvPin && verifyPin("1234", copy)) {
    copy.pinHash = hashPin(fallbackPin);
  }
  return copy;
}
const pinMigratedStates = new WeakSet();
function stripSecrets(value) {
  return JSON.parse(JSON.stringify(value, (key, val) =>
    key === "pin" || key === "pinHash" ? undefined : val));
}
// Client-facing state: no PINs/hashes, and archived orders stay server-side
// (served through the back-office history endpoints instead).
function publicState(state, role) {
  const copy = stripSecrets(state);
  delete copy.archivedOrders;
  if (role !== "back-office") {
    // Registers only see active records; archived stores/items/users/etc.
    // remain visible to the back office for restore/audit.
    for (const key of ["stores", "items", "users", "registers", "promotions", "coupons", "waste", "orders"]) {
      if (Array.isArray(copy[key])) copy[key] = copy[key].filter((entry) => !isArchivedEntry(entry));
    }
  }
  return copy;
}
function isArchivedEntry(entry) {
  return Boolean(entry) && (entry.archived === true || entry.active === false || entry.inactive === true);
}
function markArchived(entry, now) {
  return { ...entry, archived: true, active: false, archivedAt: entry.archivedAt || now };
}
function unarchiveEntry(entry) {
  const copy = { ...entry };
  delete copy.archived;
  delete copy.archivedAt;
  delete copy.inactive;
  if (copy.active === false) delete copy.active;
  return copy;
}
function orderKey(order) {
  if (!order) return "";
  return order.checkoutId
    ? `checkout:${order.storeId || ""}:${order.checkoutId}`
    : `order:${order.storeId || ""}:${order.id}:${order.createdAt || ""}`;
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
  const stores = (Array.isArray(db.stores) && db.stores.length ? db.stores : defaultDb.stores)
    .map((store) => migratePinFields(store, registerPin, Boolean(process.env.REGISTER_PIN || process.env.POS_PIN)));
  return {
    ...db,
    stores,
    registers: Array.isArray(db.registers) && db.registers.length ? db.registers : defaultDb.registers,
    users: (Array.isArray(db.users) ? db.users : []).map((user) => migratePinFields(user, "")),
    promotions: Array.isArray(db.promotions) ? db.promotions : [],
    waste: Array.isArray(db.waste) ? db.waste : [],
    coupons: Array.isArray(db.coupons) ? db.coupons : [],
    archivedOrders: Array.isArray(db.archivedOrders) ? db.archivedOrders : [],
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
  const source = saved && typeof saved === "object" ? saved : {};
  const hadPlaintextPin = [...(Array.isArray(source.stores) ? source.stores : []),
    ...(Array.isArray(source.users) ? source.users : [])]
    .some((entry) => entry && entry.pin != null && String(entry.pin) !== "");
  const normalized = withBarcodes({
    ...defaultDb,
    ...source,
    settings: { ...defaultDb.settings, ...(source.settings || {}) },
    items: Array.isArray(source.items) ? source.items : defaultDb.items,
    orders: Array.isArray(source.orders) ? source.orders : [],
    archivedOrders: Array.isArray(source.archivedOrders) ? source.archivedOrders : []
  });
  // Remember states whose stored form still holds plaintext PINs so a
  // successful login can persist the scrypt migration immediately.
  if (hadPlaintextPin) pinMigratedStates.add(normalized);
  return normalized;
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
    if (known && known === localRevision) return { unchanged: true, revision: localRevision };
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


// ---- Archived history: state.archivedOrders + D1 vedrix_history +
// ---- Supabase archive (only when that schema actually exists).
const missingArchiveTables = new Set();
let archiveCache = null;

function extractArchivedPayload(payload, source, out) {
  let value = payload;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch {
      try { value = JSON.parse(zlib.gunzipSync(Buffer.from(value, "base64"), { maxOutputLength: 32000000 }).toString()); }
      catch { return; }
    }
  }
  if (!value || typeof value !== "object") return;
  const push = (list, bucket) => {
    if (Array.isArray(list)) for (const entry of list) {
      if (entry && typeof entry === "object") out[bucket].push({ ...entry, archived: true, archiveSource: source });
    }
  };
  push(value.orders, "orders");
  push(value.archivedOrders, "orders");
  push(value.coupons, "coupons");
  push(value.waste, "waste");
  if (value.state) extractArchivedPayload(value.state, source, out);
  if (value.payload && value.payload !== payload) extractArchivedPayload(value.payload, source, out);
  if (value.data && value.data !== payload) extractArchivedPayload(value.data, source, out);
  if (value.archive && value.archive !== payload) extractArchivedPayload(value.archive, source, out);
  if (value.batch && value.batch !== payload) extractArchivedPayload(value.batch, source, out);
}

async function supabaseRaw(pathname) {
  const response = await fetch(`${supabaseUrl}${pathname}`, {
    signal: AbortSignal.timeout(15_000),
    headers: { apikey: supabaseServiceRoleKey, authorization: `Bearer ${supabaseServiceRoleKey}` }
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

async function collectExternalArchive(fresh = false) {
  if (!fresh && archiveCache && Date.now() - archiveCache.at < 30_000) return archiveCache.data;
  const out = { orders: [], coupons: [], waste: [], sources: [], warnings: [] };
  if (d1 && typeof d1.readHistory === "function") {
    // D1 is the primary archive when it is the backend: fail closed.
    const history = await d1.readHistory();
    for (const bucket of ["orders", "coupons", "waste"]) out[bucket].push(...(history[bucket] || []));
    out.sources.push("d1:vedrix_history");
  }
  if (supabaseEnabled) {
    try {
      const rows = await supabaseRaw("/rest/v1/pos_state?id=ilike.*archiv*&select=id,state&limit=50");
      if (rows.status === 200 && Array.isArray(rows.body) && rows.body.length) {
        for (const row of rows.body) extractArchivedPayload(row.state, `supabase:pos_state/${row.id}`, out);
        out.sources.push("supabase:pos_state-archive-rows");
      }
      const tables = process.env.SUPABASE_ARCHIVE_TABLE
        ? [String(process.env.SUPABASE_ARCHIVE_TABLE).replace(/[^A-Za-z0-9_]/g, "")]
        : ["pos_archive_batches", "pos_archive", "vedrix_history", "pos_history", "order_archive"];
      for (const table of tables) {
        if (!table || missingArchiveTables.has(table)) continue;
        const result = await supabaseRaw(`/rest/v1/${table}?select=*&limit=1000`);
        if (result.status === 404 || result.status === 400) { missingArchiveTables.add(table); continue; }
        if (result.status !== 200 || !Array.isArray(result.body)) {
          out.warnings.push(`Supabase archive table ${table} unavailable (${result.status})`);
          continue;
        }
        for (const row of result.body) extractArchivedPayload(row, `supabase:${table}`, out);
        out.sources.push(`supabase:${table}`);
      }
    } catch (error) {
      // Secondary archive source: report it, do not block register sales.
      out.warnings.push(`Supabase archive unavailable: ${error.message}`);
    }
  }
  archiveCache = { at: Date.now(), data: out };
  return out;
}

function dedupeOrders(lists) {
  const seen = new Map();
  for (const list of lists) for (const order of list || []) {
    const key = orderKey(order);
    if (key && !seen.has(key)) seen.set(key, order);
  }
  return [...seen.values()];
}

function historyFilters(url) {
  const q = url.searchParams;
  const parseDate = (value, endOfDay) => {
    if (!value) return null;
    const time = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value);
    if (!Number.isFinite(time)) return null;
    return endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(value) ? time + 86400000 - 1 : time;
  };
  return {
    type: ["orders", "coupons", "waste"].includes(q.get("type")) ? q.get("type") : "orders",
    storeId: q.get("storeId") || "",
    payment: (q.get("payment") || "").toLowerCase(),
    query: (q.get("q") || "").toLowerCase(),
    from: parseDate(q.get("from"), false),
    to: parseDate(q.get("to"), true),
    archivedOnly: !(q.get("archivedOnly") === "0" || q.get("archivedOnly") === "false" ||
      q.get("includeActive") === "1" || q.get("includeActive") === "true"),
    limit: Math.min(10000, Math.max(1, Number(q.get("limit")) || Number(q.get("pageSize")) || 100)),
    offset: Math.max(0, Number(q.get("offset")) ||
      ((Math.max(1, Number(q.get("page")) || 1) - 1) * (Number(q.get("pageSize")) || Number(q.get("limit")) || 100)))
  };
}

async function mergedHistory(url, { forExport = false } = {}) {
  const filters = historyFilters(url);
  if (forExport && !url.searchParams.get("limit")) filters.limit = 10000;
  const { state, revision } = await readDb();
  const external = await collectExternalArchive(true);
  let entries;
  if (filters.type === "orders") {
    entries = dedupeOrders([
      (state.orders || []).map((order) => ({ ...order, archived: isArchivedEntry(order), archiveSource: order.archiveSource || "active" })),
      (state.archivedOrders || []).map((order) => ({ ...order, archived: true, archiveSource: order.archiveSource || "state:archivedOrders" })),
      external.orders
    ]);
  } else {
    const keyOf = (entry) => entry.id != null ? `id:${entry.storeId || ""}:${entry.id}`
      : `code:${entry.storeId || ""}:${entry.code || entry.createdAt || ""}`;
    const seen = new Map();
    for (const entry of [...(state[filters.type] || []), ...external[filters.type]]) {
      const key = keyOf(entry);
      if (!seen.has(key)) seen.set(key, { ...entry, archived: isArchivedEntry(entry) });
    }
    entries = [...seen.values()];
  }
  const filtered = entries.filter((entry) => {
    if (filters.archivedOnly && !entry.archived) return false;
    if (filters.storeId && entry.storeId !== filters.storeId) return false;
    if (filters.payment && String(entry.payment || "").toLowerCase() !== filters.payment) return false;
    const created = Date.parse(entry.createdAt);
    if (filters.from != null && !(created >= filters.from)) return false;
    if (filters.to != null && !(created <= filters.to)) return false;
    if (filters.query) {
      const haystack = [entry.id, entry.checkoutId, entry.customer, entry.code, entry.itemName, entry.cashierName]
        .map((v) => String(v ?? "").toLowerCase()).join(" ");
      if (!haystack.includes(filters.query)) return false;
    }
    return true;
  }).sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) || (Number(b.id) || 0) - (Number(a.id) || 0));
  const page = filtered.slice(filters.offset, filters.offset + filters.limit).map(stripSecrets);
  return {
    type: filters.type, entries: page, total: filtered.length,
    limit: filters.limit, offset: filters.offset,
    nextOffset: filters.offset + page.length < filtered.length ? filters.offset + page.length : null,
    page: Math.floor(filters.offset / filters.limit) + 1,
    pageSize: filters.limit,
    totalPages: Math.max(1, Math.ceil(filtered.length / filters.limit)),
    revision, sources: ["active", "state:archivedOrders", ...external.sources],
    warnings: external.warnings
  };
}

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
function historyCsv(type, entries) {
  if (type !== "orders") {
    const header = ["id", "code", "storeId", "createdAt", "archived", "archiveSource"];
    return [header.join(","), ...entries.map((e) => header.map((h) => csvCell(e[h])).join(","))].join("\n");
  }
  const header = ["order", "checkoutId", "storeId", "customer", "type", "source", "payment", "subtotal", "discount", "tax", "total", "archived", "archiveSource", "created_at"];
  const rows = entries.map((order) => [
    order.id, order.checkoutId || "", order.storeId || "", order.customer || "", order.orderType || "",
    order.source || "", order.payment || "",
    (Number(order.totals?.subtotal) || 0).toFixed(2), (Number(order.totals?.discount) || 0).toFixed(2),
    (Number(order.totals?.tax) || 0).toFixed(2), (Number(order.totals?.total) || 0).toFixed(2),
    order.archived ? "yes" : "no", order.archiveSource || "", order.createdAt || ""
  ].map(csvCell).join(","));
  return [header.join(","), ...rows].join("\n");
}

const PAYMENT_METHODS = { cash: "Cash", card: "Card", online: "Online" };
function checkoutError(status, message) { return Object.assign(new Error(message), { status }); }

// Server-side checkout validation: the register's numbers are checked
// against the catalog, the store's tax rate, and each other before a sale
// is recorded. Legacy tickets missing optional fields (payment, line price)
// are accepted only when nothing present contradicts the catalog.
function validateCheckout(state, order, couponCode) {
  if (typeof order.storeId !== "string" || !order.storeId) throw checkoutError(400, "The checkout store is missing.");
  if (order.checkoutId.length > 128) throw checkoutError(400, "The checkout ID is invalid.");
  const created = Date.parse(order.createdAt);
  if (created > Date.now() + 86400000) throw checkoutError(400, "The checkout time is in the future.");
  const store = state.stores.find((candidate) => candidate.id === order.storeId);
  if (!store) throw checkoutError(409, "The order’s store is no longer available.");
  if (isArchivedEntry(store)) throw checkoutError(409, "The order’s store is archived/inactive.");
  let payment;
  if (order.payment != null && String(order.payment).trim() !== "") {
    payment = PAYMENT_METHODS[String(order.payment).trim().toLowerCase()];
    if (!payment) throw checkoutError(422, "The payment method is not accepted.");
  }
  if (order.items.length > 200) throw checkoutError(400, "The checkout has too many lines.");
  const lines = new Map();
  for (const line of order.items) {
    if (!line || typeof line.id !== "string" || !line.id ||
        !Number.isSafeInteger(line.qty) || line.qty < 1 || line.qty > 999) {
      throw checkoutError(400, "A checkout line is invalid.");
    }
    if (line.storeId && line.storeId !== order.storeId) throw checkoutError(422, "A checkout line belongs to a different store.");
    const item = state.items.find((candidate) => candidate.id === line.id && candidate.storeId === order.storeId);
    if (!item) throw checkoutError(422, `Item ${line.id} is not available in this store.`);
    if (isArchivedEntry(item)) throw checkoutError(422, `Item ${line.id} is archived/inactive.`);
    const catalogPrice = Number(item.price);
    const linePrice = line.price == null ? null : Number(line.price);
    if (linePrice != null && (!Number.isFinite(linePrice) || linePrice < 0)) throw checkoutError(422, "A checkout line price is invalid.");
    if (linePrice != null && Number.isFinite(catalogPrice) && Math.abs(linePrice - catalogPrice) > 0.011) {
      throw checkoutError(422, `The price for ${item.name || line.id} does not match the catalog.`);
    }
    const unitPrice = Number.isFinite(catalogPrice) ? catalogPrice : linePrice;
    const existing = lines.get(line.id);
    if (existing) existing.qty += line.qty;
    else lines.set(line.id, { item, qty: line.qty, unitPrice });
  }
  const totals = order.totals;
  if (!totals || typeof totals !== "object") throw checkoutError(400, "The checkout totals are missing.");
  for (const field of ["subtotal", "discount", "tax", "total"]) {
    if (totals[field] != null && (!Number.isFinite(Number(totals[field])) || Number(totals[field]) < 0)) {
      throw checkoutError(422, `The checkout ${field} is invalid.`);
    }
  }
  const computedSubtotal = [...lines.values()].every((line) => line.unitPrice != null)
    ? [...lines.values()].reduce((sum, line) => sum + line.unitPrice * line.qty, 0) : null;
  const subtotal = totals.subtotal != null ? Number(totals.subtotal) : computedSubtotal;
  if (computedSubtotal != null && totals.subtotal != null &&
      Math.abs(computedSubtotal - Number(totals.subtotal)) > Math.max(0.02, lines.size * 0.01)) {
    throw checkoutError(422, "The checkout subtotal does not match the items.");
  }
  const discount = totals.discount != null ? Number(totals.discount) : 0;
  if (subtotal != null && discount > subtotal + 0.02) throw checkoutError(422, "The checkout discount exceeds the subtotal.");
  if (totals.tax != null && subtotal != null) {
    const taxRate = Number(store.taxRate ?? state.settings?.taxRate);
    if (Number.isFinite(taxRate) && taxRate >= 0 && taxRate <= 30) {
      const expectedTax = Math.max(0, subtotal - discount) * taxRate / 100;
      if (Math.abs(expectedTax - Number(totals.tax)) > 0.03 + subtotal * 0.001) {
        throw checkoutError(422, "The checkout tax does not match the store tax rate.");
      }
    }
  }
  if (totals.subtotal != null && totals.discount != null && totals.tax != null) {
    const expectedTotal = Math.max(0, Number(totals.subtotal) - discount) + Number(totals.tax);
    if (Math.abs(expectedTotal - Number(totals.total)) > 0.03) {
      throw checkoutError(422, "The checkout total does not match subtotal, discount, and tax.");
    }
  }
  let redeemed = null;
  if (couponCode != null && String(couponCode) !== "") {
    if (typeof couponCode !== "string" || couponCode.length > 64) throw checkoutError(422, "The coupon code is invalid.");
    redeemed = state.coupons.find((coupon) =>
      coupon.storeId === order.storeId && coupon.code === couponCode && !coupon.redeemedAt && !isArchivedEntry(coupon));
    if (!redeemed) throw checkoutError(422, "This coupon has already been used or is unavailable.");
    if (redeemed.availableAt && Date.parse(redeemed.availableAt) > created) throw checkoutError(422, "This coupon is not available yet.");
    if (redeemed.expiresAt && Date.parse(redeemed.expiresAt) < created) throw checkoutError(422, "This coupon has expired.");
    if (totals.discount != null && subtotal != null) {
      const couponDiscount = Math.min(subtotal, subtotal * (Number(redeemed.percent) || 0) / 100);
      if (discount + 0.02 < couponDiscount) throw checkoutError(422, "The checkout discount does not include the coupon.");
    }
  }
  let issuedCoupon = null;
  if (order.issuedCoupon != null) {
    const coupon = order.issuedCoupon;
    if (!coupon || typeof coupon.code !== "string" || !coupon.code || coupon.code.length > 64 ||
        !Number.isFinite(Number(coupon.percent)) || Number(coupon.percent) < 0 || Number(coupon.percent) > 100 ||
        (coupon.storeId && coupon.storeId !== order.storeId)) {
      throw checkoutError(422, "The issued coupon is invalid.");
    }
    if (state.coupons.some((candidate) => candidate.code === coupon.code && candidate.storeId === order.storeId)) {
      throw checkoutError(422, "The issued coupon code already exists.");
    }
    issuedCoupon = { ...stripSecrets(coupon), storeId: order.storeId, redeemedAt: coupon.redeemedAt || "" };
    delete issuedCoupon.archived;
  }
  return { store, lines: [...lines.values()], payment, redeemed, issuedCoupon };
}


async function recoverCachedReceipts(req,res,session){
  const body=await readBody(req,5000000);
  const incoming=Array.isArray(body.orders)?body.orders:[];
  if(!incoming.length||incoming.length>500) return sendJson(res,400,{message:"Provide 1-500 cached receipts."});
  const external=await collectExternalArchive();
  for(let attempt=0;attempt<5;attempt++){
    const {state,revision}=await readDb();
    const known=new Map();
    for(const o of [...state.orders,...(state.archivedOrders||[]),...external.orders]) known.set(orderKey(o),o);
    let added=0,duplicates=0; const rejected=[];
    for(const raw of incoming){
      if(!raw||typeof raw!=="object"||!Number.isFinite(Date.parse(raw.createdAt))||!Number.isFinite(Number(raw.totals?.total))||!Array.isArray(raw.items)){rejected.push(raw?.id||null);continue;}
      const storeId=raw.storeId||session.storeId;
      if(session.storeId&&storeId!==session.storeId){rejected.push(raw.id||null);continue;}
      if(!state.stores.some(s=>s.id===storeId)){rejected.push(raw.id||null);continue;}
      const order={...stripSecrets(raw),storeId};
      const key=orderKey(order);
      if(known.has(key)){duplicates++;continue;}
      // Preserve exactly; flag for manager reconciliation. Do not decrement
      // inventory again: cached sale may already have been reflected.
      const recovered={...order,archived:true,archiveSource:"register-cache-recovery",recoveryNeedsReview:true,recoveredAt:new Date().toISOString()};
      state.archivedOrders=[...(state.archivedOrders||[]),recovered]; known.set(key,recovered); added++;
      state.nextOrderNumber=Math.max(Number(state.nextOrderNumber)||1001,(Number(order.id)||0)+1);
    }
    if(!added) return sendJson(res,200,{ok:true,added:0,duplicates,rejected,revision});
    const saved=await writeDb(state,revision);
    if(saved){archiveCache=null;return sendJson(res,200,{ok:true,added,duplicates,rejected,revision:saved});}
  }
  return sendJson(res,409,{message:"Other registers are saving. Retry recovery; cached receipts remain on this device."});
}

// Delta checkout response: when the register's known revision is exactly the
// revision this checkout was applied on top of, the only changes it has not
// seen are this order, the stock it consumed, its coupon effects and the
// next order number -- so send just those instead of the full state
// (~174 kB). Any other base (stale register, pending checkout from an older
// client, concurrent sale) falls back to the full state, which keeps sync
// correctness identical to before.
function checkoutDelta(state, order, lines, coupons) {
  return {
    type: "checkout",
    order: stripSecrets(order),
    nextOrderNumber: state.nextOrderNumber,
    items: lines.map((line) => ({ id: line.item.id,
      storeId: line.item.storeId || order.storeId,
      stock: Number(line.item.stock) || 0 })),
    coupons: coupons.filter(Boolean).map((coupon) => stripSecrets(coupon))
  };
}

async function recordOrder(req, res, session) {
  const { order, couponCode, revision: clientRevision } = await readBody(req);
  if (!order || typeof order.checkoutId !== "string" || !order.checkoutId ||
      !Array.isArray(order.items) || !order.items.length ||
      !Number.isFinite(Date.parse(order.createdAt)) || !Number.isFinite(order.totals?.total)) {
    return sendJson(res, 400, { message: "The checkout data is incomplete." });
  }
  if (session.storeId && session.storeId !== order.storeId) {
    return sendJson(res, 403, { message: "This register is signed in to a different store." });
  }
  // Dedupe against the archive as well as active orders: a ticket already
  // archived (D1 history, archivedOrders, Supabase archive) is never sold twice.
  const external = await collectExternalArchive();
  const archivedMatch = external.orders.find((saved) =>
    saved.checkoutId === order.checkoutId && saved.storeId === order.storeId);

  for (let attempt = 0; attempt < 5; attempt++) {
    const { state, revision } = await readDb();
    const activeMatch = state.orders.find((saved) => saved.checkoutId === order.checkoutId && saved.storeId === order.storeId);
    const stateArchiveMatch = (state.archivedOrders || [])
      .find((saved) => saved.checkoutId === order.checkoutId && saved.storeId === order.storeId);
    const existing = activeMatch || stateArchiveMatch || archivedMatch;
    if (existing) {
      const archived = !activeMatch || Boolean(existing.archived);
      // Delta only when the register already holds this exact revision
      // (e.g. a double submit); a lost-response retry has an older base and
      // may also have missed other registers' sales, so it gets full state.
      if (clientRevision && clientRevision === revision) {
        return sendJson(res, 200, { order: stripSecrets(existing), duplicate: true,
          archived, delta: { type: "checkout", order: stripSecrets(existing),
            archived, nextOrderNumber: state.nextOrderNumber, items: [], coupons: [] },
          revision });
      }
      return sendJson(res, 200, { order: stripSecrets(existing), duplicate: true,
        archived, state: publicState(state, session.role), revision });
    }
    if (Date.parse(order.createdAt) < Date.now() - 15 * 86400000) {
      return sendJson(res, 409, { message: "This ticket is over 15 days old. Check the archive with a manager before recording the sale." });
    }
    let validated;
    try {
      validated = validateCheckout(state, order, couponCode);
    } catch (error) {
      return sendJson(res, error.status || 422, { message: error.message });
    }
    const maxId = [...state.orders, ...(state.archivedOrders || []), ...external.orders]
      .reduce((next, saved) => Math.max(next, (Number(saved.id) || 0) + 1), Number(state.nextOrderNumber) || 1001);
    const completed = { ...stripSecrets(order), id: maxId };
    if (validated.payment) completed.payment = validated.payment;
    if (validated.issuedCoupon) completed.issuedCoupon = validated.issuedCoupon;
    else delete completed.issuedCoupon;
    if (validated.redeemed) validated.redeemed.redeemedAt = completed.createdAt;
    if (validated.issuedCoupon) state.coupons.unshift(validated.issuedCoupon);
    for (const line of validated.lines) {
      line.item.stock = Math.max(0, (Number(line.item.stock) || 0) - line.qty);
    }
    state.orders.unshift(completed);
    state.nextOrderNumber = maxId + 1;
    const savedRevision = await writeDb(state, revision);
    if (savedRevision) {
      if (clientRevision && clientRevision === revision) {
        return sendJson(res, 201, { order: stripSecrets(completed),
          delta: checkoutDelta(state, completed, validated.lines,
            [validated.redeemed, validated.issuedCoupon]),
          revision: savedRevision });
      }
      return sendJson(res, 201, { order: stripSecrets(completed), state: publicState(state, session.role), revision: savedRevision });
    }
  }
  sendJson(res, 409, { message: "Other registers are saving orders. Retry this checkout." });
}

// ---- Archive-only PUT merge: a back-office save can add/update records,
// ---- but omitting a record archives/inactivates it instead of dropping it.
function mergeCollection(name, existing, incoming, keyOf, now, transform) {
  if (incoming === undefined) return { merged: existing, archived: 0, restored: 0 };
  if (!Array.isArray(incoming)) throw checkoutError(400, `${name} must be an array.`);
  const existingByKey = new Map();
  for (const entry of existing || []) {
    const key = keyOf(entry);
    if (key && !existingByKey.has(key)) existingByKey.set(key, entry);
  }
  const merged = [];
  const seen = new Set();
  let restored = 0;
  for (const raw of incoming) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw checkoutError(400, `A ${name} entry is invalid.`);
    const key = keyOf(raw);
    if (!key) throw checkoutError(400, `A ${name} entry is missing its ID.`);
    if (seen.has(key)) continue;
    seen.add(key);
    const prior = existingByKey.get(key);
    let entry = prior ? { ...prior, ...raw } : { ...raw };
    if (prior && isArchivedEntry(prior) && raw.archived !== true) {
      entry = unarchiveEntry(entry);
      restored++;
    }
    delete entry.pin;
    delete entry.pinHash;
    if (transform) entry = transform(entry, prior, raw);
    merged.push(entry);
  }
  let archived = 0;
  for (const entry of existing || []) {
    const key = keyOf(entry);
    if (key && seen.has(key)) continue;
    // Never drop: omitted records are kept, archived/inactive.
    merged.push(isArchivedEntry(entry) ? entry : markArchived(entry, now));
    if (!isArchivedEntry(entry)) archived++;
  }
  return { merged, archived, restored };
}

function pinTransform(entry, prior, raw) {
  const copy = { ...entry };
  const newPin = raw.pin != null && String(raw.pin) !== "" ? String(raw.pin) : "";
  delete copy.pin;
  if (newPin) {
    if (newPin.length < 4 || newPin.length > 20) throw checkoutError(422, "A PIN must be 4-20 characters.");
    if (["1234","4415","0000","1111","123456"].includes(newPin)) throw checkoutError(422, "Choose a non-default PIN.");
    if (backOfficePin && timingEqual(newPin, backOfficePin)) throw checkoutError(422, "That PIN is reserved for the back office.");
    copy.pinHash = hashPin(newPin);
  } else if (prior && isPinHash(prior.pinHash)) {
    copy.pinHash = prior.pinHash; // stripped client state: preserve the hash
  } else if (!prior && isPinHash(raw.pinHash)) {
    copy.pinHash = raw.pinHash; // migration import of a new record
  } else {
    delete copy.pinHash;
  }
  return copy;
}

function mergePutState(state, body) {
  const now = new Date().toISOString();
  const summary = {};
  const byId = (entry) => entry?.id != null && String(entry.id) !== "" ? `id:${entry.id}` : "";
  const byStoreItem = (entry) => entry?.id != null && String(entry.id) !== ""
    ? `item:${entry.storeId || "thomaston-raceway"}:${entry.id}` : "";
  const byCoupon = (entry) => entry?.id != null && String(entry.id) !== "" ? `id:${entry.id}`
    : entry?.code ? `code:${entry.storeId || ""}:${entry.code}` : "";
  const byWaste = (entry) => entry?.id != null && String(entry.id) !== "" ? `id:${entry.id}`
    : entry?.createdAt ? `waste:${entry.storeId || ""}:${entry.itemId || ""}:${entry.createdAt}` : "";

  const stores = mergeCollection("stores", state.stores, body.stores, byId, now,
    (entry, prior, raw) => {
      const withPin = pinTransform(entry, prior, raw);
      if (!prior && !withPin.pinHash && registerPin) withPin.pinHash = hashPin(registerPin);
      return withPin;
    });
  if (!stores.merged.some((store) => !isArchivedEntry(store))) {
    throw checkoutError(422, "At least one active store must remain. Archive stores one at a time.");
  }
  const users = mergeCollection("users", state.users, body.users, byId, now, pinTransform);
  // A new PIN must not collide with another store/cashier PIN.
  const pinOwners = [...stores.merged.map((e) => ["store", e]), ...users.merged.map((e) => ["user", e])];
  for (const [kind, entry] of pinOwners) {
    const rawList = kind === "store" ? body.stores : body.users;
    const raw = Array.isArray(rawList) ? rawList.find((r) => String(r?.id) === String(entry.id)) : null;
    if (!raw?.pin) continue;
    for (const [, other] of pinOwners) {
      if (other !== entry && verifyPin(String(raw.pin), other)) {
        throw checkoutError(422, "Each store and cashier must use a different PIN.");
      }
    }
  }
  const items = mergeCollection("items", state.items, body.items, byStoreItem, now);
  const registers = mergeCollection("registers", state.registers, body.registers, byId, now);
  const promotions = mergeCollection("promotions", state.promotions, body.promotions, byId, now);
  const coupons = mergeCollection("coupons", state.coupons, body.coupons, byCoupon, now);
  const waste = mergeCollection("waste", state.waste, body.waste, byWaste, now);
  for (const [name, result] of Object.entries({ stores, users, items, registers, promotions, coupons, waste })) {
    summary[name] = { archived: result.archived, restored: result.restored, total: result.merged.length };
  }

  // Orders: omitted active orders move to archivedOrders; incoming archived
  // orders are restored; nothing is ever dropped.
  let orders = state.orders || [];
  let archivedOrders = [...(state.archivedOrders || [])];
  if (body.orders !== undefined || body.archivedOrders !== undefined) {
    if (body.orders !== undefined && !Array.isArray(body.orders)) throw checkoutError(400, "orders must be an array.");
    if (body.archivedOrders !== undefined && !Array.isArray(body.archivedOrders)) throw checkoutError(400, "archivedOrders must be an array.");
    const incoming = body.orders !== undefined ? body.orders : orders;
    const incomingKeys = new Set();
    const nextOrders = [];
    for (const raw of incoming) {
      if (!raw || typeof raw !== "object") throw checkoutError(400, "An orders entry is invalid.");
      const key = orderKey(raw);
      if (!key || (raw.id == null && !raw.checkoutId)) throw checkoutError(400, "An orders entry is missing its ID.");
      if (incomingKeys.has(key)) continue;
      incomingKeys.add(key);
      const prior = orders.find((o) => orderKey(o) === key) || archivedOrders.find((o) => orderKey(o) === key);
      nextOrders.push(unarchiveEntry({ ...(prior || {}), ...stripSecrets(raw) }));
    }
    let moved = 0;
    for (const order of orders) {
      if (!incomingKeys.has(orderKey(order))) {
        archivedOrders.push(markArchived(order, now));
        moved++;
      }
    }
    for (const raw of body.archivedOrders || []) {
      if (raw && typeof raw === "object" && !incomingKeys.has(orderKey(raw))) {
        archivedOrders.push(markArchived(stripSecrets(raw), now));
      }
    }
    archivedOrders = dedupeOrders([archivedOrders]).filter((order) => !incomingKeys.has(orderKey(order)));
    orders = nextOrders;
    summary.orders = { archived: moved, total: orders.length, archivedTotal: archivedOrders.length };
  }

  const maxOrderId = [...orders, ...archivedOrders]
    .reduce((max, order) => Math.max(max, Number(order.id) || 0), 0);
  const nextOrderNumber = Math.max(
    Number(state.nextOrderNumber) || 1001,
    Number(body.nextOrderNumber) || 0,
    maxOrderId + 1
  );
  const merged = {
    ...state,
    menuVersion: typeof body.menuVersion === "string" && body.menuVersion ? body.menuVersion : state.menuVersion,
    stores: stores.merged,
    registers: registers.merged,
    users: users.merged,
    promotions: promotions.merged,
    waste: waste.merged,
    coupons: coupons.merged,
    settings: body.settings && typeof body.settings === "object"
      ? stripSecrets({ ...state.settings, ...body.settings }) : state.settings,
    nextOrderNumber,
    items: items.merged,
    orders,
    archivedOrders
  };
  return { merged: normalizeDb(merged), summary };
}

async function recoverHistory(req, res) {
  const body = await readBody(req);
  const type = ["orders", "coupons", "waste"].includes(body.type) ? body.type : "orders";
  const checkoutIds = new Set([body.checkoutId, ...(Array.isArray(body.checkoutIds) ? body.checkoutIds : [])].filter(Boolean).map(String));
  const ids = new Set([body.id, body.orderId, ...(Array.isArray(body.ids) ? body.ids : []),
    ...(Array.isArray(body.orderIds) ? body.orderIds : [])].filter((v) => v != null).map(String));
  if (!checkoutIds.size && !ids.size) {
    return sendJson(res, 400, { message: "Specify checkoutId(s) or id(s) to recover." });
  }
  const external = await collectExternalArchive(true);
  const matches = (entry) => checkoutIds.size
    ? Boolean(entry.checkoutId && checkoutIds.has(String(entry.checkoutId)) &&
        (!body.storeId || entry.storeId === body.storeId))
    : Boolean(entry.id != null && ids.has(String(entry.id)) &&
        (!body.storeId || entry.storeId === body.storeId));
  for (let attempt = 0; attempt < 5; attempt++) {
    const { state, revision } = await readDb();
    const recovered = [];
    const alreadyActive = [];
    if (type === "orders") {
      const activeKeys = new Set((state.orders || []).map(orderKey));
      const pool = dedupeOrders([state.archivedOrders || [], external.orders]).filter(matches);
      for (const order of pool) {
        if (activeKeys.has(orderKey(order))) { alreadyActive.push(order.id ?? order.checkoutId); continue; }
        const restored = { ...unarchiveEntry(stripSecrets(order)), recoveredAt: new Date().toISOString() };
        delete restored.archiveSource;
        state.orders.unshift(restored);
        activeKeys.add(orderKey(restored));
        recovered.push(restored);
      }
      if (recovered.length) {
        const recoveredKeys = new Set(recovered.map(orderKey));
        state.archivedOrders = (state.archivedOrders || []).filter((order) => !recoveredKeys.has(orderKey(order)));
        state.nextOrderNumber = Math.max(Number(state.nextOrderNumber) || 1001,
          ...recovered.map((order) => (Number(order.id) || 0) + 1));
      }
    } else {
      const pool = [...(state[type] || []).filter(isArchivedEntry), ...external[type]].filter(matches);
      const seen = new Set();
      for (const entry of pool) {
        const key = entry.id != null ? `id:${entry.id}` : `code:${entry.code}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const index = state[type].findIndex((candidate) =>
          (candidate.id != null && String(candidate.id) === String(entry.id)) ||
          (entry.code && candidate.code === entry.code && candidate.storeId === entry.storeId));
        const restored = { ...unarchiveEntry(stripSecrets(entry)), recoveredAt: new Date().toISOString() };
        delete restored.archiveSource;
        if (index >= 0 && !isArchivedEntry(state[type][index])) { alreadyActive.push(entry.id ?? entry.code); continue; }
        if (index >= 0) state[type][index] = restored; else state[type].unshift(restored);
        recovered.push(restored);
      }
    }
    if (!recovered.length) {
      const found = alreadyActive.length > 0;
      return sendJson(res, found ? 200 : 404, { ok: found, recovered: [], alreadyActive,
        message: found ? "Already in active history." : "No archived record matched.", revision });
    }
    const savedRevision = await writeDb(state, revision);
    if (savedRevision) {
      archiveCache = null;
      return sendJson(res, 200, { ok: true, recovered: recovered.map(stripSecrets), alreadyActive,
        state: publicState(state, "back-office"), revision: savedRevision });
    }
  }
  sendJson(res, 409, { message: "Shared data changed. Retry recovery." });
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
    const pin = String(body.pin || "");
    const retryAfter = loginRetryAfterSeconds(req, role, body.storeId);
    if (retryAfter) {
      res.setHeader("retry-after", String(retryAfter));
      sendJson(res, 429, { ok: false, message: "Too many failed PIN attempts. Try again later.", retryAfterSeconds: retryAfter });
      return;
    }
    let { state: db, revision } = await readDb();
    let loginStore = null;
    let loginUser = null;
    let authorized = false;
    if (role === "back-office") {
      if (!backOfficePin) return sendJson(res, 503, { ok: false, message: "Back-office PIN is not configured on the server." });
      authorized = pin !== "" && timingEqual(pin, backOfficePin);
    } else {
      const activeStores = db.stores.filter((store) => !isArchivedEntry(store));
      const activeUsers = db.users.filter((user) => !isArchivedEntry(user));
      const requestedStore = activeStores.find((store) => store.id === body.storeId);
      if (body.storeId && !requestedStore) {
        recordLoginFailure(req, role, body.storeId);
        return sendJson(res, 401, { ok: false, message: "Wrong PIN" });
      }
      const storeMatches = activeStores.filter((store) =>
        (!requestedStore || store.id === requestedStore.id) && verifyPin(pin, store));
      const userMatches = activeUsers.filter((user) =>
        (!requestedStore || user.storeId === requestedStore.id) &&
        activeStores.some((store) => store.id === user.storeId) && verifyPin(pin, user));
      const matches = [
        ...storeMatches.map((store) => ({ store, user: null })),
        ...userMatches.map((user) => ({ store: activeStores.find((store) => store.id === user.storeId), user }))
      ];
      if (matches.length > 1) {
        return sendJson(res, 400, { ok: false, message: "More than one store uses this PIN. Give each store a different register PIN." });
      }
      if (matches.length === 1) {
        authorized = true;
        loginStore = matches[0].store;
        loginUser = matches[0].user;
      }
    }
    if (!authorized) {
      recordLoginFailure(req, role, body.storeId);
      return sendJson(res, 401, { ok: false, message: "Wrong PIN" });
    }
    clearLoginFailures(req, role, body.storeId);
    // Persist plaintext-PIN -> scrypt migration at first successful login.
    if (pinMigratedStates.has(db)) {
      try {
        const savedRevision = await writeDb(db, revision);
        if (savedRevision) revision = savedRevision;
      } catch { /* migration also lands on the next successful write */ }
    }
    const now = Date.now();
    for (const [token, session] of sessions) if (!session.expiresAt || session.expiresAt <= now) sessions.delete(token);
    const ttlMs = sessionTtlMs(role);
    const token = crypto.randomBytes(32).toString("hex");
    sessions.set(token, { createdAt: now, expiresAt: now + ttlMs, role,
      storeId: loginStore?.id || null, cashierName: loginUser?.name || "Cashier 1" });
    res.setHeader("set-cookie", sessionCookie(req, token, Math.floor(ttlMs / 1000)));
    sendJson(res, 200, { ok: true, storeId: loginStore?.id || null,
      cashierName: loginUser?.name || "Cashier 1", role,
      sessionExpiresAt: new Date(now + ttlMs).toISOString(),
      state: publicState(db, role), revision });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/logout") {
    sessions.delete(getCookie(req, "pos_session"));
    res.setHeader("set-cookie", sessionCookie(req, "", 0));
    sendJson(res, 200, { ok: true });
    return;
  }

  if (!isAuthenticated(req)) {
    sendJson(res, 401, { ok: false, message: "Login required" });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    res.setHeader("Cache-Control", "private, no-store");
    // Conditional poll: the revision doubles as a strong ETag, so an
    // unchanged register gets an empty 304 instead of a JSON body. The
    // x-vedrix-revision header is still honoured for older clients, which
    // keep receiving the small { unchanged: true } JSON reply.
    const etagMatch = /^"?vedrix-([^"]+)"?$/.exec(
      String(req.headers["if-none-match"] || "").trim().replace(/^W\//, ""));
    let known = req.headers["x-vedrix-revision"];
    if (!known && etagMatch) {
      try { known = decodeURIComponent(etagMatch[1]); } catch { known = null; }
    }
    const result = await readDb(known);
    if (result.revision) {
      res.setHeader("ETag", `"vedrix-${encodeURIComponent(result.revision)}"`);
    }
    if (result.unchanged) {
      if (etagMatch && known === result.revision) {
        res.writeHead(304, { "cache-control": "private, no-store",
          etag: res.getHeader("ETag") });
        return res.end();
      }
      return sendJson(res, 200, { ok: true, ...result });
    }
    const session = getSession(req);
    sendJson(res, 200, { ok: true, state: publicState(result.state, session?.role), revision: result.revision,
      session: { role: session?.role, storeId: session?.storeId, cashierName: session?.cashierName || "Cashier 1",
        expiresAt: session?.expiresAt ? new Date(session.expiresAt).toISOString() : null } });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/recover-receipts") {
    await recoverCachedReceipts(req, res, getSession(req));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/orders") {
    await recordOrder(req, res, getSession(req));
    return;
  }

  if (url.pathname === "/api/history" || url.pathname === "/api/history/export" ||
      url.pathname === "/api/history/recover") {
    if (getSession(req)?.role !== "back-office") {
      return sendJson(res, 403, { ok: false, message: "Back-office access required." });
    }
    if (req.method === "GET" && url.pathname === "/api/history") {
      const history = await mergedHistory(url);
      return sendJson(res, 200, { ok: true, ...history,
        orders: history.type === "orders" ? history.entries : undefined });
    }
    if (req.method === "GET" && url.pathname === "/api/history/export") {
      const history = await mergedHistory(url, { forExport: true });
      const format = url.searchParams.get("format") === "json" ? "json" : "csv";
      const filename = `vedrix-history-${history.type}.${format}`;
      res.setHeader("content-disposition", `attachment; filename="${filename}"`);
      res.setHeader("cache-control", "private, no-store");
      send(res, 200, format === "csv" ? historyCsv(history.type, history.entries)
        : JSON.stringify({ ok: true, ...history, orders: history.type === "orders" ? history.entries : undefined }, null, 2),
        format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8");
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/history/recover") {
      await recoverHistory(req, res);
      return;
    }
    return sendJson(res, 404, { ok: false, message: "Not found" });
  }

  if (req.method === "PUT" && url.pathname === "/api/state") {
    const body = await readBody(req, 32_000_000);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return sendJson(res, 400, { message: "Invalid state." });
    }
    const { state, revision } = await readDb();
    if (revision !== body.revision) {
      return sendJson(res, 409, { message: "Shared data changed. Reload before retrying your changes." });
    }
    // RBAC: only a back-office (manager) session may save shared state.
    // Registers record sales through POST /api/orders only.
    if (getSession(req)?.role !== "back-office") {
      return sendJson(res, 403, { ok: false, message: "Back-office access required to save shared state." });
    }
    let merged, summary;
    try {
      ({ merged, summary } = mergePutState(state, body));
    } catch (error) {
      return sendJson(res, error.status || 400, { ok: false, message: error.message });
    }
    const savedRevision = await writeDb(merged, revision);
    if (!savedRevision) {
      return sendJson(res, 409, { message: "Shared data changed. Reload before retrying your changes." });
    }
    archiveCache = null;
    sendJson(res, 200, { ok: true, revision: savedRevision, merge: summary,
      nextOrderNumber: merged.nextOrderNumber });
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
      /^(?:server\.js|vedrix-d1\.js|import-vedrix\.cjs|pos-db\.json|package\.json|render\.yaml|(?:data|tests|supabase|scripts)(?:[\\/]|$))/i.test(relative) ||
      /\.(?:csv|sql|env|db|sqlite|sqlite3|bak|cjs|mjs|md|ya?ml|toml)$/i.test(relative)) {
    send(res, 403, "Forbidden");
    return;
  }

  fs.readFile(requested, (error, data) => {
    if (error) {
      send(res, 404, "Not found");
      return;
    }
    // Conditional caching: a strong content ETag lets repeat loads (and the
    // service worker's network-first fetch) revalidate with an empty 304
    // instead of re-downloading app.js/styles.css/index.html every time.
    // max-age=0 + must-revalidate keeps deploys visible immediately -- the
    // ?v= strings in index.html are not bumped on every release, so a long
    // max-age could pin registers to a stale bundle.
    const etag = `"${crypto.createHash("sha256").update(data).digest("base64url")}"`;
    res.setHeader("ETag", etag);
    res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
    const ifNoneMatch = String(req.headers["if-none-match"] || "");
    const matches = ifNoneMatch.split(",").some((candidate) => {
      const tag = candidate.trim().replace(/^W\//, "");
      return tag === "*" || tag === etag;
    });
    if (matches && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(304, { etag, "cache-control": "public, max-age=0, must-revalidate",
        vary: "Accept-Encoding" });
      res.end();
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
