"use strict";
/* Backup / restore / archive-import tools, exercised only against in-memory
 * SQLite (simulated D1 HTTP API) and a fake Supabase REST endpoint.
 * No production access, no real credentials. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const lib = require("../scripts/vedrix-backup-lib.cjs");
const { encryptBackup, decryptBackup } = require("../scripts/backup-daily.cjs");

const past = new Date(Date.now() - 20 * 86400000).toISOString();
const state = {
  stores: [{ id: "sample", pin: "9999" }], items: [{ id: "item", stock: 5 }],
  users: [], registers: [], nextOrderNumber: 2002, waste: [], coupons: [],
  orders: [{ id: 2001, createdAt: new Date().toISOString(), totals: { total: 9 } }],
  archivedOrders: [{ id: 900, createdAt: past, totals: { total: 3 } }]
};
const batchA = { orders: [{ id: 1001, createdAt: past, totals: { total: 5 } },
                           { id: 1002, createdAt: past, totals: { total: 6 } }],
                 coupons: [], waste: [{ id: 1, createdAt: past }] };
const batchB = { orders: [{ id: 1003, createdAt: past, totals: { total: 7 } }],
                 coupons: [{ code: "old", createdAt: past, expiresAt: past }], waste: [] };

function fakeD1(db, seen) {
  return async (url, opts) => {
    assert.match(url, /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\//);
    if (seen) seen.push(opts.headers.Authorization);
    const { sql, params } = JSON.parse(opts.body);
    return Response.json({ success: true,
      result: [{ success: true, results: db.prepare(sql).all(...params) }] });
  };
}
const d1Env = id => ({ CF_ACCOUNT_ID: "a".repeat(32),
  CF_D1_DATABASE_ID: id, CF_D1_TOKEN: "fake-token-do-not-leak" });
const SRC_ID = "11111111-1111-1111-1111-111111111111";
const DST_ID = "22222222-2222-2222-2222-222222222222";

function seedD1(db) {
  db.exec("CREATE TABLE vedrix_active(id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL, payload TEXT NOT NULL, moved TEXT NOT NULL)");
  db.exec("CREATE TABLE vedrix_history(revision TEXT PRIMARY KEY, archived_at TEXT NOT NULL, payload TEXT NOT NULL)");
  db.prepare("INSERT INTO vedrix_active VALUES(1,?,?, '')").run("rev-1", lib.packed(state));
  db.prepare("INSERT INTO vedrix_history VALUES(?,?,?)").run("rev-0", past, lib.packed(batchA));
}
function fakeSupabase(rowsByTable) {
  return async (url, opts) => {
    assert.equal(opts.headers.Authorization, "Bearer fake-service-key");
    const u = new URL(url);
    const table = u.pathname.split("/").pop();
    const rows = rowsByTable[table];
    if (!rows) return Response.json({ message: "nope" }, { status: 404 });
    const [from, to] = opts.headers.Range.split("-").map(Number);
    return Response.json(rows.slice(from, to + 1));
  };
}
const supabaseEnv = extra => ({ SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "fake-service-key", ...extra });

test("D1 export: manifest counts + sha256, private file, no overwrite, no secrets", async t => {
  const db = new DatabaseSync(":memory:"); seedD1(db);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vedrix-backup-test-"));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const backup = await lib.exportFromD1(d1Env(SRC_ID), fakeD1(db));
  assert.equal(backup.manifest.counts.active.orders, 1);
  assert.equal(backup.manifest.counts.active.nextOrderNumber, 2002);
  assert.deepEqual(backup.manifest.counts.history,
    { batches: 1, orders: 2, coupons: 0, waste: 1 });
  assert.equal(backup.manifest.counts.active.archivedOrders, 1);
  assert.equal(backup.manifest.counts.totalArchivedOrders, 3,
    "archivedOrders in state + history batches, counted once each");
  assert.equal(lib.verifyBackup(backup).sha256, backup.manifest.sha256);
  const file = path.join(dir, "backup.json");
  lib.writePrivateFile(file, backup);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const text = fs.readFileSync(file, "utf8");
  assert.ok(!text.includes("fake-token-do-not-leak"), "token must not be in backup");
  assert.throws(() => lib.writePrivateFile(file, backup), /already exists/);
  assert.throws(() => lib.writePrivateFile(path.join(lib.REPO_ROOT, "backup.json"), backup),
    /inside the repository/);
  assert.throws(() => lib.writePrivateFile("relative.json", backup), /absolute path/);
  const tampered = JSON.parse(text);
  tampered.data.history = [];
  assert.throws(() => lib.verifyBackup(tampered), /checksum mismatch/);
});

test("Restore to isolated D1: inserts, idempotent re-run, refuses overwrite/self/no-confirm", async t => {
  const src = new DatabaseSync(":memory:"); seedD1(src);
  const dst = new DatabaseSync(":memory:");
  t.after(() => { src.close(); dst.close(); });
  const backup = await lib.exportFromD1(d1Env(SRC_ID), fakeD1(src));
  await assert.rejects(
    lib.restoreToD1(backup, d1Env(DST_ID), { fetchImpl: fakeD1(dst) }),
    /confirm-isolated-target/);
  await assert.rejects(
    lib.restoreToD1(backup, d1Env(SRC_ID),
      { fetchImpl: fakeD1(src), confirmIsolated: true }),
    /same D1 database/);
  const first = await lib.restoreToD1(backup, d1Env(DST_ID),
    { fetchImpl: fakeD1(dst), confirmIsolated: true });
  assert.equal(first.activeInserted, true);
  assert.equal(first.historyInserted, 1);
  assert.equal(first.counts.history.orders, 2);
  const again = await lib.restoreToD1(backup, d1Env(DST_ID),
    { fetchImpl: fakeD1(dst), confirmIsolated: true });
  assert.equal(again.activeInserted, false);
  assert.equal(again.historyInserted, 0);
  assert.equal(again.historyAlreadyPresent, 1);
  // A different backup must not overwrite the restored active state.
  const otherState = { ...state, nextOrderNumber: 9999 };
  src.prepare("UPDATE vedrix_active SET payload=?").run(lib.packed(otherState));
  const other = await lib.exportFromD1(d1Env(SRC_ID), fakeD1(src));
  await assert.rejects(
    lib.restoreToD1(other, d1Env(DST_ID),
      { fetchImpl: fakeD1(dst), confirmIsolated: true }),
    /refusing to overwrite/);
  const kept = dst.prepare("SELECT payload FROM vedrix_active WHERE id=1").get();
  assert.equal(lib.unpacked(kept.payload).nextOrderNumber, 2002);
});

test("Encrypted D1 backup decrypts, verifies and restores with PIN stripped", async t => {
  // Seed state carries a legacy plaintext store pin inside the gzipped
  // payload. Regression: encryption used to strip it after the manifest
  // hash was computed (and not at all inside the gzip), so the decrypted
  // backup failed verifyBackup/restore and still contained the PIN.
  const src = new DatabaseSync(":memory:"); seedD1(src);
  const dst = new DatabaseSync(":memory:");
  t.after(() => { src.close(); dst.close(); });
  const backup = await lib.exportFromD1(d1Env(SRC_ID), fakeD1(src));
  const decrypted = decryptBackup(
    encryptBackup(backup, "long-test-passphrase"), "long-test-passphrase");
  assert.notEqual(decrypted.manifest.sha256, backup.manifest.sha256);
  assert.equal(lib.verifyBackup(decrypted).sha256, decrypted.manifest.sha256);
  assert.equal(lib.unpacked(decrypted.data.active.payload).stores[0].pin, undefined);
  const restored = await lib.restoreToD1(decrypted, d1Env(DST_ID),
    { fetchImpl: fakeD1(dst), confirmIsolated: true });
  assert.equal(restored.activeInserted, true);
  assert.equal(restored.historyInserted, 1);
  assert.equal(restored.counts.active.orders, 1);
  assert.equal(restored.counts.history.orders, 2);
  const kept = dst.prepare("SELECT payload FROM vedrix_active WHERE id=1").get();
  assert.equal(lib.unpacked(kept.payload).stores[0].pin, undefined,
    "restored state holds no plaintext PIN");
  assert.equal(lib.unpacked(kept.payload).nextOrderNumber, 2002);
});

test("Supabase export + archive import: dry-run writes nothing, apply is idempotent", async t => {
  const fetchImpl = fakeSupabase({
    pos_state: [
      { id: "primary", state, updated_at: past },
      { id: "__vedrix_connection_probe__", state: {}, updated_at: past },
      { id: "archive-2026-11", state: batchA, updated_at: past }
    ],
    pos_archive_batches: [
      { id: "b1", archived_at: past, payload: batchB },
      { id: "junk", archived_at: past, payload: { nope: true } }
    ]
  });
  const backup = await lib.exportFromSupabase(
    supabaseEnv({ SUPABASE_ARCHIVE_TABLE: "pos_archive_batches" }), fetchImpl);
  assert.equal(backup.manifest.counts.active.orders, 1);
  assert.deepEqual(backup.manifest.counts.history,
    { batches: 2, orders: 3, coupons: 1, waste: 1 });
  assert.equal(backup.manifest.counts.unrecognisedArchiveRows, 1);
  assert.equal(backup.manifest.counts.totalArchivedOrders, 4);
  assert.ok(!JSON.stringify(backup).includes("fake-service-key"));

  const dst = new DatabaseSync(":memory:");
  t.after(() => dst.close());
  const { batches, skipped } = lib.extractBatches("supabase", backup.data);
  assert.equal(skipped, 1);
  const dry = await lib.importArchiveBatches(batches, d1Env(DST_ID),
    { fetchImpl: fakeD1(dst), apply: false });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.planned, 2);
  assert.equal(dst.prepare(
    "SELECT count(*) n FROM sqlite_master WHERE name='vedrix_history'").get().n, 0,
    "dry run must not create/write history");
  const applied = await lib.importArchiveBatches(
    [...batches, batches[0]], d1Env(DST_ID), { fetchImpl: fakeD1(dst), apply: true });
  assert.equal(applied.duplicatesInInput, 1);
  assert.equal(applied.inserted, 2);
  const rerun = await lib.importArchiveBatches(batches, d1Env(DST_ID),
    { fetchImpl: fakeD1(dst), apply: true });
  assert.equal(rerun.inserted, 0);
  assert.equal(rerun.alreadyPresent, 2);
  const rows = dst.prepare("SELECT payload FROM vedrix_history").all();
  assert.equal(rows.length, 2);
  const totalOrders = rows.reduce(
    (n, r) => n + lib.unpacked(r.payload).orders.length, 0);
  assert.equal(totalOrders, 3, "history orders counted once, not duplicated");

  // Full restore from the Supabase backup into a fresh D1 also works and
  // carries the same history (archive import after restore is then a no-op).
  const fresh = new DatabaseSync(":memory:");
  t.after(() => fresh.close());
  const restored = await lib.restoreToD1(backup, d1Env(DST_ID),
    { fetchImpl: fakeD1(fresh), confirmIsolated: true });
  assert.equal(restored.counts.active.orders, 1);
  assert.equal(restored.counts.history.orders, 3);
  const noop = await lib.importArchiveBatches(batches, d1Env(DST_ID),
    { fetchImpl: fakeD1(fresh), apply: true });
  assert.equal(noop.inserted, 0);
});

test("Provider/config guards fail closed without echoing secrets", async () => {
  assert.throws(() => lib.d1Config({}), /configuration incomplete/);
  assert.throws(() => lib.supabaseConfig(
    { SUPABASE_URL: "http://example.com", SUPABASE_SERVICE_ROLE_KEY: "k" }), /must be https/);
  assert.throws(() => lib.supabaseConfig(supabaseEnv(
    { SUPABASE_ARCHIVE_TABLE: "x;drop table pos_state" })), /plain table name/);
  const failing = async () => Response.json(
    { message: "fake-service-key leaked in body" }, { status: 500 });
  await assert.rejects(
    lib.exportFromSupabase(supabaseEnv(), failing),
    e => /failed \(500\)/.test(e.message) && !e.message.includes("fake-service-key"));
  await assert.rejects(
    lib.exportFromD1(d1Env(SRC_ID),
      async () => Response.json({ success: false }, { status: 429 })),
    /failed \(429\)/);
});

test("render.yaml declares D1 vars sync:false with no values and keeps Supabase", () => {
  const yaml = fs.readFileSync(path.join(lib.REPO_ROOT, "render.yaml"), "utf8");
  for (const key of ["VEDRIX_BACKEND", "CF_ACCOUNT_ID", "CF_D1_DATABASE_ID",
                     "CF_D1_TOKEN", "SUPABASE_SERVICE_ROLE_KEY"]) {
    const block = new RegExp("- key: " + key + "\\n\\s+sync: false");
    assert.match(yaml, block, key + " must be sync: false");
    assert.doesNotMatch(yaml, new RegExp("- key: " + key + "\\n\\s+value:"),
      key + " must not carry a value in the repo");
  }
  assert.match(yaml, /- key: SUPABASE_URL/);
});

test("checkExpectations verifies reference counts 65 / 736 / 1536", () => {
  const manifest = { counts: { active: { items: 65, orders: 736 },
                               history: { orders: 1536 } } };
  assert.deepEqual(lib.checkExpectations(manifest,
    { items: 65, activeOrders: 736, historyOrders: 1536 }), []);
  assert.deepEqual(lib.checkExpectations(manifest,
    { items: "65", activeOrders: 737, historyOrders: 1536 }),
    ["active orders: expected 737, backup has 736"]);
  assert.deepEqual(lib.checkExpectations(manifest, {}), []);
});
