"use strict";
/*
 * Vedrix backup / restore / archive-import helpers.
 *
 * Safety model (these tools run with full database credentials):
 * - No credential is ever printed, logged, or written into a backup file.
 * - Backup files must live OUTSIDE this repository / web root, are created
 *   with mode 0600, and are never overwritten (O_EXCL).
 * - Restore refuses to overwrite a different active state or history batch,
 *   refuses when source and target are the same D1 database, and requires an
 *   explicit isolated-target confirmation from the CLI.
 * - Archive import is dry-run by default and idempotent: a batch is keyed by
 *   the SHA-256 of its canonical content, and batches already present in
 *   vedrix_history (under any revision) are skipped, not duplicated.
 * - Provider error bodies are never echoed; only the HTTP status is reported.
 * Only Node built-ins are used; there are no dependencies to install.
 */
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { gzipSync, gunzipSync } = require("node:zlib");

const REPO_ROOT = path.resolve(__dirname, "..");
const FORMAT = "vedrix-backup";
const FORMAT_VERSION = 1;
const MAX_BACKUP_BYTES = 512 * 1024 * 1024;
const PAGE = 100;
const PROBE_ID = "__vedrix_connection_probe__";
const DDL = [
  "CREATE TABLE IF NOT EXISTS vedrix_active(id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL, payload TEXT NOT NULL, moved TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS vedrix_history(revision TEXT PRIMARY KEY, archived_at TEXT NOT NULL, payload TEXT NOT NULL)",
  "CREATE TRIGGER IF NOT EXISTS vedrix_archive AFTER UPDATE ON vedrix_active WHEN NEW.moved <> '' BEGIN INSERT INTO vedrix_history VALUES(NEW.revision, datetime('now'), NEW.moved); END"
];

function fail(message) { return Object.assign(new Error(message), { status: 503 }); }

/* ---------- canonical JSON / hashing / packing (same packing as vedrix-d1.js) ---------- */
function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.keys(value).sort()
    .filter(k => value[k] !== undefined)
    .map(k => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
}
const sha256 = text => createHash("sha256").update(text).digest("hex");
const packed = value => gzipSync(Buffer.from(JSON.stringify(value))).toString("base64");
function unpacked(text) {
  return JSON.parse(gunzipSync(Buffer.from(String(text), "base64"),
    { maxOutputLength: 64 * 1024 * 1024 }).toString());
}

/* ---------- counts ---------- */
const len = v => Array.isArray(v) ? v.length : 0;
function stateCounts(state) {
  return {
    stores: len(state?.stores), items: len(state?.items), orders: len(state?.orders),
    users: len(state?.users), registers: len(state?.registers),
    coupons: len(state?.coupons), waste: len(state?.waste),
    archivedOrders: len(state?.archivedOrders),
    nextOrderNumber: Number(state?.nextOrderNumber) || null
  };
}
function batchCounts(batches) {
  return {
    batches: batches.length,
    orders: batches.reduce((n, b) => n + len(b.orders), 0),
    coupons: batches.reduce((n, b) => n + len(b.coupons), 0),
    waste: batches.reduce((n, b) => n + len(b.waste), 0)
  };
}

/* ---------- archive batch normalisation ----------
 * Accepts the shapes an archived batch may be stored in: a bare
 * {orders,coupons,waste} object, a full Vedrix state (only the three archive
 * collections are taken), or a database row wrapping one of those under
 * state/payload/data/batch (object or JSON string). Returns null when the
 * value is not recognisable, so callers can count and report skips instead
 * of silently dropping or inventing data. */
