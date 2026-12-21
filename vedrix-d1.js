"use strict";
const { gzipSync, gunzipSync } = require("node:zlib");
const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const failure = message => Object.assign(new Error(message), { status: 503 });

async function query(sql, params = []) {
  const { CF_ACCOUNT_ID: account, CF_D1_DATABASE_ID: id, CF_D1_TOKEN: token } = process.env;
  if (!/^[0-9a-f]{32}$/i.test(account || "") ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id || "") || !token) {
    throw failure("Cloudflare D1 configuration incomplete.");
  }
  const url = "https://api.cloudflare.com/client/v4/accounts/" + account + "/d1/database/" + id + "/query";
  const response = await fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(12000),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ sql, params })
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.success || !data.result?.[0]?.success) {
    throw failure("Cloudflare D1 request failed (" + response.status + "). Check database access and limits.");
  }
  return data.result[0].results || [];
}

function packed(value) {
  return gzipSync(Buffer.from(JSON.stringify(value))).toString("base64");
}
function unpacked(text) {
  return JSON.parse(gunzipSync(Buffer.from(text,"base64"), { maxOutputLength: 32000000 }).toString());
}
function validate(state) {
  if (!state?.stores?.length || !state.items?.length ||
      !["orders","users","items","stores","coupons","waste","registers"].every(k=>Array.isArray(state[k])) ||
      (state.archivedOrders !== undefined && !Array.isArray(state.archivedOrders)) ||
      !Number.isSafeInteger(Number(state.nextOrderNumber)) || Number(state.nextOrderNumber)<1) {
    throw failure("Invalid Vedrix state. Verify the source export.");
  }
}
const active = "SELECT revision, payload FROM vedrix_active WHERE id=1";
function splitArchive(state, archive) {
  const archived = Array.isArray(state.archivedOrders) ? state.archivedOrders : [];
  const activeState = { ...state, archivedOrders: [] };
  const merged = archive ? { ...archive } : {};
  if (archived.length) merged.orders = [...(merged.orders || []), ...archived];
  return { activeState, archive: Object.keys(merged).length ? merged : null };
}
async function importOnce(state) {
  validate(state);
  const split = splitArchive(state);
  const payload = packed(split.activeState);
  const moved = split.archive ? packed(split.archive) : "";
  if (payload.length > 1800000) throw failure("Export requires splitting before D1 import.");
  await query("CREATE TABLE IF NOT EXISTS vedrix_active(id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL, payload TEXT NOT NULL, moved TEXT NOT NULL)");
  await query("CREATE TABLE IF NOT EXISTS vedrix_history(revision TEXT PRIMARY KEY, archived_at TEXT NOT NULL, payload TEXT NOT NULL)");
  await query("CREATE TRIGGER IF NOT EXISTS vedrix_archive AFTER UPDATE ON vedrix_active WHEN NEW.moved <> '' BEGIN INSERT INTO vedrix_history VALUES(NEW.revision, datetime('now'), NEW.moved); END");
  const revision = randomUUID();
  await query("INSERT INTO vedrix_active VALUES(1, ?, ?, ?) ON CONFLICT(id) DO NOTHING", [revision, payload, moved]);
  if (moved) await query("INSERT OR IGNORE INTO vedrix_history VALUES(?, datetime('now'), ?)", [revision, moved]);
  const [saved] = await query(active);
  if (!saved || !isDeepStrictEqual(unpacked(saved.payload),split.activeState)) {
    throw failure("D1 state differs. No existing state was overwritten. Stop the switch.");
  }
  return { revision: saved.revision, bytes: payload.length, stores: state.stores.length,
    items: state.items.length, orders: state.orders.length, nextOrderNumber: state.nextOrderNumber };
}

