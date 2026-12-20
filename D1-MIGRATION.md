# Vedrix on Cloudflare D1

This is an opt-in storage driver for POS-Project. With VEDRIX_BACKEND unset the server keeps its existing storage provider. Never use two writable providers simultaneously.

## Before switching

1. Use Node 22.13 or newer for the local tests. Run `node --test tests/d1.test.cjs` from the repository root. The tests simulate the D1 HTTP API and use SQLite in memory.
2. In Cloudflare create an empty D1 database dedicated to Vedrix on the Free plan. Create a token with D1 Edit permission scoped to the intended account. Keep it private. No global API key is needed.
3. Test with an isolated database and sample sales before loading live records. Verify two simultaneous checkouts, reopening the application, inventory, and order history. Check Cloudflare query responses for errors. The real D1 API and the live checkout must be verified separately.
4. Freeze sales and edits on the source. Leave any pending checkout intact on its original device. Keep the private Supabase recovery table and archived batches. Only the active register moves to D1. Do not switch while the old service is accepting new orders.

## Transfer

While the source remains frozen, run the following read-only query in the Supabase SQL editor. Export the single row as a CSV to a trusted computer. Keep the file outside the repository and the web root. It contains business data and PINs in reversible encoding. Do not send it in chat, email, or a ticket.

```sql
select replace(encode(convert_to(state::text, 'UTF8'), 'base64'), chr(10), '') as vedrix_export
from public.pos_state where id = 'primary';
```

In a private environment file outside the repository, set CF_ACCOUNT_ID, CF_D1_DATABASE_ID and CF_D1_TOKEN. Limit access to the owner. Run the importer locally from this branch, replacing the two absolute paths with the private files.

```sh
node --env-file=/private/path/vedrix.env import-vedrix.cjs /private/path/vedrix.csv
```

The importer will not overwrite an existing store. It reads the D1 record back and compares every field. If anything differs, stop. Compare items, orders, store count and next ticket number with the source export. Check that the source revision has not changed during the transfer. Keep an encrypted independent backup. Never leave exports or environment files in the web service directory.

## Switch and verify

Deploy the reviewed branch to POS-Project with its existing settings first. Then set the three private variables on the Render web service and VEDRIX_BACKEND=d1 together. Keep the existing PIN configuration. Verify /api/storage-status reports Cloudflare D1. That endpoint verifies reads only. Confirm that sign-in, menu, prices, counts and stock match. Use a separate test database for test transactions. Verify the first real sale once in order history and check inventory from the second register. Keep Supabase intact as a recovery source.

Before the first D1 sale, revert the backend setting only if the original service is healthy. After a new sale, freeze the store and reconcile D1 changes before any rollback. Switching to an older state can lose orders or double charges.

## Operation

Supabase has its own hourly archive. On D1, the first read after startup and subsequent reads at least an hour apart check for completed receipts, expired coupons and waste records older than 360 hours. The active update and archive trigger run atomically. Archived records are excluded from active reports. Stock, catalog, settings, pending entries and valid coupons remain in the active snapshot.

The D1 driver compresses the active record and uses a revision check for every read and write. It fails closed if the database is missing or the compressed update approaches the 2 MB D1 row limit. Monitor storage, traffic and archive growth. The Free plans have quotas and Render can sleep while idle. This setup requires internet access.

https://developers.cloudflare.com/d1/platform/limits/
https://developers.cloudflare.com/d1/platform/pricing/
https://developers.cloudflare.com/fundamentals/api/reference/limits/
https://render.com/docs/free
