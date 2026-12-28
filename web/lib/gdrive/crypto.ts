/**
 * gdrive/crypto.ts — authenticated encryption (HKDF-SHA256 + AES-256-GCM) for
 * Google OAuth tokens, client secrets, PKCE verifiers, and resumable upload URIs.
 *
 * Uses dedicated `LOOM_GDRIVE_ENCRYPTION_KEY` when provided; otherwise derives a
 * domain-separated subkey from `BETTER_AUTH_SECRET` using HKDF salt `"loom-gdrive"`
 * so zero extra env configuration is required for a fresh install.
 */

import crypto from "crypto";

function masterKeyMaterial(): Buffer {
  const dedicated = process.env.LOOM_GDRIVE_ENCRYPTION_KEY?.trim();
  if (dedicated && dedicated.length >= 16) return Buffer.from(dedicated, "utf8");
  const authSecret = process.env.BETTER_AUTH_SECRET;
  if (authSecret && authSecret !== "generate_a_long_random_secret_here") {
    return Buffer.from(authSecret, "utf8");
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("LOOM_GDRIVE_ENCRYPTION_KEY or BETTER_AUTH_SECRET must be set in production");
  }
  return Buffer.from("development-only-secret-do-not-use-in-production-000", "utf8");
}

function deriveKey(purpose: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync("sha256", masterKeyMaterial(), Buffer.from("loom-gdrive"), Buffer.from(purpose), 32)
  );
}

export function encryptSecret(plaintext: string, purpose: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveKey(purpose), iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), enc].map((b) => b.toString("base64url")).join(".");
}

export function decryptSecret(blob: string | null | undefined, purpose: string): string | null {
  if (!blob) return null;
  try {
    const parts = blob.split(".");
    if (parts.length !== 3) return null;
    const [iv, tag, enc] = parts.map((p) => Buffer.from(p, "base64url"));
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", deriveKey(purpose), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}