function rotate(state, now) {
  const cutoff = now - 15 * 86400000;
  const changes = {}, archive = {};
  for (const k of ["orders","coupons","waste"]) {
    const kept=[], moved=[];
    for (const entry of state[k]) {
      let eligible = Date.parse(entry?.createdAt) < cutoff;
      if (k === "orders") eligible = eligible && entry.id != null && entry.totals &&
        !("pending" in entry) && [entry.status,entry.paymentStatus].every(s=>
          s == null || /^(paid|completed)$/i.test(s));
      if (k === "coupons") eligible = eligible && Date.parse(entry.expiresAt) < now;
      (eligible ? moved : kept).push(entry);
    }
    if (moved.length) { changes[k]=kept; archive[k]=moved; }
  }
  if (Array.isArray(state.archivedOrders) && state.archivedOrders.length) {
    changes.archivedOrders=[]; archive.orders=[...(archive.orders||[]),...state.archivedOrders];
  }
  return Object.keys(archive).length ? { state: {...state,...changes}, archive } : null;
}
let cache, nextRotation = 0;
async function write(state, expected, archive) {
  validate(state);
  const split=splitArchive(state, archive);
  const payload=packed(split.activeState), moved=split.archive ? packed(split.archive) : "";
  if (payload.length + moved.length > 1900000) throw failure("D1 snapshot limit approached. No sale confirmed.");
  const revision=randomUUID();
  const rows=await query("UPDATE vedrix_active SET revision=?, payload=?, moved=? WHERE id=1 AND revision=? RETURNING revision",
    [revision,payload,moved,expected]);
  if (rows[0]?.revision !== revision) return null;
  cache={ revision, payload };
  return revision;
}
async function read(known) {
  for(let tries=0; tries<3; tries++) {
    const [head]=await query("SELECT revision FROM vedrix_active WHERE id=1");
    if (!head?.revision) throw failure("D1 has no imported store. Refusing to initialize empty sales.");
    const now=Date.now();
    if (known===head.revision && now<nextRotation) return {revision:known,unchanged:true};
    let row=cache;
    if (row?.revision!==head.revision) {
      [row]=await query(active);
      if (!row?.payload) throw failure("D1 snapshot unavailable.");
      cache=row;
    }
    const state=unpacked(row.payload);
    validate(state);
    if (now>=nextRotation) {
      const change=rotate(state,now);
      if (change) {
        const revision=await write(change.state,row.revision,change.archive);
        if (!revision) continue;
        nextRotation=now+3600000;
        return {state:change.state,revision};
      }
      nextRotation=now+3600000;
    }
    return {state,revision:row.revision};
  }
  throw failure("Register busy. Retry the same ticket.");
}

// Archived batches written by the rotation trigger. Read-only; results are
// cached against a cheap metadata fingerprint so history/checkout dedupe
// does not re-download every batch on each call.
let historyCache;
async function readHistory() {
  const [meta] = await query(
    "SELECT COUNT(*) AS batches, COALESCE(MAX(archived_at),'') AS latest, " +
    "COALESCE(SUM(LENGTH(payload)),0) AS bytes FROM vedrix_history");
  const fingerprint = [meta?.batches, meta?.latest, meta?.bytes].join(":");
  if (historyCache?.fingerprint === fingerprint) return structuredClone(historyCache.data);
  const rows = await query(
    "SELECT revision, archived_at, payload FROM vedrix_history ORDER BY archived_at ASC, revision ASC");
  const data = { orders: [], coupons: [], waste: [], batches: [] };
  for (const row of rows) {
    const batch = unpacked(row.payload);
    const counts = {};
    for (const bucket of ["orders", "coupons", "waste"]) {
      const entries = Array.isArray(batch?.[bucket]) ? batch[bucket] : [];
      counts[bucket] = entries.length;
      for (const entry of entries) {
        if (entry && typeof entry === "object") {
          data[bucket].push({ ...entry, archived: true, archiveSource: "d1:vedrix_history",
            archiveBatchAt: row.archived_at, archiveRevision: row.revision });
        }
      }
    }
    data.batches.push({ revision: row.revision, archivedAt: row.archived_at, counts });
  }
  historyCache = { fingerprint, data };
  return structuredClone(data);
}
module.exports={read,write,importOnce,rotate,readHistory};
