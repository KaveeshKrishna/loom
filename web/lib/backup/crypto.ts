/**
 * web/lib/backup/crypto.ts — DEK generation, Recovery Key formatting & AES-256-GCM wrapping.
 * Mirrors scanner/src/backup/codec.ts so encrypted backup repositories unlock identically.
 */

import crypto from "crypto";

export function generateDek(): Buffer {
  return crypto.randomBytes(32);
}

export function generateRecoveryKey(): string {
  const hex = crypto.randomBytes(32).toString("hex").toUpperCase();
  return hex.match(/.{1,4}/g)!.join("-");
}

export function normalizeRecoveryKey(raw: string): string {
  return raw.replace(/[\s-]/g, "").toUpperCase();
}

export function deriveKeyFromPassphrase(passphrase: string, saltHex: string): Buffer {
  return crypto.scryptSync(passphrase, Buffer.from(saltHex, "hex"), 32, { N: 16384, r: 8, p: 1 });
}

export function wrapDek(dek: Buffer, kek: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", kek, iv);
  const enc = Buffer.concat([cipher.update(dek), cipher.final()]);
  return [iv, cipher.getAuthTag(), enc].map((b) => b.toString("base64url")).join(".");
}

export function serverBackupKek(): Buffer {
  const dedicated = process.env.LOOM_BACKUP_MASTER_KEY?.trim() || process.env.LOOM_GDRIVE_ENCRYPTION_KEY?.trim();
  if (dedicated && dedicated.length >= 16) {
    return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(dedicated, "utf8"), Buffer.from("loom-vault"), Buffer.from("dek-wrap"), 32));
  }
  const authSecret = process.env.BETTER_AUTH_SECRET;
  if (authSecret && authSecret !== "generate_a_long_random_secret_here") {
    return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(authSecret, "utf8"), Buffer.from("loom-vault"), Buffer.from("dek-wrap"), 32));
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("LOOM_BACKUP_MASTER_KEY, LOOM_GDRIVE_ENCRYPTION_KEY, or BETTER_AUTH_SECRET must be set in production");
  }
  return Buffer.from(
    crypto.hkdfSync("sha256", Buffer.from("development-only-secret-do-not-use-in-production-000", "utf8"), Buffer.from("loom-vault"), Buffer.from("dek-wrap"), 32)
  );
}

export function hashRecoveryKey(normalized: string): string {
  return crypto.createHash("sha256").update(normalized).digest("hex");
}
