# Vedrix POS

A local first point-of-sale prototype for a quick-service restaurant.

Open `register.html` for the cashier register. Open `back-office.html` for management, reports, item setup, barcode/SKU entry, and settings. Orders and menu changes are saved in the browser on that device when used locally.

## Install on a POS machine

For a shared POS machine, run `npm start` and open `http://localhost:4188/register.html` in Chrome or Edge. Use the browser's **Install app** option to install it as a full-screen POS app. The register screen is designed for touch or barcode scanners that type like a keyboard: press `F4` to focus the scanner, `/` to search, `F2` to complete a ticket, and `Escape` to clear the current ticket.

Open `http://localhost:4188/back-office.html` on a manager device to view the sales report. It shows completed-ticket totals, tax, discounts, payment collection, best sellers, and low-stock items. Set product stock counts in Inventory so the low-stock report is useful. Use distinct register and back-office PINs before using it with staff.

To use it from a register tablet or another device on the same Wi-Fi:

1. Double-click `start-pos-server.bat`.
2. Leave that window open.
3. Open the `Same Wi-Fi device` address shown in the window on the register or tablet.
4. Use the browser menu to add it to the home screen if you want it to feel like an app.

To use it anywhere:

1. Upload this `pos project` folder to a hosting service that runs Node apps, such as Render.
2. Set the app start command to `npm start`.
3. In your Supabase SQL Editor, run [`supabase/schema.sql`](supabase/schema.sql) once.
4. Set `SUPABASE_URL` to your project URL and add `SUPABASE_SERVICE_ROLE_KEY` as a secret. The service-role key stays on the Node server and is never sent to a browser. In Supabase, copy it from **Project Settings → API → service_role**; in Render, add it under **Environment → Add Environment Variable**.
5. Set `REGISTER_PIN` to the PIN cashiers use.
6. Set `BACK_OFFICE_PIN` to the manager/back-office PIN. There is **no default**: if this variable is not set, back-office sign-in is disabled (the server returns 503) until it is set. Choose a non-default PIN, distinct from every register/store PIN.
7. Open the live website address from any register, tablet, or phone.

## Bandwidth

Hosted bandwidth is metered, so responses are kept small: JSON and static
assets are brotli/gzip-compressed when the browser accepts it, static files
carry a content `ETag` and revalidate with an empty `304`, and state polling
sends the known revision as an `ETag` so an unchanged register also gets an
empty `304`. Polling adapts from 30 seconds (busy) to 2 minutes (quiet),
backs off to 4 minutes on failures, and pauses while the tab is hidden. A
checkout whose register revision matches the server's returns a small delta
(order, stock, coupons, next order number) instead of the full state; a
stale or unknown revision still receives the full state to resync.

The included `render.yaml` includes the Supabase project URL. Add the service-role key in Render's Environment settings to make Supabase the persistent shared store. The hosted app refuses to run without working persistent storage, so a configuration issue is visible before it can cause data loss.

Live paths:

- `/register.html` for the register
- `/back-office.html` for the back office

The back office can create multiple stores and any number of registers. Each store gets its own register link, such as `/register.html?store=atlanta`, and its own register PIN. Each item belongs to the selected store, and the register only shows/scans products for that store.

Back-office actions:

- Create a store with its own PIN
- Open/copy the store register link
- Change a store PIN by entering the current PIN first
- Delete a store by entering that store's PIN

Included:

- Sales dashboard with daily sales, order count, average ticket, and payment mix
- Menu grid with categories and search
- Barcode/SKU lookup at the register
- Cart with quantity controls
- Cash, card, and online payment labels
- Order source tracking for in-store, phone, DoorDash manual, and online orders
- Ticket notes
- Sales tax setting
- BOGO tender discount
- Receipt preview and printing
- Order history
- CSV export
- Menu item management
- Back-office item setup with barcode/SKU entry
- Back-office inventory counts and item cost entry
- Back-office promotions such as buy 2, get $2 off
- Back-office store and register setup
- PIN screen when hosted online
- Shared menu/orders when hosted online with server storage

Not included yet:

- Real card processing
- DoorDash/Olo/Toast/Square integrations
- Employee logins
- Kitchen printer routing

## Storage backends, backup, and tests

By default the hosted app uses Supabase (`SUPABASE_URL` +
`SUPABASE_SERVICE_ROLE_KEY`). An opt-in Cloudflare D1 backend is available:
`render.yaml` declares `VEDRIX_BACKEND`, `CF_ACCOUNT_ID`,
`CF_D1_DATABASE_ID` and `CF_D1_TOKEN` as `sync: false` (values are entered
in Render, never stored in this repo). Leave `VEDRIX_BACKEND` unset to stay
on Supabase; set it to `d1` only as part of the cutover in
[`D1-MIGRATION.md`](D1-MIGRATION.md), which also covers backup, archive
import, reconciliation counts, rollback, and costs. Keep Supabase
configured as the recovery source after switching.

Backup/restore/archive tools (Node built-ins only, credentials only via a
private env file outside the repo; plain backup files contain business data
and may contain legacy plaintext PINs — keep them encrypted and off-repo.
The encrypted daily backup strips plaintext PINs before sealing, preserving
`pinHash` values, so its decrypted form verifies and restores directly):

```sh
node --env-file=/private/vedrix.env scripts/backup-export.cjs --source supabase --out /private/backup.json
node --env-file=/private/vedrix.env scripts/backup-export.cjs --source d1 --out /private/backup.json
node --env-file=/private/vedrix.env scripts/backup-decrypt.cjs --in /private/backup.enc.json --out /private/backup.json
node --env-file=/private/vedrix.env scripts/backup-restore-d1.cjs --in /private/backup.json --confirm-isolated-target
node --env-file=/private/vedrix.env scripts/import-supabase-archive.cjs --in /private/backup.json          # dry run
node --env-file=/private/vedrix.env scripts/import-supabase-archive.cjs --in /private/backup.json --apply  # write
```

The scheduled encrypted backup (`.github/workflows/vedrix-backup.yml`) and
the decrypt-and-restore runbook are in
[`D1-MIGRATION.md`](D1-MIGRATION.md#encrypted-daily-backup-decrypt-and-restore).

Restore refuses to overwrite a differing database and archive import is
idempotent, so re-running either is safe; restore only into an isolated D1,
never over the live register database.

Tests (Node 22.13+, isolated: in-memory SQLite D1 simulator, fake Supabase,
throwaway local `DATA_DIR`; no production access):

```sh
npm test
```
