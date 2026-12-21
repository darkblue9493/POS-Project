# Vedrix on Cloudflare D1 — migration, backup, rollback runbook

This is an opt-in storage driver for POS-Project. With `VEDRIX_BACKEND` unset
(or blank) the server keeps its existing Supabase storage. **Never use two
writable providers simultaneously.** Supabase stays configured in
`render.yaml` during and after cutover as the rollback/recovery source; do
not remove `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` when switching.

`render.yaml` declares `VEDRIX_BACKEND`, `CF_ACCOUNT_ID`,
`CF_D1_DATABASE_ID` and `CF_D1_TOKEN` as `sync: false`: Render prompts for
the values and **no value is stored in this repo**. For the existing service,
set them in the Render dashboard Environment settings. Leave
`VEDRIX_BACKEND` unset/blank until the cutover step below.

## Tools (scripts/)

No dependencies; Node built-ins only. Credentials come only from a private
env file outside the repo (`node --env-file=/private/vedrix.env ...`, mode
600, never committed, never pasted in chat). The tools never print
credentials or state contents, and provider error bodies are never echoed.

| Tool | What it does | Writes? |
| --- | --- | --- |
| `scripts/backup-export.cjs --source d1\|supabase --out /private/file.json` | Exports active state **and** archived history to one private file (mode 0600, refuses paths inside the repo, refuses to overwrite) with a manifest: source, timestamp, counts, and a SHA-256 over the data section. | Read-only on source |
| `scripts/backup-restore-d1.cjs --in /private/file.json --confirm-isolated-target` | Restores a backup (either source) into an **isolated** D1. Verifies the SHA-256 first, refuses to overwrite a different active state/history, refuses restoring a D1 backup onto its own source database, reads back and verifies. Re-running the same backup is idempotent. | Target D1 only |
| `scripts/backup-daily.cjs` | Encrypted daily backup (scheduled by `.github/workflows/vedrix-backup.yml`): exports from D1/Supabase, strips plaintext `pin` fields — including inside D1 gzipped payloads, preserving `pinHash` — recomputes the manifest SHA-256 over the stripped data, seals with AES-256-GCM/scrypt under `BACKUP_PASSPHRASE`, and verifies the sealed file decrypts and checksums before reporting success. | Read-only on source |
| `scripts/backup-decrypt.cjs --in /private/file.enc.json --out /private/file.json` (or `--verify-only`) | Decrypts an encrypted daily backup with `BACKUP_PASSPHRASE` from the private env file, verifies the manifest SHA-256, and writes the plain backup (mode 0600, outside the repo, never overwrites) ready for `backup-restore-d1.cjs`. `--verify-only` decrypts and verifies without writing plaintext. See the runbook below. | Local file only |
| `scripts/import-supabase-archive.cjs --in /private/file.json [--apply]` or `--from-supabase [--apply]` | Imports Supabase archived batches into D1 `vedrix_history`. **Dry-run by default.** Idempotent: batches are keyed by content hash and anything already in history (any revision) is skipped, so re-runs never double-count. | Only with `--apply` |
| `import-vedrix.cjs /private/vedrix.csv` | One-time active-state import from the Supabase CSV export below. Refuses a CSV inside the repo and refuses to overwrite an existing D1 store. | Target D1 only |

Plain `backup-export.cjs` files contain business data and may contain
legacy plaintext PINs in plain JSON. Store them encrypted, outside the
repo/web root, with access limited to the owner. Encrypted daily backups
(`backup-daily.cjs`) strip plaintext `pin` fields before sealing —
including inside D1 gzipped payloads — while preserving `pinHash` values,
and their manifest SHA-256 is computed over the stripped data, so a
decrypted daily backup verifies and restores directly. A store/user that
had only a plaintext pin (never migrated to a `pinHash` by the server) will
need its PIN reset after such a restore (stores may fall back to
`REGISTER_PIN`); the manifest warning says so whenever a pin was stripped.
A backup is only proven once a restore drill (below) has succeeded.

Supabase archive location: the existing production archive/recovery table
was created outside this repo, so its name/shape must be confirmed by the
operator. Set `SUPABASE_ARCHIVE_TABLE=<table>` in the private env file if
archived batches live in their own table (the tools accept a JSON
`payload`/`state`/`data`/`batch` column of `{orders,coupons,waste}`, or a
full state object). Archived batches stored as extra `pos_state` rows are
always included. If `SUPABASE_ARCHIVE_TABLE` is unset the export warns that
only `pos_state` rows were captured — do not cut over on such a backup until
you have confirmed where the archived batches actually live.
`supabase/schema.sql` defines the canonical `pos_archive_batches` shape for
a fresh project; do not run it against production before checking what
already exists there.

