const test=require('node:test'),assert=require('node:assert');
const d1=require('../vedrix-d1.js');
test('report totals and email gate',async()=>{
 const now=Date.parse('2026-12-20T00:00:00Z');
 const state={orders:[{id:1,createdAt:'2026-12-19T00:00:00Z',totals:{subtotal:10,discount:1,tax:1,total:10}}]};
 const r=d1.buildReport(state,[{id:2,totals:{total:5}}],now);
 assert.equal(r.recent.length,1);assert.equal(r.total,10);assert.match(r.csv,/1,2026/);
 delete process.env.RESEND_API_KEY;delete process.env.SALES_REPORT_FROM;
 assert.equal(await d1.sendReport(state,[],now),false);
 process.env.RESEND_API_KEY='test';process.env.SALES_REPORT_FROM='pos@example.com';
 let body;assert.equal(await d1.sendReport(state,[],now,async(u,o)=>{body=JSON.parse(o.body);return{ok:true}}),true);
 assert.deepEqual(body.to,['sr1088inc@yahoo.com']);assert.ok(body.attachments[0].content);
});
