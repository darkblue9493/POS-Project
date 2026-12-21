"use strict";
/* Decrypt an encrypted daily backup (scripts/backup-daily.cjs /
 * .github/workflows/vedrix-backup.yml) into a plain Vedrix backup file that
 * scripts/backup-restore-d1.cjs can restore. Full runbook: D1-MIGRATION.md,
 * "Encrypted daily backup: decrypt and restore".
 *
 * Usage (passphrase only via a private env file outside the repo — never on
 * the command line, where it would land in shell history / process lists):
 *   node --env-file=/private/vedrix.env scripts/backup-decrypt.cjs \
 *     --in /private/vedrix-backup-YYYY-MM-DD.enc.json \
 *     --out /private/vedrix-backup-YYYY-MM-DD.json
 *   node --env-file=/private/vedrix.env scripts/backup-decrypt.cjs \
 *     --in /private/vedrix-backup-YYYY-MM-DD.enc.json --verify-only
 * The env file sets BACKUP_PASSPHRASE (the same passphrase the backup was
 * sealed with; there is no recovery if it is lost). Input and output must be
 * absolute paths outside the repository/web root; the output is created mode
 * 0600 and never overwrites an existing file. The decrypted backup's
 * manifest SHA-256 is verified before anything is written, and neither the
 * passphrase nor state contents are ever printed. The decrypted file still
 * contains business data and pinHash values: keep it private and delete it
 * securely once the restore/drill is done. */
const lib = require("./vedrix-backup-lib.cjs");
const { decryptBackup } = require("./backup-daily.cjs");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--in" || argv[i] === "--out") args[argv[i].slice(2)] = argv[++i];
    else if (argv[i] === "--verify-only") args.verifyOnly = true;
    else if (argv[i] === "--help" || argv[i] === "-h") args.help = true;
    else throw new Error("Unknown argument: " + argv[i]);
  }
  return args;
}
function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.in || (!args.out && !args.verifyOnly) ||
      (args.out && args.verifyOnly)) {
    console.log("Usage: node --env-file=/private/vedrix.env scripts/backup-decrypt.cjs " +
      "--in /private/backup.enc.json (--out /private/backup.json | --verify-only)");
    process.exitCode = args.help ? 0 : 1;
    return;
  }
  const enc = lib.readPrivateJson(args.in);
  const backup = decryptBackup(enc, process.env.BACKUP_PASSPHRASE || "");
  const manifest = lib.verifyBackup(backup);
  const summary = {
    ok: true, backupSource: manifest.source, backupCreatedAt: manifest.createdAt,
    sha256: manifest.sha256, counts: manifest.counts, warnings: manifest.warnings
  };
  if (args.verifyOnly) {
    console.log(JSON.stringify({ ...summary, verifiedOnly: true }, null, 2));
    return;
  }
  const written = lib.writePrivateFile(args.out, backup);
  console.log(JSON.stringify({ ...summary, file: written.path, bytes: written.bytes }, null, 2));
  console.log("Decrypted backup verified. Restore it only into an isolated D1 " +
    "(scripts/backup-restore-d1.cjs --confirm-isolated-target), then delete " +
    "the decrypted file securely.");
}
try { main(); } catch (error) {
  console.error("Decrypt failed: " + error.message);
  process.exitCode = 1;
}