## Before switching

1. Use Node 22.13 or newer for the local tests. Run `npm test`
   (`node --test tests/*.test.cjs`) from the repository root. Tests simulate
   the D1 HTTP API with in-memory SQLite, use a fake Supabase endpoint, and
   spawn the server against a throwaway local `DATA_DIR`. They never touch
   production. The real D1 API and the live checkout must still be verified
   separately on an isolated database.
2. In Cloudflare create an empty D1 database dedicated to Vedrix on the Free
   plan. Create a token with D1 Edit permission scoped to the intended
   account. Keep it private. No global API key is needed. Note the token
   can edit D1 databases in that account, so keep the account/token
   dedicated and rotate the token if it is ever exposed.
3. Rehearse on an isolated database: restore a backup into it
   (`backup-restore-d1.cjs`), run the archive import dry-run then `--apply`,
   re-run both to confirm idempotence, and verify two simultaneous
   checkouts, reopening the application, inventory, and order history with
   sample sales. Use a separate test database for test transactions — never
   test sales in the production D1.
4. Confirm the deployed server returns 403 for `/scripts/*` and `/tests/*`
   (tooling/test source must not be web-readable) before relying on this
   branch in production.
5. Freeze sales and edits on the source. Leave any pending checkout intact
   on its original device. Keep the private Supabase recovery table and
   archived batches. Do not switch while the old service is accepting new
   orders.

## Backup (take before cutover, then on a schedule)

While frozen, export from Supabase and verify the reference counts (next
section). Replace the paths with private files outside the repo:

```sh
node --env-file=/private/vedrix.env scripts/backup-export.cjs \
  --source supabase --out /private/vedrix-backup-YYYYMMDD-HHMM.json \
  --expect-items 65 --expect-active-orders 736 --expect-history-orders 1536
```

Exit code 2 means the backup was written and is valid, but counts differ
from the reference — reconcile before cutover (sales since the reference
snapshot are the usual cause; an unexplained difference is a stop).
Warnings in the output (e.g. archive table not set, unrecognised archive
rows) are also stops until explained.

After cutover, take the same backup from D1 on a schedule from a trusted
machine (daily is a reasonable starting point for a single store; keep
several generations, encrypted, off the web service):

```sh
node --env-file=/private/vedrix.env scripts/backup-export.cjs \
  --source d1 --out /private/vedrix-backup-YYYYMMDD-HHMM.json
```

Monthly restore drill: decrypt the latest encrypted daily backup and
restore it into a fresh isolated D1 (runbook below), confirm the printed
counts match the backup manifest, then delete the drill database. Never
restore over the live register database — the tool refuses a differing
active state, but the isolated-target rule is the operator's first defence.

## Encrypted daily backup: decrypt and restore

`.github/workflows/vedrix-backup.yml` runs `scripts/backup-daily.cjs` daily
(07:17 UTC) and on manual dispatch, retaining the encrypted file as a
workflow artifact for 30 days. It reads these GitHub Actions secrets —
create/rotate them in the repository's Actions secrets settings, never in
the repo or chat: `BACKUP_PASSPHRASE` (at least 16 characters),
`BACKUP_SOURCE` (`d1` or `supabase`), the matching provider credentials
(`CF_ACCOUNT_ID` / `CF_D1_DATABASE_ID` / `CF_D1_TOKEN`, or `SUPABASE_URL` /
`SUPABASE_SERVICE_ROLE_KEY`), `SUPABASE_ARCHIVE_TABLE` when archived batches
live in their own Supabase table (without it a Supabase-source backup
captures only `pos_state` rows and the run output warns — treat that warning
as a stop until the archive location is confirmed), and optionally
`BACKUP_UPLOAD_URL` / `BACKUP_ALERT_WEBHOOK`.

**Passphrase custody:** keep `BACKUP_PASSPHRASE` in a password manager,
separate from the backup artifacts. There is no recovery: without it every
encrypted backup is unrecoverable, and anyone holding both an artifact and
the passphrase holds the business data. Rotating it only affects future
backups; keep the old passphrase until every backup sealed with it has
expired.

To decrypt and restore (disaster recovery, or the monthly drill — use the
latest artifact so the drill proves the whole chain):