function normalizeBatch(raw) {
  let candidate = raw;
  if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
    for (const key of ["state", "payload", "data", "batch"]) {
      if (candidate[key] != null) { candidate = candidate[key]; break; }
    }
  }
  if (typeof candidate === "string") {
    try { candidate = JSON.parse(candidate); } catch { return null; }
  }
  if (Array.isArray(candidate)) {
    const looksLikeOrders = candidate.length > 0 && candidate.every(
      e => e && typeof e === "object" && e.id != null && (e.createdAt || e.totals));
    return looksLikeOrders ? { orders: candidate, coupons: [], waste: [] } : null;
  }
  if (!candidate || typeof candidate !== "object") return null;
  if (!["orders", "coupons", "waste"].some(k => Array.isArray(candidate[k]))) return null;
  const batch = {
    orders: Array.isArray(candidate.orders) ? candidate.orders : [],
    coupons: Array.isArray(candidate.coupons) ? candidate.coupons : [],
    waste: Array.isArray(candidate.waste) ? candidate.waste : []
  };
  return (batch.orders.length || batch.coupons.length || batch.waste.length) ? batch : null;
}
function batchArchivedAt(raw) {
  for (const key of ["archived_at", "archivedAt", "created_at", "updated_at"]) {
    const v = raw?.[key];
    if (v && Number.isFinite(Date.parse(v))) return new Date(v).toISOString();
  }
  return null;
}
/* Extract {batch, archivedAt, origin} entries from a backup's data section. */
function extractBatches(source, data) {
  const out = []; let skipped = 0;
  const take = (raw, origin) => {
    const batch = normalizeBatch(raw);
    if (!batch) { skipped++; return; }
    out.push({ batch, archivedAt: batchArchivedAt(raw), origin });
  };
  if (source === "d1") {
    for (const row of data.history || []) {
      let decoded = null;
      try { decoded = unpacked(row.payload); } catch { /* counted below */ }
      if (decoded) out.push({ batch: normalizeBatch(decoded) || decoded,
        archivedAt: batchArchivedAt(row), origin: "d1-history", revision: row.revision });
      else skipped++;
    }
  } else if (source === "supabase") {
    for (const row of data.posStateRows || []) {
      if (row.id === "primary" || row.id === PROBE_ID) continue;
      take(row, "pos_state:" + row.id);
    }
    for (const row of data.archiveRows || []) take(row, "archive-table");
  }
  return { batches: out, skipped };
}

/* ---------- private file handling ---------- */
function assertOutsideRepo(file) {
  if (!path.isAbsolute(file)) throw fail("Use an absolute path outside the repository.");
  const resolved = path.resolve(file);
  const rel = path.relative(REPO_ROOT, resolved);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    throw fail("Refusing a path inside the repository/web root. Keep backups and exports private, outside the app directory.");
  }
  return resolved;
}
function writePrivateFile(file, value) {
  const target = assertOutsideRepo(file);
  const text = JSON.stringify(value, null, 2) + "\n";
  if (Buffer.byteLength(text) > MAX_BACKUP_BYTES) throw fail("Backup exceeds the size cap; split or investigate before exporting.");
  let fd;
  try { fd = fs.openSync(target, "wx", 0o600); }
  catch (e) {
    throw fail(e.code === "EEXIST"
      ? "Output file already exists; refusing to overwrite a backup. Choose a new filename."
      : "Cannot create the output file (check the directory exists and is writable).");
  }
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.chmodSync(target, 0o600);
  return { path: target, bytes: Buffer.byteLength(text) };
}
function readPrivateJson(file) {
  const target = assertOutsideRepo(file);
  let stat;
  try { stat = fs.statSync(target); }
  catch { throw fail("Input file cannot be read (check the path exists, outside the repository)."); }
  if (!stat.isFile() || stat.size > MAX_BACKUP_BYTES) throw fail("Input is not a readable backup file within the size cap.");
  try { return JSON.parse(fs.readFileSync(target, "utf8")); }
  catch { throw fail("Input file is not valid JSON."); }
}

