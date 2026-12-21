"use strict";
/* Export active state + archived history to a private backup file.
 * Usage (credentials only via a private env file outside the repo):
 *   node --env-file=/private/vedrix.env scripts/backup-export.cjs --source d1 --out /private/vedrix-backup-YYYYMMDD.json
 *   node --env-file=/private/vedrix.env scripts/backup-export.cjs --source supabase --out /private/vedrix-backup-YYYYMMDD.json
 * Supabase: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, optional SUPABASE_ARCHIVE_TABLE.
 * D1: CF_ACCOUNT_ID, CF_D1_DATABASE_ID, CF_D1_TOKEN.
 * The file contains business data and PINs: keep it encrypted/off-repo. It is
 * created mode 0600 and never overwrites an existing file. Read-only against
 * the source. Freeze sales/edits first for a consistent snapshot. */
const lib = require("./vedrix-backup-lib.cjs");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (["--source", "--out", "--expect-items", "--expect-active-orders",
         "--expect-history-orders"].includes(argv[i])) args[argv[i].slice(2)] = argv[++i];
    else if (argv[i] === "--help" || argv[i] === "-h") args.help = true;
    else throw new Error("Unknown argument: " + argv[i]);
  }
  return args;
}
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !["d1", "supabase"].includes(args.source) || !args.out) {
    console.log("Usage: node --env-file=/private/vedrix.env scripts/backup-export.cjs --source d1|supabase --out /private/path/backup.json");
    process.exitCode = args.help ? 0 : 1;
    return;
  }
  const backup = args.source === "d1"
    ? await lib.exportFromD1(process.env)
    : await lib.exportFromSupabase(process.env);
  const written = lib.writePrivateFile(args.out, backup);
  const mismatches = lib.checkExpectations(backup.manifest, {
    items: args["expect-items"], activeOrders: args["expect-active-orders"],
    historyOrders: args["expect-history-orders"] });
  console.log(JSON.stringify({
    ok: true, source: args.source, file: written.path, bytes: written.bytes,
    sha256: backup.manifest.sha256, counts: backup.manifest.counts,
    warnings: backup.manifest.warnings,
    countMismatches: mismatches
  }, null, 2));
  if (mismatches.length) {
    console.error("Count verification FAILED against the reference counts " +
      "(the backup file above is still valid). Reconcile before cutover: " +
      mismatches.join("; "));
    process.exitCode = 2;
  }
}
main().catch(error => {
  console.error("Backup export failed: " + (error.status === 503 ? error.message : "unexpected error; no file was written by this run unless reported above."));
  process.exitCode = 1;
});