1. Download the `vedrix-encrypted-backup-<run_id>` artifact from the
   workflow run and move the `.enc.json` file to a private directory
   **outside** the repo/web root (the tools refuse paths inside it).
2. Put `BACKUP_PASSPHRASE=...` in a private env file outside the repo
   (mode 600). Never pass the passphrase on the command line.
3. Optionally verify without writing plaintext:
   `node --env-file=/private/vedrix.env scripts/backup-decrypt.cjs --in /private/vedrix-backup-YYYY-MM-DD.enc.json --verify-only`
   Check the printed source, counts, and warnings against expectations.
4. Decrypt:
   `node --env-file=/private/vedrix.env scripts/backup-decrypt.cjs --in /private/vedrix-backup-YYYY-MM-DD.enc.json --out /private/vedrix-backup-YYYY-MM-DD.json`
   The manifest SHA-256 is verified before the plain file is written
   (mode 0600, never overwriting). A checksum or decryption failure means
   wrong passphrase or a corrupt file — do not restore from it; try another
   generation.
5. Restore the decrypted file into a **fresh isolated** D1 (never over the
   live register database), with the target's `CF_*` values in the env file:
   `node --env-file=/private/vedrix-restore.env scripts/backup-restore-d1.cjs --in /private/vedrix-backup-YYYY-MM-DD.json --confirm-isolated-target`
   Confirm the printed counts match the decrypt step, then verify sign-in
   (store/cashier PINs work via preserved `pinHash`; reset any PIN the
   manifest warning flags as plaintext-only), menu/stock, and order history
   before pointing the app at the restored database (cutover/rollback rules
   above still apply).
6. Delete the decrypted plain file securely once the restore/drill is done;
   keep only the encrypted artifact. For a drill, also delete the drill D1
   database afterwards.

## Reconciliation and count verification

Reference counts for this cutover (confirm them against the frozen source;
live counts change with every sale, so re-derive them at freeze time rather
than treating them as permanent):

| Count | Reference | Where it appears |
| --- | --- | --- |
| Menu items | **65** | manifest `counts.active.items` |
| Active orders | **736** | manifest `counts.active.orders` |
| Archived orders | **1536** | manifest `counts.totalArchivedOrders` (= `counts.history.orders` batches + `counts.active.archivedOrders` kept in the active snapshot; the two must not overlap) |
| Total orders (active + archived) | **2272** | sum of the two above |

Checks, all while the source is frozen:

1. Backup manifest counts match the reference (or every difference is a
   known sale/edit since the snapshot). `--expect-*` flags automate this.
2. `counts.active.nextOrderNumber` is greater than every active order id,
   and matches the source; the next ticket number must not reuse an id.
3. Stores, registers, users, coupons, waste counts match the source export;
   spot-check menu prices and stock for several items in both systems.
4. Archived + active order total is unchanged by the transfer (2272 at the
   reference snapshot): archive import/restore output counts must show the
   same history order total, with `alreadyPresent` accounting for any
   batches that were already in D1 — never a higher total (double-count)
   or a lower one (lost batches).
5. No order id appears in both active state and history (a completed
   >15-day receipt belongs in exactly one place; pending/unpaid/invalid-date
   orders stay active). Spot-check the oldest active orders and a sample of
   archived ids.
6. Source revision/`updated_at` has not changed during the transfer. If it
   has, the freeze was broken: stop, re-freeze, re-export.
7. After switching, verify `/api/storage-status` reports Cloudflare D1
   (reads only), sign-in works, menu/prices/counts/stock match, and the
   first real sale appears exactly once in order history with inventory
   decremented as seen from a second register.

## Transfer (active state) and archive import

Option A (preferred, one file): restore the verified Supabase backup into
the new isolated production D1 — this carries active state **and** history:

```sh
node --env-file=/private/vedrix-d1.env scripts/backup-restore-d1.cjs \
  --in /private/vedrix-backup-YYYYMMDD-HHMM.json --confirm-isolated-target
```

Option B (CSV active import + separate archive import): while frozen, run
this read-only query in the Supabase SQL editor and export the single row
as CSV to a trusted computer, outside the repo/web root. It contains
business data and PINs in reversible encoding — do not send it in chat,
email, or a ticket.

```sql
select replace(encode(convert_to(state::text, 'UTF8'), 'base64'), chr(10), '') as vedrix_export
from public.pos_state where id = 'primary';
```

