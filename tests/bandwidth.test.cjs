"use strict";
/* Bandwidth behaviour against a throwaway local DATA_DIR (default backend,
 * synthetic data only): gzip/brotli negotiation, static ETag/304, state
 * ETag/304 polling, and delta checkout responses with full-state fallback
 * for stale/unknown client revisions. Raw http is used so Accept-Encoding
 * and wire sizes are exactly what the server sent. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");

async function freePort() {
  const srv = net.createServer();
  await new Promise(r => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise(r => srv.close(r));
  return port;
}

function seedState() {
  const items = Array.from({ length: 65 }, (_, i) => ({
    id: "item-" + i, name: "Synthetic Item " + i, category: "Test",
    price: 2 + (i % 20), stock: 50, storeId: "thomaston-raceway"
  }));
  const orders = Array.from({ length: 500 }, (_, i) => ({
    id: 1000 + i, checkoutId: "seed-" + i, storeId: "thomaston-raceway",
    customer: "Walk-in", cashierName: "Cashier 1", payment: "Cash",
    items: [{ id: "item-1", qty: 2, price: 3 }, { id: "item-2", qty: 1, price: 4 }],
    totals: { subtotal: 10, discount: 0, tax: 0.83, total: 10.83 },
    createdAt: new Date(Date.now() - i * 3600000).toISOString()
  }));
  return {
    stores: [{ id: "thomaston-raceway", name: "Thomaston Raceway", address: "" }],
    registers: [{ id: "main-register", name: "Main Register", storeId: "thomaston-raceway" }],
    users: [], promotions: [], waste: [], coupons: [], archivedOrders: [],
    settings: { storeName: "Thomaston Raceway", taxRate: 8.25 },
    nextOrderNumber: 2000, items, orders
  };
}

test("bandwidth: compression, ETag/304, delta checkout", async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vedrix-bandwidth-test-"));
  fs.writeFileSync(path.join(dataDir, "pos-db.json"), JSON.stringify(seedState()));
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

  const raw = (p, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: p, method, headers },
        res => {
          const chunks = [];
          res.on("data", c => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode,
            headers: res.headers, body: Buffer.concat(chunks) }));
        });
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });
  const json = (res) => JSON.parse(
    (res.headers["content-encoding"] === "gzip" ? zlib.gunzipSync(res.body)
      : res.headers["content-encoding"] === "br" ? zlib.brotliDecompressSync(res.body)
      : res.body).toString("utf8"));

  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try { up = (await raw("/register.html")).status === 200; }
    catch { await new Promise(r => setTimeout(r, 50)); }
  }
  assert.ok(up, "server did not start on the isolated port");

  // --- static: identity vs gzip vs brotli, ETag revalidation ---
  const identity = await raw("/app.js");
  assert.equal(identity.status, 200);
  assert.equal(identity.headers["content-encoding"], undefined);
  assert.ok(identity.headers.etag, "static ETag present");
  assert.match(identity.headers["cache-control"], /must-revalidate/);

  const gz = await raw("/app.js", { headers: { "accept-encoding": "gzip" } });
  assert.equal(gz.headers["content-encoding"], "gzip");
  assert.ok(gz.body.length < identity.body.length / 2, "gzip at least halves app.js");
  assert.deepEqual(zlib.gunzipSync(gz.body), identity.body);

  const br = await raw("/app.js", { headers: { "accept-encoding": "gzip, deflate, br" } });
  assert.equal(br.headers["content-encoding"], "br", "brotli preferred when offered");
  assert.deepEqual(zlib.brotliDecompressSync(br.body), identity.body);

  const refused = await raw("/app.js",
    { headers: { "accept-encoding": "gzip;q=0, br;q=0" } });
  assert.equal(refused.headers["content-encoding"], undefined, "q=0 honoured");
  const gzipOnly = await raw("/app.js",
    { headers: { "accept-encoding": "br;q=0, gzip" } });
  assert.equal(gzipOnly.headers["content-encoding"], "gzip");

  const revalidated = await raw("/app.js",
    { headers: { "if-none-match": identity.headers.etag,
                 "accept-encoding": "gzip" } });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.body.length, 0, "304 body is empty");

  // --- login + state: compressed, revision ETag, conditional poll ---
  const login = await raw("/api/login", { method: "POST",
    headers: { "content-type": "application/json", "accept-encoding": "gzip" },
    body: JSON.stringify({ pin: "246810", storeId: "thomaston-raceway" }) });
  assert.equal(login.status, 200);
  assert.equal(login.headers["content-encoding"], "gzip");
  const cookie = String(login.headers["set-cookie"]).split(";")[0];
  const loginBody = json(login);
  assert.ok(loginBody.state.orders.length >= 500);
  assert.ok(loginBody.revision);

  const stateIdentity = await raw("/api/state", { headers: { cookie } });
  const stateGzip = await raw("/api/state",
    { headers: { cookie, "accept-encoding": "gzip" } });
  assert.equal(stateGzip.headers["content-encoding"], "gzip");
  assert.ok(stateGzip.body.length < stateIdentity.body.length / 3,
    "state JSON compresses to under a third");
  assert.deepEqual(json(stateGzip), json(stateIdentity));
  const etag = stateIdentity.headers.etag;
  assert.ok(etag && etag.includes("vedrix-"), "state ETag carries the revision");

  const poll304 = await raw("/api/state",
    { headers: { cookie, "if-none-match": etag } });
  assert.equal(poll304.status, 304);
  assert.equal(poll304.body.length, 0, "unchanged poll is an empty 304");

  const pollLegacy = await raw("/api/state",
    { headers: { cookie, "x-vedrix-revision": loginBody.revision } });
  assert.equal(pollLegacy.status, 200);
  assert.equal(json(pollLegacy).unchanged, true, "legacy revision header still works");
  assert.ok(pollLegacy.body.length < 200, "legacy unchanged reply stays tiny");

  // --- checkout with current revision: delta, not full state ---
  const sale = { order: { storeId: "thomaston-raceway",
    items: [{ id: "item-1", qty: 2, price: 3 }],
    checkoutId: "bw-ticket-1", createdAt: new Date().toISOString(),
    totals: { subtotal: 6, discount: 0, tax: 0.5, total: 6.5 } } };
  const deltaRes = await raw("/api/orders", { method: "POST",
    headers: { cookie, "content-type": "application/json",
               "accept-encoding": "gzip" },
    body: JSON.stringify({ ...sale, revision: loginBody.revision }) });
  assert.equal(deltaRes.status, 201);
  const deltaBody = json(deltaRes);
  assert.equal(deltaBody.state, undefined, "delta response carries no full state");
  assert.equal(deltaBody.delta.type, "checkout");
  assert.equal(deltaBody.delta.order.checkoutId, "bw-ticket-1");
  assert.equal(deltaBody.delta.nextOrderNumber, deltaBody.order.id + 1);
  assert.deepEqual(deltaBody.delta.items,
    [{ id: "item-1", storeId: "thomaston-raceway", stock: 48 }]);
  assert.ok(deltaRes.body.length < stateIdentity.body.length / 20,
    "checkout wire size is a small fraction of full state");

  // The delta was sufficient: server state has the order exactly once.
  let stateNow = json(await raw("/api/state", { headers: { cookie } }));
  assert.equal(stateNow.state.orders.filter(o => o.checkoutId === "bw-ticket-1").length, 1);
  assert.equal(stateNow.state.items.find(i => i.id === "item-1").stock, 48);

  // --- duplicate at current revision: delta; at stale revision: full state ---
  const dupDelta = await raw("/api/orders", { method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ ...sale, revision: deltaBody.revision }) });
  assert.equal(dupDelta.status, 200);
  assert.equal(json(dupDelta).duplicate, true);
  assert.equal(json(dupDelta).state, undefined);
  assert.ok(json(dupDelta).delta);

  const dupStale = await raw("/api/orders", { method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ ...sale, revision: loginBody.revision }) });
  assert.equal(dupStale.status, 200);
  assert.ok(json(dupStale).state, "lost-response retry gets full state to resync");
  stateNow = json(await raw("/api/state", { headers: { cookie } }));
  assert.equal(stateNow.state.orders.filter(o => o.checkoutId === "bw-ticket-1").length, 1,
    "duplicate never double-records");

  // --- checkout from a stale base: full state fallback, still recorded ---
  const sale2 = { order: { ...sale.order, checkoutId: "bw-ticket-2" } };
  const staleRes = await raw("/api/orders", { method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ ...sale2, revision: loginBody.revision }) });
  assert.equal(staleRes.status, 201);
  assert.ok(json(staleRes).state, "stale base falls back to full state");
  assert.equal(json(staleRes).state.orders[0].checkoutId, "bw-ticket-2");

  // --- checkout with no revision (older client): full state, as before ---
  const sale3 = { order: { ...sale.order, checkoutId: "bw-ticket-3" } };
  const legacyRes = await raw("/api/orders", { method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify(sale3) });
  assert.equal(legacyRes.status, 201);
  assert.ok(json(legacyRes).state);
});

test("client: adaptive polling with backoff and delta application are wired", () => {
  const app = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
  assert.match(app, /function scheduleStatePoll/);
  assert.match(app, /POLL_BASE_MS = 30000/);
  assert.match(app, /POLL_MAX_MS = 120000/);
  assert.match(app, /POLL_ERROR_MAX_MS = 240000/);
  assert.match(app, /document\.hidden\) \{ scheduleStatePoll\("skipped"\)/);
  assert.doesNotMatch(app, /setInterval\(refreshRemoteState/);
  assert.match(app, /function applyCheckoutDelta/);
  assert.match(app, /revision: stateRevision/);
  assert.match(app, /if-none-match/);
  assert.match(app, /response\.status === 304/);
});
