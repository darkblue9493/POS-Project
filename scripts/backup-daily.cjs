"use strict";
/* Encrypted daily backup (run by .github/workflows/vedrix-backup.yml, or by
 * hand from a trusted machine). Exports from D1 or Supabase, strips plaintext
 * `pin` fields (including inside D1 gzipped payloads; pinHash is preserved),
 * recomputes the manifest SHA-256 over the stripped data, then seals the
 * result with AES-256-GCM under a scrypt key derived from BACKUP_PASSPHRASE.
 * Because stripping happens before hashing, the decrypted file passes
 * verifyBackup and can be restored directly — see scripts/backup-decrypt.cjs
 * and the decryption/restore runbook in D1-MIGRATION.md.
 *
 * Env (secrets only, never in the repo): BACKUP_PASSPHRASE (>= 16 chars;
 * losing it makes every encrypted backup unrecoverable), BACKUP_SOURCE
 * (d1|supabase; defaults to d1 when CF_D1_TOKEN is set, else supabase),
 * CF_* for D1 or SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (+ optional
 * SUPABASE_ARCHIVE_TABLE) for Supabase, optional BACKUP_OUT,
 * BACKUP_UPLOAD_URL, BACKUP_ALERT_WEBHOOK. The output file is created mode
 * 0600 and never overwrites an existing file. */
const crypto = require("node:crypto"), fs = require("node:fs"), path = require("node:path");
const lib = require("./vedrix-backup-lib.cjs");

function encryptBackup(backup, passphrase) {
  if (!passphrase || passphrase.length < 16) throw new Error("BACKUP_PASSPHRASE must be at least 16 characters.");
  // Strip plaintext PINs and re-hash BEFORE sealing (see sanitizeBackup).
  const sanitized = lib.sanitizeBackup(backup);
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plain = Buffer.from(JSON.stringify(sanitized));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { format: "vedrix-encrypted-backup", version: 1, createdAt: new Date().toISOString(),
    kdf: "scrypt", salt: salt.toString("base64"), iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}
function decryptBackup(enc, passphrase) {
  if (!passphrase) throw new Error("BACKUP_PASSPHRASE is not set.");
  if (enc?.format !== "vedrix-encrypted-backup" || enc.version !== 1 || enc.kdf !== "scrypt" ||
      !["salt", "iv", "tag", "data"].every(k => typeof enc[k] === "string" && enc[k] !== "")) {
    throw new Error("Not a recognised Vedrix encrypted backup file.");
  }
  let plain;
  try {
    const key = crypto.scryptSync(passphrase, Buffer.from(enc.salt, "base64"), 32, { N: 16384, r: 8, p: 1 });
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(enc.iv, "base64"));
    decipher.setAuthTag(Buffer.from(enc.tag, "base64"));
    plain = JSON.parse(Buffer.concat(
      [decipher.update(Buffer.from(enc.data, "base64")), decipher.final()]).toString());
  } catch {
    throw new Error("Decryption failed: wrong passphrase or corrupt encrypted backup file.");
  }
  // A decrypted Vedrix backup must verify as-is before anyone restores it.
  if (plain?.manifest?.format === "vedrix-backup") lib.verifyBackup(plain);
  return plain;
}
async function alert(ok, message) {
  const url = process.env.BACKUP_ALERT_WEBHOOK; if (!url) return;
  await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ok, service: "vedrix-backup", message, at: new Date().toISOString() }) }).catch(() => {});
}
async function main() {
  try {
    const source = process.env.BACKUP_SOURCE || (process.env.CF_D1_TOKEN ? "d1" : "supabase");
    if (!["d1", "supabase"].includes(source)) throw new Error("BACKUP_SOURCE must be d1 or supabase.");
    const backup = source === "d1" ? await lib.exportFromD1(process.env) : await lib.exportFromSupabase(process.env);
    const enc = encryptBackup(backup, process.env.BACKUP_PASSPHRASE || "");
    // Verify the sealed file decrypts, its manifest checksum matches the
    // stripped data inside it, and counts survived stripping unchanged,
    // before declaring success. (The checksum legitimately differs from the
    // export-time one whenever a plaintext pin was stripped.)
    const check = decryptBackup(enc, process.env.BACKUP_PASSPHRASE);
    lib.verifyBackup(check);
    if (check.manifest.plaintextPinsStripped !== true ||
        lib.canonical(check.manifest.counts) !== lib.canonical(backup.manifest.counts)) {
      throw new Error("Backup verification failed.");
    }
    const out = process.env.BACKUP_OUT || path.join(process.cwd(), `vedrix-backup-${new Date().toISOString().slice(0, 10)}.enc.json`);
    fs.writeFileSync(out, JSON.stringify(enc), { mode: 0o600, flag: "wx" });
    if (process.env.BACKUP_UPLOAD_URL) {
      const r = await fetch(process.env.BACKUP_UPLOAD_URL, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(enc) });
      if (!r.ok) throw new Error("Backup upload failed (" + r.status + ").");
    }
    console.log(JSON.stringify({ ok: true, source, file: path.basename(out),
      sha256: check.manifest.sha256, counts: check.manifest.counts,
      warnings: check.manifest.warnings }));
    await alert(true, "Vedrix encrypted backup verified.");
  } catch (e) {
    await alert(false, "Vedrix backup failed: " + e.message);
    console.error("Backup failed: " + e.message); process.exitCode = 1;
  }
}
if (require.main === module) main();
module.exports = { encryptBackup, decryptBackup, stripPins: lib.stripPins };