/* ---------- provider access (env-only credentials, status-only errors) ---------- */
function d1Config(env) {
  const { CF_ACCOUNT_ID: account, CF_D1_DATABASE_ID: id, CF_D1_TOKEN: token } = env;
  if (!/^[0-9a-f]{32}$/i.test(account || "") ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id || "") || !token) {
    throw fail("Cloudflare D1 configuration incomplete (CF_ACCOUNT_ID, CF_D1_DATABASE_ID, CF_D1_TOKEN).");
  }
  return { account, id, token, fingerprint: sha256(account + ":" + id) };
}
async function d1Query(env, sql, params = [], fetchImpl = fetch) {
  const { account, id, token } = d1Config(env);
  const url = "https://api.cloudflare.com/client/v4/accounts/" + account +
    "/d1/database/" + id + "/query";
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ sql, params })
    });
  } catch { throw fail("Cloudflare D1 request could not be completed (network/timeout)."); }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.success || !data.result?.[0]?.success) {
    throw fail("Cloudflare D1 request failed (" + response.status + "). Check database access and limits.");
  }
  return data.result[0].results || [];
}
function supabaseConfig(env) {
  const url = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
  const key = String(env.SUPABASE_SERVICE_ROLE_KEY || "");
  let parsed;
  try { parsed = new URL(url); } catch { throw fail("SUPABASE_URL is not a valid URL."); }
  const local = ["localhost", "127.0.0.1"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:")) {
    throw fail("SUPABASE_URL must be https (http is allowed only for localhost).");
  }
  if (!key) throw fail("SUPABASE_SERVICE_ROLE_KEY is not set.");
  const archiveTable = String(env.SUPABASE_ARCHIVE_TABLE || "").trim();
  if (archiveTable && !/^[a-z_][a-z0-9_]*$/i.test(archiveTable)) {
    throw fail("SUPABASE_ARCHIVE_TABLE is not a plain table name.");
  }
  return { url, key, archiveTable: archiveTable || null, fingerprint: sha256(url) };
}
async function supabasePage(env, table, query, offset, fetchImpl = fetch) {
  const { url, key } = supabaseConfig(env);
  let response;
  try {
    response = await fetchImpl(url + "/rest/v1/" + table + "?" + query, {
      redirect: "error", signal: AbortSignal.timeout(30000),
      headers: {
        apikey: key, Authorization: "Bearer " + key,
        "Range-Unit": "items", Range: offset + "-" + (offset + PAGE - 1)
      }
    });
  } catch { throw fail("Supabase request could not be completed (network/timeout)."); }
  if (!response.ok) throw fail("Supabase request failed (" + response.status + "). Check the table name and service-role access.");
  const rows = await response.json().catch(() => null);
  if (!Array.isArray(rows)) throw fail("Supabase returned an unexpected response shape.");
  return rows;
}
async function supabaseAll(env, table, query, fetchImpl) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await supabasePage(env, table, query, offset, fetchImpl);
    rows.push(...page);
    if (page.length < PAGE) return rows;
  }
}

