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
      !Number.isSafeInteger(Number(state.nextOrderNumber)) || Number(state.nextOrderNumber)<1) {
    throw failure("Invalid Vedrix state. Verify the source export.");
  }
}
const active = "SELECT revision, payload FROM vedrix_active WHERE id=1";
async function importOnce(state) {
  validate(state);
  const payload = packed(state);
  if (payload.length > 1800000) throw failure("Export requires splitting before D1 import.");
  await query("CREATE TABLE IF NOT EXISTS vedrix_active(id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL, payload TEXT NOT NULL, moved TEXT NOT NULL)");
  await query("CREATE TABLE IF NOT EXISTS vedrix_history(revision TEXT PRIMARY KEY, archived_at TEXT NOT NULL, payload TEXT NOT NULL)");
  await query("CREATE TRIGGER IF NOT EXISTS vedrix_archive AFTER UPDATE ON vedrix_active WHEN NEW.moved <> '' BEGIN INSERT INTO vedrix_history VALUES(NEW.revision, datetime('now'), NEW.moved); END");
  const revision = randomUUID();
  await query("INSERT INTO vedrix_active VALUES(1, ?, ?, '') ON CONFLICT(id) DO NOTHING", [revision, payload]);
  const [saved] = await query(active);
  if (!saved || !isDeepStrictEqual(unpacked(saved.payload),state)) {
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
  return Object.keys(archive).length ? { state: {...state,...changes}, archive } : null;
}
function money(n){return "$"+(Number(n)||0).toFixed(2);}
function buildReport(state, expiring, now){
  const cutoff=now-15*86400000;
  const recent=(state.orders||[]).filter(o=>Date.parse(o.createdAt)>=cutoff);
  const sum=(list,k)=>list.reduce((a,o)=>a+(Number(o.totals?.[k])||0),0);
  const days={};
  for(const o of recent){const d=String(o.createdAt).slice(0,10);days[d]=(days[d]||0)+(Number(o.totals?.total)||0);}
  const csv=["id,createdAt,subtotal,discount,tax,total",...recent.map(o=>[o.id,o.createdAt,o.totals?.subtotal||0,o.totals?.discount||0,o.totals?.tax||0,o.totals?.total||0].join(","))].join("\n");
  const text=["Vedrix POS sales report (latest 15 days)","Generated: "+new Date(now).toISOString(),
    "Receipts: "+recent.length,"Subtotal: "+money(sum(recent,"subtotal")),"Discount: "+money(sum(recent,"discount")),
    "Tax: "+money(sum(recent,"tax")),"Total: "+money(sum(recent,"total")),"",
    "Daily totals:",...Object.entries(days).sort().map(([d,v])=>d+": "+money(v)),"",
    "Receipts older than 15 days deleted after this email: "+expiring.length+" ("+money(sum(expiring,"total"))+")",
    "Products, inventory, stores and settings are preserved."].join("\n");
  return {recent,expiring,text,csv,total:sum(recent,"total")};
}
async function sendReport(state, expiring, now, fetchImpl=fetch){
  const key=process.env.RESEND_API_KEY, from=process.env.SALES_REPORT_FROM;
  const to=process.env.SALES_REPORT_EMAIL_TO||"sr1088inc@yahoo.com";
  if(!key||!from) return false;
  const r=buildReport(state,expiring,now);
  const res=await fetchImpl("https://api.resend.com/emails",{method:"POST",
    headers:{Authorization:"Bearer "+key,"Content-Type":"application/json"},
    body:JSON.stringify({from,to:[to],subject:"Vedrix POS 15-day sales report "+new Date(now).toISOString().slice(0,10),
      text:r.text,attachments:[{filename:"vedrix-sales-15-days.csv",content:Buffer.from(r.csv).toString("base64")}]})});
  return res.ok;
}
let cache, nextRotation = 0;
async function write(state, expected, archive) {
  validate(state);
  const payload=packed(state), moved=archive ? packed(archive) : "";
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
      nextRotation=now+3600000;
      const change=rotate(state,now);
      const last=Date.parse(state.settings?.salesReportLastSentAt||"")||0;
      if (now-last>=86400000) {
        const expiring=change?.archive?.orders||[];
        let sent=false;
        try { sent=await sendReport(state,expiring,now); } catch { sent=false; }
        if (sent) {
          const nextState={...(change?change.state:state),
            settings:{...(state.settings||{}),salesReportLastSentAt:new Date(now).toISOString()}};
          const revision=await write(nextState,row.revision,null);
          if (!revision) continue;
          return {state:nextState,revision};
        }
      }
    }
    return {state,revision:row.revision};
  }
  throw failure("Register busy. Retry the same ticket.");
}
module.exports={read,write,importOnce,rotate,buildReport,sendReport};
