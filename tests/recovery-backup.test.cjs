"use strict";
/* Encrypted daily backup: plaintext PIN stripping (plain Supabase shape and
 * gzipped D1 payloads), manifest hashing after stripping, decrypt CLI.
 * Fake PINs/passphrases only; no production access. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const lib = require("../scripts/vedrix-backup-lib.cjs");
const { encryptBackup, decryptBackup } = require("../scripts/backup-daily.cjs");
const d1 = require("../vedrix-d1.js");

const PASS = "long-test-passphrase";
const stateWithPins = () => ({
  stores: [{ id: "sample", pin: "97531", pinHash: "scrypt$16384$8$1$c2FsdA==$aGFzaA==" }],
  users: [{ id: "cashier", pin: "86420" }],
  items: [{ id: "item", stock: 5 }], registers: [], nextOrderNumber: 2002,
  waste: [], coupons: [],
  orders: [{ id: 2001, createdAt: new Date().toISOString(), totals: { total: 9 } }],
  archivedOrders: []
});

test("encrypted Supabase backup: PINs stripped before hashing, decrypted file verifies", () => {
  const state = stateWithPins();
  const data = {
    posStateRows: [
      { id: "primary", state, updated_at: new Date().toISOString() },
      { id: "archive-2026-11", updated_at: new Date().toISOString(),
        state: { orders: [{ id: 1001, pin: "97531", totals: { total: 5 } }], coupons: [], waste: [] } }
    ],
    archiveTable: "pos_archive_batches",
    archiveRows: [{ id: "b1", archived_at: new Date().toISOString(),
      payload: JSON.stringify({ orders: [{ id: 1002, pin: "86420", totals: { total: 6 } }],
                                coupons: [], waste: [] }) }]
  };
  const backup = lib.buildBackup("supabase", data, "fingerprint",
    { active: lib.stateCounts(state) });
  const enc = encryptBackup(backup, PASS);
  const out = decryptBackup(enc, PASS);
  // Regression: stripping after hashing used to make this checksum fail.
  assert.equal(lib.verifyBackup(out).sha256, out.manifest.sha256);
  assert.notEqual(out.manifest.sha256, backup.manifest.sha256,
    "manifest hash is recomputed over the stripped data");
  assert.equal(out.manifest.sha256, lib.sha256(lib.canonical(out.data)));
  assert.equal(out.manifest.plaintextPinsStripped, true);
  assert.ok(out.manifest.warnings.some(w => /stripped before encryption/.test(w)));
  assert.deepEqual(out.manifest.counts, backup.manifest.counts);
  const text = JSON.stringify(out);
  assert.ok(!text.includes('"pin":'), "no plaintext pin field survives");
  assert.ok(!text.includes("97531") && !text.includes("86420"), "PIN values are gone");
  const primary = out.data.posStateRows.find(r => r.id === "primary").state;
  assert.equal(primary.stores[0].pin, undefined);
  assert.equal(primary.stores[0].pinHash, "scrypt$16384$8$1$c2FsdA==$aGFzaA==",
    "pinHash preserved so sign-in still works after restore");
  assert.equal(primary.users[0].pin, undefined);
  assert.equal(JSON.parse(out.data.archiveRows[0].payload).orders[0].pin, undefined,
    "PIN inside a JSON-string archive payload is stripped too");
  assert.equal(backup.data.posStateRows[0].state.stores[0].pin, "97531",
    "sanitising does not mutate the exported backup");
  assert.throws(() => decryptBackup(enc, "wrong-long-passphrase"), /Decryption failed/);
  assert.throws(() => decryptBackup({ format: "nope" }, PASS), /Not a recognised/);
  assert.throws(() => encryptBackup(backup, "short"), /at least 16/);
});

test("encrypted D1 backup: PIN stripped inside gzipped payloads, restore plan is clean", () => {
  const state = stateWithPins();
  const batch = { orders: [{ id: 1001, pin: "97531", totals: { total: 5 } }],
                  coupons: [], waste: [{ id: 1, pin: "86420" }] };
  const data = {
    active: { revision: "rev-1", payload: lib.packed(state),
              moved: lib.packed({ orders: [{ id: 900, pin: "97531", totals: { total: 3 } }],
                                  coupons: [], waste: [] }) },
    history: [{ revision: "rev-0", archived_at: new Date().toISOString(),
                payload: lib.packed(batch) }]
  };
  const backup = lib.buildBackup("d1", data, "fingerprint",
    { active: lib.stateCounts(state), history: lib.batchCounts([batch]) });
  const out = decryptBackup(encryptBackup(backup, PASS), PASS);
  assert.equal(lib.verifyBackup(out).sha256, out.manifest.sha256);
  assert.notEqual(out.manifest.sha256, backup.manifest.sha256);
  const active = lib.unpacked(out.data.active.payload);
  assert.equal(active.stores[0].pin, undefined, "pin inside gzipped active payload stripped");
  assert.equal(active.stores[0].pinHash, state.stores[0].pinHash);
  assert.equal(active.users[0].pin, undefined);
  assert.equal(lib.unpacked(out.data.active.moved).orders[0].pin, undefined,
    "pin inside gzipped active.moved stripped");
  const history = lib.unpacked(out.data.history[0].payload);
  assert.equal(history.orders[0].pin, undefined, "pin inside gzipped history payload stripped");
  assert.equal(history.waste[0].pin, undefined);
  assert.ok(!JSON.stringify(out).includes("97531"));
  // The decrypted backup restores as-is: plan payloads carry no plaintext pin.
  const plan = lib.restorePlan(out);
  assert.equal(lib.unpacked(plan.active.payload).stores[0].pin, undefined);
  assert.equal(lib.unpacked(plan.history[0].payload).orders[0].pin, undefined);
  assert.equal(backup.data.active.payload, data.active.payload,
    "source payload string is not mutated");
});

test("encrypted backup with no plaintext PIN: payload and checksum unchanged", () => {
  const state = stateWithPins();
  delete state.stores[0].pin; delete state.users[0].pin;
  const data = { active: { revision: "rev-1", payload: lib.packed(state), moved: "" },
                 history: [] };
  const backup = lib.buildBackup("d1", data, "fingerprint",
    { active: lib.stateCounts(state) });
  const out = decryptBackup(encryptBackup(backup, PASS), PASS);
  assert.equal(out.manifest.sha256, backup.manifest.sha256);
  assert.equal(out.data.active.payload, data.active.payload,
    "untouched D1 payload stays byte-identical");
  assert.ok(!out.manifest.warnings.some(w => /stripped before encryption/.test(w)));
  // Sanitising is idempotent.
  assert.deepEqual(lib.sanitizeBackup(out), out);
});

test("backup-decrypt CLI: verify-only, decrypt to private file, refuses overwrite/bad passphrase", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vedrix-decrypt-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = stateWithPins();
  const backup = lib.buildBackup("supabase",
    { posStateRows: [{ id: "primary", state }], archiveTable: null, archiveRows: [] },
    "fingerprint", { active: lib.stateCounts(state) });
  const encFile = path.join(dir, "vedrix-backup-2026-12-20.enc.json");
  fs.writeFileSync(encFile, JSON.stringify(encryptBackup(backup, PASS)), { mode: 0o600 });
  const cli = path.join(lib.REPO_ROOT, "scripts", "backup-decrypt.cjs");
  const run = (args, env) => spawnSync(process.execPath, [cli, ...args],
    { encoding: "utf8", env: { ...process.env, ...env } });

  const verified = run(["--in", encFile, "--verify-only"], { BACKUP_PASSPHRASE: PASS });
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(verified.stdout, /"verifiedOnly": true/);
  assert.ok(!verified.stdout.includes(PASS) && !verified.stdout.includes("97531"));

  const outFile = path.join(dir, "vedrix-backup-2026-12-20.json");
  const decrypted = run(["--in", encFile, "--out", outFile], { BACKUP_PASSPHRASE: PASS });
  assert.equal(decrypted.status, 0, decrypted.stderr);
  assert.equal(fs.statSync(outFile).mode & 0o777, 0o600);
  const plain = JSON.parse(fs.readFileSync(outFile, "utf8"));
  assert.equal(lib.verifyBackup(plain).source, "supabase");
  assert.equal(plain.data.posStateRows[0].state.stores[0].pin, undefined);
  assert.ok(!decrypted.stdout.includes(PASS));

  const again = run(["--in", encFile, "--out", outFile], { BACKUP_PASSPHRASE: PASS });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already exists/);

  const wrongOut = path.join(dir, "wrong.json");
  const wrong = run(["--in", encFile, "--out", wrongOut],
    { BACKUP_PASSPHRASE: "wrong-long-passphrase" });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /Decryption failed/);
  assert.ok(!fs.existsSync(wrongOut), "failed decrypt writes no plaintext file");

  const noPass = run(["--in", encFile, "--verify-only"], { BACKUP_PASSPHRASE: "" });
  assert.equal(noPass.status, 1);
  assert.match(noPass.stderr, /BACKUP_PASSPHRASE is not set/);
});

test("workflow passes SUPABASE_ARCHIVE_TABLE; README/runbook match the code", () => {
  const read = p => fs.readFileSync(path.join(lib.REPO_ROOT, p), "utf8");
  assert.match(read(".github/workflows/vedrix-backup.yml"),
    /SUPABASE_ARCHIVE_TABLE: \$\{\{ secrets\.SUPABASE_ARCHIVE_TABLE \}\}/);
  const readme = read("README.md");
  assert.doesNotMatch(readme, /BACK_OFFICE_PIN[^\n]*defaults to/);
  assert.match(readme, /BACK_OFFICE_PIN[^\n]*no default/i);
  const runbook = read("D1-MIGRATION.md");
  assert.match(runbook, /scripts\/backup-decrypt\.cjs/);
  assert.match(runbook, /Encrypted daily backup: decrypt and restore/);
});

test("rotation offloads archivedOrders from active snapshot", () => {
  const old = new Date(Date.now() - 20 * 864e5).toISOString();
  const r = d1.rotate({ orders: [], coupons: [], waste: [],
    archivedOrders: [{ id: 1, createdAt: old, totals: { total: 1 } }] }, Date.now());
  assert.deepEqual(r.state.archivedOrders, []);
  assert.equal(r.archive.orders.length, 1);
});