/* ---------- export ---------- */
async function exportFromD1(env, fetchImpl = fetch) {
  const tables = await d1Query(env,
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('vedrix_active','vedrix_history')", [], fetchImpl);
  if (tables.length < 2) throw fail("D1 database has no Vedrix tables; nothing to export.");
  const [active] = await d1Query(env,
    "SELECT revision, payload, moved FROM vedrix_active WHERE id=1", [], fetchImpl);
  if (!active?.payload) throw fail("D1 has no active Vedrix state; refusing to export an empty backup.");
  const history = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await d1Query(env,
      "SELECT revision, archived_at, payload FROM vedrix_history ORDER BY archived_at, revision LIMIT ? OFFSET ?",
      [PAGE, offset], fetchImpl);
    history.push(...page);
    if (page.length < PAGE) break;
  }
  const state = unpacked(active.payload); // throws if corrupt: no unverifiable backup
  const batches = history.map(row => {
    const batch = normalizeBatch(unpacked(row.payload));
    if (!batch) throw fail("A vedrix_history payload is not a recognisable archive batch; export stopped.");
    return batch;
  });
  const data = { active, history };
  const historyCounts = batchCounts(batches);
  const counts = { active: stateCounts(state), history: historyCounts,
    totalArchivedOrders: historyCounts.orders + len(state.archivedOrders) };
  const warnings = active.moved ? ["active.moved is non-empty; an archive rotation may not have completed"] : [];
  return buildBackup("d1", data, d1Config(env).fingerprint, counts, warnings);
}
async function exportFromSupabase(env, fetchImpl = fetch) {
  const { archiveTable, fingerprint } = supabaseConfig(env);
  const posStateRows = await supabaseAll(env, "pos_state",
    "select=id,state,updated_at&order=id.asc", fetchImpl);
  const primary = posStateRows.find(r => r.id === "primary");
  if (!primary?.state) throw fail("Supabase pos_state has no 'primary' row; refusing to export an empty backup.");
  // The existing archive table name/shape is not in this repo, so it is
  // operator-supplied via SUPABASE_ARCHIVE_TABLE. Archived batches stored as
  // extra pos_state rows are always included. Freeze writes while exporting:
  // the archive table is paged without a known primary-key order.
  const archiveRows = archiveTable
    ? await supabaseAll(env, archiveTable, "select=*", fetchImpl) : [];
  const data = { posStateRows, archiveTable, archiveRows };
  const { batches, skipped } = extractBatches("supabase", data);
  const counts = {
    active: stateCounts(primary.state),
    posStateRows: posStateRows.length,
    archiveRows: archiveRows.length,
    history: batchCounts(batches.map(b => b.batch)),
    totalArchivedOrders: batchCounts(batches.map(b => b.batch)).orders +
      len(primary.state.archivedOrders),
    unrecognisedArchiveRows: skipped
  };
  const warnings = [];
  if (!archiveTable) warnings.push("SUPABASE_ARCHIVE_TABLE not set; only pos_state rows were exported. If archived batches live in another table, set it and re-export.");
  if (skipped) warnings.push(skipped + " archive row(s) were not recognisable batches and are in the file but excluded from history counts.");
  return buildBackup("supabase", data, fingerprint, counts, warnings);
}
function buildBackup(source, data, sourceFingerprint, counts, warnings = []) {
  return {
    manifest: {
      format: FORMAT, version: FORMAT_VERSION, source,
      createdAt: new Date().toISOString(), sourceFingerprint,
      counts, warnings, sha256: sha256(canonical(data))
    },
    data
  };
}
function verifyBackup(backup) {
  const m = backup?.manifest;
  if (!m || m.format !== FORMAT || m.version !== FORMAT_VERSION ||
      !["d1", "supabase"].includes(m.source) || !backup.data) {
    throw fail("Not a recognised Vedrix backup file.");
  }
  if (sha256(canonical(backup.data)) !== m.sha256) {
    throw fail("Backup checksum mismatch (sha256). The file is corrupt or was modified; do not restore from it.");
  }
  return m;
}

/* ---------- plaintext PIN stripping (for encrypted backups) ----------
 * Plain backup-export files are full-fidelity and may contain legacy
 * plaintext `pin` fields; keep them encrypted/off-repo. The encrypted daily
 * backup instead strips every plaintext `pin` before it is sealed, so the
 * decrypted file never holds a usable PIN. `pinHash` values are preserved,
 * so store/cashier sign-in still works after a restore. A store/user that
 * had ONLY a plaintext pin (never migrated to a pinHash by the server) will
 * need its PIN reset after restore (stores may fall back to REGISTER_PIN);
 * sanitizeBackup records that as a manifest warning whenever it strips one.
 *
 * Stripping must happen BEFORE the manifest SHA-256 is taken over the data
 * that will actually be restored: the export-time hash covers the unstripped
 * data, so sanitizeBackup strips first and only then recomputes
 * manifest.sha256. A decrypted backup therefore passes verifyBackup and
 * restorePlan exactly as written. */
