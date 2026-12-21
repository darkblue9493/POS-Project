"use strict";
/* Restore a Vedrix backup into an ISOLATED Cloudflare D1 database.
 * Usage:
 *   node --env-file=/private/vedrix-restore.env scripts/backup-restore-d1.cjs \
 *     --in /private/vedrix-backup-YYYYMMDD.json --confirm-isolated-target
 * CF_ACCOUNT_ID / CF_D1_DATABASE_ID / CF_D1_TOKEN in the env file must point
 * at a fresh, isolated D1 database — never the live register database.
 * Refuses to overwrite a different active state/history, refuses restoring a
 * D1 backup onto its own source database, verifies the backup sha256 first,
 * and reads the result back before reporting success. Re-running with the
 * same backup is idempotent. */
const lib = require("./vedrix-backup-lib.cjs");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--in") args.in = argv[++i];
    else if (argv[i] === "--confirm-isolated-target") args.confirmIsolated = true;
    else if (argv[i] === "--help" || argv[i] === "-h") args.help = true;
    else throw new Error("Unknown argument: " + argv[i]);
  }
  return args;
}
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.in) {
    console.log("Usage: node --env-file=/private/vedrix-restore.env scripts/backup-restore-d1.cjs --in /private/path/backup.json --confirm-isolated-target");
    process.exitCode = args.help ? 0 : 1;
    return;
  }
  const backup = lib.readPrivateJson(args.in);
  const manifest = lib.verifyBackup(backup);
  const result = await lib.restoreToD1(backup, process.env,
    { confirmIsolated: Boolean(args.confirmIsolated) });
  console.log(JSON.stringify({
    ok: true, backupSource: manifest.source, backupSha256: manifest.sha256, ...result
  }, null, 2));
}
main().catch(error => {
  console.error("Restore failed: " + (error.status === 503 ? error.message : "unexpected error; do not switch traffic to the target database."));
  process.exitCode = 1;
});
