"use strict";
// Run on a trusted computer with a fresh, private one-row CSV export.
// Never place the CSV or an environment file under the app's public directory.
//   node --env-file=/private/path/vedrix.env import-vedrix.cjs /private/path/vedrix.csv
// The importer refuses a CSV inside this repository, refuses to overwrite an
// existing D1 store (see vedrix-d1.js importOnce), and prints counts only —
// never the exported state, PINs, or credentials.
const fs = require("node:fs");
const { importOnce } = require("./vedrix-d1.js");
const { assertOutsideRepo } = require("./scripts/vedrix-backup-lib.cjs");

async function main() {
  const input = process.argv[2];
  if (!input || input === "--help" || input === "-h") {
    console.log("Usage: node --env-file=/private/path/vedrix.env import-vedrix.cjs /private/path/vedrix.csv");
    process.exitCode = input ? 0 : 1;
    return;
  }
  const csvPath = assertOutsideRepo(input);
  const stat = fs.statSync(csvPath);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) {
    throw Object.assign(new Error("Export file is missing or unreasonably large."),
      { status: 503 });
  }
  const csv = fs.readFileSync(csvPath, "utf8").replace(/^\uFEFF/, "").trim();
  const match = /^"?vedrix_export"?\r?\n"?([A-Za-z0-9+/]+=*)"?$/.exec(csv);
  if (!match) throw Object.assign(
    new Error("Unexpected CSV. Expected one vedrix_export row."), { status: 503 });
  const data = JSON.parse(Buffer.from(match[1], "base64").toString("utf8"));
  if (!data.orders?.length || !data.stores?.length || !data.items?.length) {
    throw Object.assign(new Error("Incomplete export."), { status: 503 });
  }
  const result = await importOnce(data);
  console.log("Imported and verified against source", result);
}
main().catch(error => {
  console.error(error.status === 503 ? error.message
    : "Import failed. Check the local export file. Keep the original database.");
  process.exitCode = 1;
});
