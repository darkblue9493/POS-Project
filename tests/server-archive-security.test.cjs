"use strict";
/* Server behaviour against a throwaway local DATA_DIR (default backend, no
 * Supabase/D1 env, no production access): authentication, static-file
 * denials, archive-only handling of >15-day checkouts, duplicate-checkout
 * idempotence, and order-history visibility. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const DAY = 86400000;

async function freePort() {
  const srv = net.createServer();
  await new Promise(r => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise(r => srv.close(r));
  return port;
}

test("local server: auth, static denials, archive-only, history", async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vedrix-server-test-"));
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), DATA_DIR: dataDir,
    REGISTER_PIN: "246810", BACK_OFFICE_PIN: "135791" };
  for (const k of ["VEDRIX_BACKEND", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY",
                   "CF_ACCOUNT_ID", "CF_D1_DATABASE_ID", "CF_D1_TOKEN",
                   "PERSISTENCE_REQUIRED", "RENDER", "RENDER_SERVICE_ID",
                   "RENDER_EXTERNAL_URL"]) delete env[k];
  const child = spawn(process.execPath, ["server.js"],
    { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { child.kill("SIGKILL"); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const root = "http://127.0.0.1:" + port;
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try { up = (await fetch(root + "/register.html")).status === 200; }
    catch { await new Promise(r => setTimeout(r, 50)); }
  }
  assert.ok(up, "server did not start on the isolated port");

  const call = async (p, { cookie = "", method = "GET", body } = {}) => {
    const res = await fetch(root + p, { method,
      headers: { cookie, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined });
    return [res.status, await res.json().catch(() => null),
            res.headers.get("set-cookie") || ""];
  };

  // --- security: no state without a session, wrong PIN rejected ---
  assert.equal((await call("/api/state"))[0], 401);
  assert.equal((await call("/api/login", { method: "POST",
    body: { pin: "000000", storeId: "thomaston-raceway" } }))[0], 401);
  const [loginStatus, loginBody, setCookie] = await call("/api/login",
    { method: "POST", body: { pin: "246810", storeId: "thomaston-raceway" } });
  assert.equal(loginStatus, 200);
  assert.match(setCookie, /HttpOnly/);
  const cookie = setCookie.split(";")[0];
  assert.equal((await call("/api/state", { cookie }))[0], 200);

  // --- security: server/tooling/data files are not served statically ---
  for (const p of ["/server.js", "/vedrix-d1.js", "/import-vedrix.cjs",
                   "/.env", "/data/pos-db.json", "/supabase/schema.sql",
                   "/backup.json.csv", "/%2e%2e/server.js",
                   "/tests/backup-tools.test.cjs", "/pos-db.json",
                   "/package.json", "/render.yaml"]) {
    const res = await fetch(root + p);
    const text = await res.text();
    assert.ok([403, 404].includes(res.status), p + " -> " + res.status);
    assert.ok(!text.includes("SUPABASE_SERVICE_ROLE_KEY"), p + " leaked source");
  }

  // --- archive-only: a >15-day checkout is refused, never recorded ---
  const oldSale = { order: { storeId: "thomaston-raceway",
    items: [{ id: "bonein-box-2", qty: 1 }], checkoutId: "old-ticket",
    createdAt: new Date(Date.now() - 16 * DAY).toISOString(),
    totals: { total: 8.09 } } };
  const [oldStatus, oldBody] = await call("/api/orders",
    { cookie, method: "POST", body: oldSale });
  assert.equal(oldStatus, 409);
  assert.match(oldBody.message, /over 15 days old/);
  let [, stateBody] = await call("/api/state", { cookie });
  assert.equal(stateBody.state.orders.length, 0, "old ticket must not enter history");

  // --- history: a current sale is recorded once; a retry is idempotent ---
  const sale = { order: { storeId: "thomaston-raceway",
    items: [{ id: "bonein-box-2", qty: 2 }], checkoutId: "ticket-1",
    createdAt: new Date().toISOString(), totals: { total: 16.18 } } };
  const [saleStatus, saleBody] = await call("/api/orders",
    { cookie, method: "POST", body: sale });
  assert.equal(saleStatus, 201);
  const [retryStatus, retryBody] = await call("/api/orders",
    { cookie, method: "POST", body: sale });
  assert.equal(retryStatus, 200);
  assert.equal(retryBody.order.id, saleBody.order.id);
  [, stateBody] = await call("/api/state", { cookie });
  assert.equal(stateBody.state.orders.length, 1, "duplicate checkout must not double-record");
  assert.equal(stateBody.state.orders[0].checkoutId, "ticket-1");
  assert.equal(stateBody.state.nextOrderNumber, saleBody.order.id + 1);

  // --- stale-revision whole-state writes are rejected (CAS) ---
  const [putStatus] = await call("/api/state", { cookie, method: "PUT",
    body: { revision: "stale-revision", orders: [] } });
  assert.equal(putStatus, 409);
  [, stateBody] = await call("/api/state", { cookie });
  assert.equal(stateBody.state.orders.length, 1, "stale write must not erase history");

  // --- logout ends the session ---
  await call("/api/logout", { cookie, method: "POST", body: {} });
  assert.equal((await call("/api/state", { cookie }))[0], 401);

  // --- security: backup/tooling source must not be web-readable ---
  // (server.js static deny list; kept last so the checks above still run)
  for (const p of ["/scripts/vedrix-backup-lib.cjs",
                   "/scripts/backup-export.cjs",
                   "/scripts/backup-restore-d1.cjs",
                   "/scripts/import-supabase-archive.cjs"]) {
    const res = await fetch(root + p);
    await res.text();
    assert.ok([403, 404].includes(res.status), p + " -> " + res.status);
  }
});

test("rotate(): only completed >360h records archive; pending/unpaid/invalid stay", () => {
  const { rotate } = require("../vedrix-d1.js");
  const now = Date.now();
  const old = new Date(now - 16 * DAY).toISOString();
  const base = { stores: [{}], items: [{}], users: [], registers: [],
    nextOrderNumber: 10, waste: [], coupons: [], orders: [] };
  const state = { ...base,
    orders: [
      { id: 1, createdAt: old, status: "completed", totals: { total: 1 } },
      { id: 2, createdAt: old, status: "pending", totals: { total: 1 } },
      { id: 3, createdAt: old, pending: true, totals: { total: 1 } },
      { id: 4, createdAt: old, paymentStatus: "unpaid", totals: { total: 1 } },
      { id: 5, createdAt: "invalid", totals: { total: 1 } },
      { id: 6, createdAt: new Date(now - DAY).toISOString(), totals: { total: 1 } }
    ],
    coupons: [
      { code: "expired", createdAt: old, expiresAt: old },
      { code: "still-valid", createdAt: old, expiresAt: "2099-01-01" }
    ],
    waste: [{ id: 1, createdAt: old },
            { id: 2, createdAt: new Date(now - DAY).toISOString() }] };
  const change = rotate(state, now);
  assert.deepEqual(change.archive.orders.map(o => o.id), [1]);
  assert.deepEqual(change.state.orders.map(o => o.id), [2, 3, 4, 5, 6]);
  assert.deepEqual(change.archive.coupons.map(c => c.code), ["expired"]);
  assert.deepEqual(change.state.coupons.map(c => c.code), ["still-valid"]);
  assert.deepEqual(change.archive.waste.map(w => w.id), [1]);
  assert.equal(change.state.waste.length, 1);
  // Nothing eligible -> no rotation (and no history row is written).
  assert.equal(rotate({ ...base, orders: [state.orders[5]] }, now), null);
});
