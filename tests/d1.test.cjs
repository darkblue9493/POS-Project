"use strict";
const test=require('node:test');
const assert=require('node:assert/strict');
const { DatabaseSync }=require('node:sqlite');
const {gunzipSync}=require('node:zlib');
const d1=require('../vedrix-d1.js');
const past=new Date(Date.now()-16*86400000).toISOString();
const sample={
 stores:[{id:'sample'}],items:[{id:'item',stock:29}],users:[],registers:[],nextOrderNumber:3273,
 waste:[{id:1,createdAt:past}],coupons:[{code:'old',createdAt:past,expiresAt:past},{code:'open',createdAt:past,expiresAt:'2099-01-01'}],
 orders:[{id:1001,createdAt:past,totals:{total:125}},{id:1002,createdAt:past,status:'pending',totals:{}},{id:1003,createdAt:'invalid',totals:{}},
 ...Array.from({length:736},(_,i)=>({id:i+1004,createdAt:new Date().toISOString(),totals:{total:1},description:"Demo".repeat(350)}))]
};
test('Rotate only at >360 hours',()=>{
 const exact={...sample,orders:sample.orders.slice(0,1),coupons:[],waste:[]};
 assert.equal(d1.rotate(exact,Date.parse(past)+15*86400000),null);
 assert.equal(d1.rotate(exact,Date.parse(past)+15*86400000+1).archive.orders.length,1);
});
test('D1 snapshot with SQLite and a simulated Cloudflare API', async t=>{
 const db=new DatabaseSync(':memory:');
 const original=global.fetch;
 t.after(()=>{global.fetch=original;db.close()});
 Object.assign(process.env,{CF_ACCOUNT_ID:'f'.repeat(32),CF_D1_DATABASE_ID:'00000000-0000-0000-0000-000000000000',CF_D1_TOKEN:'mock',RESEND_API_KEY:'mock',SALES_REPORT_FROM:'pos@example.com'});
 let fail=false;
 global.fetch=async (url,opts)=>{
  if(url==='https://api.resend.com/emails')return Response.json({id:'mock'}); assert.match(url,/^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\//);
  if(fail)return Response.json({success:false,errors:[{message:"do not disclose"}]},{status:429});
  const {sql,params}=JSON.parse(opts.body);
  return Response.json({success:true,result:[{success:true,results:db.prepare(sql).all(...params)}]});
 };
 await assert.rejects(d1.importOnce({}),/Invalid/);
 const imported=await d1.importOnce(sample);
 assert.equal(imported.orders,739);
 await assert.rejects(d1.importOnce({...sample,nextOrderNumber:11111}),/differs/);
 assert.equal((await d1.importOnce(sample)).revision,imported.revision);
 const {state,revision}=await d1.read();
 assert.notEqual(revision,imported.revision);
 assert.equal(state.orders.length,738);
 assert.equal(state.orders[0].status,'pending');
 assert.equal(state.coupons[0].code,'open');
 assert.equal(state.waste.length,0);
 assert.deepEqual(state.items,sample.items);
 const archived=db.prepare('SELECT payload FROM vedrix_history').all();
 assert.equal(archived.length,0,'expired receipts deleted after email, not archived');
 assert.ok((await d1.read(revision)).unchanged);
 const first=await d1.read(); first.state.items[0].stock=0;
 assert.equal((await d1.read()).state.items[0].stock,29);
 const saves=await Promise.all([d1.write(state,revision),d1.write(state,revision)]);
 assert.equal(saves.filter(Boolean).length,1);
 assert.equal(await d1.write(sample,imported.revision),null);
 fail=true;await assert.rejects(d1.read(),/failed \(429\)/);
 fail=false;db.exec('DELETE FROM vedrix_active');
 await assert.rejects(d1.read(),/no imported store/);
});
test('Two live HTTP register sessions against the SQLite D1 simulator', async t=>{
 const db=new DatabaseSync(':memory:');
 const original=global.fetch;
 const http=require('node:http'), os=require('node:os');
 const create=http.createServer, interfaces=os.networkInterfaces;
 let server, apiError=false;
 t.after(()=>{global.fetch=original;http.createServer=create;os.networkInterfaces=interfaces;db.close();server?.close()});
 Object.assign(process.env,{CF_ACCOUNT_ID:'a'.repeat(32),CF_D1_DATABASE_ID:'00000000-0000-0000-0000-000000000000',CF_D1_TOKEN:'mock',PORT:'0',REGISTER_PIN:'123000',VEDRIX_BACKEND:'d1',PERSISTENCE_REQUIRED:'true'});
 global.fetch=async(url,opts)=>{
  if(url.startsWith('http://127.0.0.1:'))return original(url,opts);
  assert.ok(url.startsWith('https://api.cloudflare.com/'));
  if(apiError)return Response.json({success:false},{status:429});
  const {sql,params}=JSON.parse(opts.body);
  return Response.json({success:true,result:[{success:true,results:db.prepare(sql).all(...params)}]});
 };
 await d1.importOnce({...sample,orders:sample.orders.slice(-1),coupons:[],waste:[],items:[{id:'item',storeId:'sample',stock:29}]});
 http.createServer=(...args)=>(server=create(...args));
 os.networkInterfaces=()=>({});
 require('../server.js');
 await require('node:events').once(server,'listening');
 http.createServer=create;
 const root='http://127.0.0.1:'+server.address().port;
 async function call(path,cookie='',data=null,headers={}) {
  const result=await fetch(root+'/api/'+path,{method:data?'POST':'GET',headers:{cookie,'content-type':'application/json',...headers},body:data?JSON.stringify(data):undefined});
  return [result.status,await result.json(),result.headers.get('set-cookie')?.split(';')[0]];
 }
 assert.equal((await call('state'))[0],401);
 const login=()=>call('login','',{pin:'123000',storeId:'sample'});
 const [ok,initial,c]=await login();assert.equal(ok,200);
 const second=(await login())[2];
 const sale={order:{storeId:'sample',items:[{id:'item',qty:2}],checkoutId:'one',createdAt:new Date().toISOString(),totals:{total:15}}};
 const saved=await Promise.all([call('orders',c,sale),call('orders',second,sale)]);
 assert.deepEqual(saved.map(r=>r[0]).sort(),[200,201]);
 const [status,now]=await call('state',second,null,{'x-vedrix-revision':initial.revision});
 assert.equal(status,200);assert.equal(now.state.orders.length,2);assert.equal(now.state.items[0].stock,27);
 assert.equal((await call('state',c,null,{'x-vedrix-revision':now.revision}))[1].unchanged,true);
 assert.equal((await fetch(root+'/vedrix-d1.js')).status,403);
 apiError=true;
 assert.equal((await call('orders',c,sale))[0],503);
 assert.equal((await login())[0],503);
});