function stripPins(value, key = "", counter = null) {
  if (Array.isArray(value)) return value.map(v => stripPins(v, "", counter));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "pin") { if (counter) counter.removed++; continue; }
      out[k] = stripPins(v, k, counter);
    }
    return out;
  }
  // Archive rows may carry a batch/state as a JSON string under one of these
  // keys; strip inside it too, preserving the original string if unchanged.
  if (typeof value === "string" && ["payload", "state", "data", "batch"].includes(key) &&
      /^\s*[[{]/.test(value)) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") {
        const stripped = stripPins(parsed, "", counter);
        return canonical(parsed) === canonical(stripped) ? value : JSON.stringify(stripped);
      }
    } catch { /* not JSON: leave the string untouched */ }
  }
  return value;
}
/* D1 payloads are base64-gzipped JSON, so a plain recursive strip cannot see
 * a `pin` inside them. Decode, strip, and re-pack — but only when a pin was
 * actually removed, so untouched payloads stay byte-identical to the source
 * (restore overwrite/idempotence checks compare payload strings). Fails
 * closed on an undecodable payload rather than sealing an unstripped PIN. */
function stripPackedPins(text, counter, label) {
  let decoded;
  try { decoded = unpacked(text); }
  catch {
    throw fail("A D1 " + label + " payload could not be decoded, so plaintext PINs " +
      "cannot be stripped; encrypted backup stopped. Investigate the source database.");
  }
  const stripped = stripPins(decoded, "", counter);
  return canonical(decoded) === canonical(stripped) ? text : packed(stripped);
}
function sanitizeBackup(backup) {
  const counter = { removed: 0 };
  const copy = stripPins(backup, "", counter);
  const data = copy?.data;
  if (data && typeof data === "object") {
    // D1-source shape: gzipped active payload/moved and history payloads.
    // (A payload already handled as JSON text by stripPins starts with {/[.)
    const packedField = (holder, field, label) => {
      const v = holder?.[field];
      if (typeof v === "string" && v !== "" && !/^\s*[[{]/.test(v)) {
        holder[field] = stripPackedPins(v, counter, label);
      }
    };
    if (data.active && typeof data.active === "object") {
      packedField(data.active, "payload", "active");
      packedField(data.active, "moved", "active.moved");
    }
    if (Array.isArray(data.history)) {
      for (const row of data.history) {
        if (row && typeof row === "object") packedField(row, "payload", "history");
      }
    }
  }
  if (copy?.manifest && data) {
    const warning = "Plaintext pin fields were stripped before encryption; pinHash " +
      "values were preserved. Any store/user that had only a plaintext pin will " +
      "need its PIN reset after restore (stores may fall back to REGISTER_PIN).";
    const warnings = Array.isArray(copy.manifest.warnings) ? [...copy.manifest.warnings] : [];
    if (counter.removed && !warnings.includes(warning)) warnings.push(warning);
    copy.manifest = { ...copy.manifest, warnings, plaintextPinsStripped: true,
      sha256: sha256(canonical(data)) }; // hash AFTER stripping: see above
    if (copy.manifest.format === FORMAT) verifyBackup(copy);
  }
  return copy;
}

/* ---------- restore to an isolated D1 (refuses overwrite) ---------- */
function restorePlan(backup) {
  const m = verifyBackup(backup);
  let active;
  if (m.source === "d1") {
    active = { revision: backup.data.active.revision, payload: backup.data.active.payload };
    unpacked(active.payload);
  } else {
    const primary = (backup.data.posStateRows || []).find(r => r.id === "primary");
    if (!primary?.state) throw fail("Backup has no Supabase primary state to restore.");
    active = { revision: "restore-" + sha256(canonical(primary.state)).slice(0, 32),
               payload: packed(primary.state) };
  }
  if (active.payload.length > 1800000) throw fail("Active state is too large for a single D1 row; split before restoring.");
  const { batches, skipped } = extractBatches(m.source, backup.data);
  const history = batches.map(({ batch, archivedAt, revision }) => ({
    revision: revision || "supabase-archive:" + sha256(canonical(batch)),
    archived_at: archivedAt || m.createdAt,
    payload: packed(batch),
    contentHash: sha256(canonical(batch))
  }));
  return { active, history, skipped, manifest: m };
}
async function existingD1(env, fetchImpl) {
  const tables = await d1Query(env,
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('vedrix_active','vedrix_history')", [], fetchImpl);
  const names = new Set(tables.map(t => t.name));
  const active = names.has("vedrix_active")
    ? (await d1Query(env, "SELECT revision, payload FROM vedrix_active WHERE id=1", [], fetchImpl))[0] || null
    : null;
  const history = [];
  if (names.has("vedrix_history")) {
    for (let offset = 0; ; offset += PAGE) {
      const page = await d1Query(env,
        "SELECT revision, archived_at, payload FROM vedrix_history ORDER BY archived_at, revision LIMIT ? OFFSET ?",
        [PAGE, offset], fetchImpl);
      history.push(...page);
      if (page.length < PAGE) break;
    }
  }
  return { active, history };
}
async function restoreToD1(backup, env, { fetchImpl = fetch, confirmIsolated = false } = {}) {
  if (!confirmIsolated) throw fail("Restore requires --confirm-isolated-target (the target must be a fresh/isolated D1, never the live register database).");
  const plan = restorePlan(backup);
  const target = d1Config(env);
  if (plan.manifest.source === "d1" && plan.manifest.sourceFingerprint === target.fingerprint) {
    throw fail("Source and target are the same D1 database; refusing to restore onto itself.");
  }
  const existing = await existingD1(env, fetchImpl);
  // Pre-flight every conflict before writing anything.
  if (existing.active && existing.active.payload !== plan.active.payload) {
    throw fail("Target already holds a different active state; refusing to overwrite. Use a fresh isolated D1 database.");
  }
  const existingByRevision = new Map(existing.history.map(r => [r.revision, r]));
  for (const row of plan.history) {
    const clash = existingByRevision.get(row.revision);
    if (clash && sha256(canonical(normalizeBatch(unpacked(clash.payload)) || {})) !== row.contentHash) {
      throw fail("Target history already holds a different batch under a planned revision; refusing to overwrite.");
    }
  }
  for (const sql of DDL) await d1Query(env, sql, [], fetchImpl);
  let activeInserted = false;
  if (!existing.active) {
    await d1Query(env, "INSERT INTO vedrix_active VALUES(1, ?, ?, '') ON CONFLICT(id) DO NOTHING",
      [plan.active.revision, plan.active.payload], fetchImpl);
    activeInserted = true;
  }
  let historyInserted = 0;
  for (const row of plan.history) {
    if (existingByRevision.has(row.revision)) continue;
    await d1Query(env, "INSERT INTO vedrix_history VALUES(?, ?, ?) ON CONFLICT(revision) DO NOTHING",
      [row.revision, row.archived_at, row.payload], fetchImpl);
    historyInserted++;
  }
  // Read back and verify exactly what the register would load.
  const after = await existingD1(env, fetchImpl);
  if (!after.active || after.active.payload !== plan.active.payload) {
    throw fail("Restore read-back does not match the backup active state. Do not switch traffic to this database.");
  }
  const afterRevisions = new Set(after.history.map(r => r.revision));
  if (!plan.history.every(r => afterRevisions.has(r.revision))) {
    throw fail("Restore read-back is missing history batches. Do not switch traffic to this database.");
  }
  const state = unpacked(after.active.payload);
  return {
    activeInserted, historyInserted,
    historyAlreadyPresent: plan.history.length - historyInserted,
    skippedUnrecognised: plan.skipped,
    counts: { active: stateCounts(state),
              history: batchCounts(plan.history.map(r => unpacked(r.payload))),
              totalArchivedOrders:
                batchCounts(plan.history.map(r => unpacked(r.payload))).orders +
                len(state.archivedOrders) },
    targetDatabaseSuffix: target.id.slice(-4)
  };
}

/* ---------- Supabase archived batches -> D1 history (idempotent) ---------- */
async function importArchiveBatches(entries, env, { fetchImpl = fetch, apply = false } = {}) {
  // Dedupe within the input by content, then against existing D1 history
  // content (any revision), so re-running never double-counts history.
  const unique = new Map(); let duplicatesInInput = 0;
  for (const entry of entries) {
    const hash = sha256(canonical(entry.batch));
    if (unique.has(hash)) { duplicatesInInput++; continue; }
    unique.set(hash, { ...entry, hash, revision: "supabase-archive:" + hash });
  }
  const existing = await existingD1(env, fetchImpl);
  const existingHashes = new Set(existing.history.map(r => {
    try { return sha256(canonical(normalizeBatch(unpacked(r.payload)) || {})); }
    catch { return "undecodable:" + r.revision; }
  }));
  const planned = [...unique.values()].filter(e => !existingHashes.has(e.hash));
  const alreadyPresent = unique.size - planned.length;
  let inserted = 0;
  if (apply && planned.length) {
    for (const sql of DDL) await d1Query(env, sql, [], fetchImpl);
    for (const entry of planned) {
      await d1Query(env, "INSERT INTO vedrix_history VALUES(?, ?, ?) ON CONFLICT(revision) DO NOTHING",
        [entry.revision, entry.archivedAt || new Date().toISOString(), packed(entry.batch)], fetchImpl);
      inserted++;
    }
    const after = await existingD1(env, fetchImpl);
    const revisions = new Set(after.history.map(r => r.revision));
    if (!planned.every(e => revisions.has(e.revision))) {
      throw fail("Archive import read-back is missing batches; re-run (it is idempotent) or investigate before cutover.");
    }
  }
  return {
    dryRun: !apply, batchesInInput: entries.length, duplicatesInInput,
    alreadyPresent, planned: planned.length, inserted,
    counts: batchCounts(planned.map(e => e.batch)),
    totalCounts: batchCounts([...unique.values()].map(e => e.batch))
  };
}
async function fetchSupabaseArchiveEntries(env, fetchImpl = fetch) {
  const backup = await exportFromSupabase(env, fetchImpl);
  return { ...extractBatches("supabase", backup.data), manifest: backup.manifest };
}

/* Compare manifest counts with operator-supplied reference counts
 * (e.g. items 65, active orders 736, archived orders 1536 at freeze time).
 * Returns human-readable mismatches; empty array means an exact match. */
function checkExpectations(manifest, expected = {}) {
  const checks = [
    ["items", expected.items, manifest.counts.active?.items],
    ["active orders", expected.activeOrders, manifest.counts.active?.orders],
    ["archived/history orders", expected.historyOrders,
     manifest.counts.totalArchivedOrders ?? manifest.counts.history?.orders]
  ];
  return checks
    .filter(([, want]) => want != null)
    .filter(([, want, got]) => Number(want) !== got)
    .map(([label, want, got]) => label + ": expected " + want + ", backup has " + got);
}

module.exports = {
  canonical, sha256, packed, unpacked, stateCounts, batchCounts, normalizeBatch,
  extractBatches, assertOutsideRepo, writePrivateFile, readPrivateJson,
  d1Config, d1Query, supabaseConfig, exportFromD1, exportFromSupabase,
  buildBackup, verifyBackup, stripPins, sanitizeBackup, restorePlan, restoreToD1,
  importArchiveBatches, fetchSupabaseArchiveEntries, checkExpectations, REPO_ROOT
};