```sh
node --env-file=/private/vedrix-d1.env import-vedrix.cjs /private/vedrix.csv
node --env-file=/private/vedrix-d1.env scripts/import-supabase-archive.cjs \
  --in /private/vedrix-backup-YYYYMMDD-HHMM.json          # dry run: review counts
node --env-file=/private/vedrix-d1.env scripts/import-supabase-archive.cjs \
  --in /private/vedrix-backup-YYYYMMDD-HHMM.json --apply  # then write
```

`state.archivedOrders` travels inside the active snapshot and is
deliberately **not** also imported into `vedrix_history` — that would
double-count archived history. Either way the importers will not overwrite an existing store, read the D1
record back, and compare against the source. If anything differs, stop.
Keep an encrypted independent backup. Never leave exports or environment
files in the web service directory.

## Cutover

1. Deploy the reviewed branch to POS-Project with its existing (Supabase)
   settings first and confirm the register still works on Supabase.
2. Freeze sales/edits. Take and verify the final backup (above).
3. Transfer active state + archive into the production D1 (above) and
   reconcile counts.
4. In Render, set `CF_ACCOUNT_ID`, `CF_D1_DATABASE_ID`, `CF_D1_TOKEN` and
   `VEDRIX_BACKEND=d1` together, keeping the existing PIN and Supabase
   configuration. Redeploy/restart.
5. Verify per Reconciliation step 7. Keep Supabase intact and untouched as
   the recovery source; do not let the old backend accept orders again
   unless rolling back (below).
6. Unfreeze. Watch the first sales, D1 usage in Cloudflare, and Render logs.

## Rollback

- **Before the first D1 sale:** if anything is wrong, unset
  `VEDRIX_BACKEND` (or set it blank) in Render and redeploy, provided the
  Supabase service is healthy and still holds the frozen state. No data has
  diverged yet.
- **After any D1 sale or edit:** do **not** simply flip back — Supabase is
  now stale and switching would lose orders or double-charge. Freeze the
  store, export a D1 backup (`--source d1`), reconcile the D1-only changes
  (new orders, stock, coupons) against Supabase with a manager, and only
  then decide. Restoring the D1 backup into a fresh isolated D1 and
  re-pointing `CF_D1_DATABASE_ID` is usually safer than returning to
  Supabase.
- A checkout older than 15 days is refused by the register (409) rather
  than recorded, because it may already be archived; leave such tickets
  pending for manager reconciliation instead of re-ringing them.

## Operation

On D1, the first read after startup and subsequent reads at least an hour
apart check for completed receipts, expired coupons and waste records older
than 360 hours. The active update and archive trigger run atomically.
Archived records are excluded from active reports. Stock, catalog,
settings, pending entries and valid coupons remain in the active snapshot.
Pending, unpaid, or invalid-date orders are never auto-archived.

The D1 driver compresses the active record and uses a revision check for
every read and write. It fails closed if the database is missing or the
compressed update approaches the 2 MB D1 row limit. Monitor storage,
traffic and archive growth. This setup requires internet access.

## Costs (checked 2026-12-20; re-check before committing)

- **Cloudflare D1, Workers Free: $0.** 5 GB total storage (500 MB max per
  database), 5 million rows read/day, 100,000 rows written/day, 10
  databases; daily limits reset 00:00 UTC and queries error once exceeded.
  Vedrix stores one compressed active row plus one row per archive batch, so
  row counts are tiny for a single store; the binding limits are the 2 MB
  row size (guarded in code) and total storage as history grows.
- **Workers Paid: $5/month minimum** if Free limits are ever exceeded
  (25 billion rows read/month and 50 million rows written/month included,
  5 GB storage included then $0.75/GB-month). Not expected to be needed.
- **Render:** `render.yaml` uses the Starter plan ($7/month, always-on).
  Bandwidth beyond the workspace allowance is metered; every register sync
  transfers the compressed snapshot between Render and Cloudflare, so watch
  bandwidth if many registers poll frequently.
- **Supabase:** keeping it as the recovery source may retain its current
  plan/egress costs. There is no saving from D1 until a deliberate decision
  is made to decommission Supabase — do not decommission it as part of
  cutover. Check current Supabase billing before assuming $0.
- Backups are files on a trusted machine; encrypted off-site copies are the
  operator's choice and cost.

https://developers.cloudflare.com/d1/platform/limits/
https://developers.cloudflare.com/d1/platform/pricing/
https://developers.cloudflare.com/fundamentals/api/reference/limits/
https://render.com/docs/free
