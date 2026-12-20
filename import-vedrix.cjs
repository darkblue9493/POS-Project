"use strict";
// Run on a trusted computer with a fresh, private one-row CSV export.
// Never place the CSV or an environment file under the app's public directory.
const fs=require("node:fs");
const {importOnce}=require("./vedrix-d1.js");
async function main(){
  const csv=fs.readFileSync(process.argv[2],"utf8").replace(/^\uFEFF/,"").trim();
  const match=/^"?vedrix_export"?\r?\n"?([A-Za-z0-9+/]+=*)"?$/.exec(csv);
  if (!match) throw Error("Unexpected CSV. Expected one vedrix_export row.");
  const data=JSON.parse(Buffer.from(match[1],"base64").toString("utf8"));
  if(!data.orders?.length || !data.stores?.length || !data.items?.length) throw Error("Incomplete export.");
  const result=await importOnce(data);
  console.log("Imported and verified against source",result);
}
main().catch(error=>{
  console.error(error.status===503?error.message:"Import failed. Check the local export file. Keep the original database.");
  process.exitCode=1;
});
