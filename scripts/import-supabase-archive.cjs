"use strict";
/* Import Supabase archived batches into D1 vedrix_history. Idempotent:
 * batches are keyed by content hash and anything already in history (under
 * any revision) is skipped, so re-running never double-counts.
 * Dry-run is the default; nothing is written without --apply.
 *
 * From a backup file (preferred: the same file you verified for cutover):
 *   node --env-file=/private/vedrix.env scripts/import-supabase-archive.cjs --in /private/backup.json
 *   node --env-file=/private/vedrix.env scripts/import-supabase-archive.cjs --in /private/backup.json --apply
 * Or read Supabase directly (SUPABASE_* + optional SUPABASE_ARCHIVE_TABLE,
 * plus CF_* for the D1 target; freeze writes on Supabase first):
 *   node --env-file=/private/vedrix.env scripts/import-supabase-archive.cjs --from-supabase [--apply]
 * A raw JSON file of batches ({orders,coupons,waste} objects, an array of
 * them, or {batches:[...]}) is also accepted via --in. */
const lib = require("./vedrix-backup-lib.cjs");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--in") args.in = argv[++i];
    else if (argv[i] === "--from-supabase") args.fromSupabase = true;
    else if (argv[i] === "--apply") args.apply = true;
    else if (argv[i] === "--help" || argv[i] === "-h") args.help = true;
    else throw new Error("Unknown argument: " + argv[i]);
  }
  return args;
}
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || Boolean(args.in) === Boolean(args.fromSupabase)) {
    console.log("Usage: node --env-file=/private/vedrix.env scripts/import-supabase-archive.cjs (--in /private/backup.json | --from-supabase) [--apply]");
    process.exitCode = args.help ? 0 : 1;
    return;
  }
  let entries, skipped = 0, origin;
  if (args.fromSupabase) {
    const fetched = await lib.fetchSupabaseArchiveEntries(process.env);
    entries = fetched.batches; skipped = fetched.skipped; origin = "supabase-live";
  } else {
    const input = lib.readPrivateJson(args.in);
    if (input?.manifest?.format === "vedrix-backup") {
      lib.verifyBackup(input);
      const extracted = lib.extractBatches(input.manifest.source, input.data);
      entries = extracted.batches; skipped = extracted.skipped;
      origin = "backup:" + input.manifest.source;
    } else {
      const raw = Array.isArray(input) ? input
        : Array.isArray(input?.batches) ? input.batches : [input];
      entries = [];
      for (const item of raw) {
        const batch = lib.normalizeBatch(item);
        if (batch) entries.push({ batch, archivedAt: null, origin: "raw-file" });
        else skipped++;
      }
      origin = "raw-file";
    }
  }
  if (!entries.length) throw Object.assign(
    new Error("No recognisable archived batches found; nothing imported. Check SUPABASE_ARCHIVE_TABLE / the input file shape."),
    { status: 503 });
  const result = await lib.importArchiveBatches(entries, process.env,
    { apply: Boolean(args.apply) });
  console.log(JSON.stringify({ ok: true, origin, skippedUnrecognised: skipped, ...result }, null, 2));
  if (!args.apply) console.log("Dry run only — re-run with --apply to write to D1 history.");
}
main().catch(error => {
  console.error("Archive import failed: " + (error.status === 503 ? error.message : "unexpected error; re-running is idempotent."));
  process.exitCode = 1;
});
