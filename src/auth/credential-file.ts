/**
 * Optional on-disk copy of the provisioned credentials (see token-store).
 *
 * Synchronous on purpose: the store's API is synchronous, a write happens once
 * per login, and a reader must never observe a store that is half restored.
 */

import fs from "fs";
import path from "path";
import type { StoredCredential } from "./types.js";

const FILE_VERSION = 1;

function parseCredential(raw: unknown): StoredCredential | null {
  if (!raw || typeof raw !== "object") return null;
  const { envVar, value, gateway } = raw as Record<string, unknown>;
  if (typeof envVar !== "string" || !envVar || typeof value !== "string" || !value) return null;
  if (gateway === undefined) return { envVar, value };
  const baseUrl = (gateway as { baseUrl?: unknown } | null)?.baseUrl;
  // A key restored without its gateway would be spent at the vendor default.
  if (typeof baseUrl !== "string" || !baseUrl) return null;
  return { envVar, value, gateway: { baseUrl } };
}

/**
 * Why a file must not be trusted, or null when it may be read. The values are
 * injected into every run, so a file another account can write (or read) is
 * refused the way ssh refuses a loose private key.
 */
function refusal(stat: fs.Stats): string | null {
  if (!stat.isFile()) return "it is not a regular file";
  if ((stat.mode & 0o077) !== 0) return "it is accessible to other users (expected mode 0600)";
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) return "it is owned by another user";
  return null;
}

/**
 * Credentials saved by an earlier process. Anything unreadable yields an empty
 * result with a warning rather than a throw: the worst outcome of ignoring the
 * file is the login prompt the caller would have seen without persistence.
 */
export function readCredentialFile(file: string): Map<string, StoredCredential> {
  const restored = new Map<string, StoredCredential>();
  try {
    // lstat, not stat: a symlink is refused instead of followed.
    const reason = refusal(fs.lstatSync(file));
    if (reason) {
      console.warn(`[Auth] Ignoring saved credentials: ${reason}`);
      return restored;
    }
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as { version?: unknown; credentials?: unknown };
    if (parsed?.version !== FILE_VERSION || !parsed.credentials || typeof parsed.credentials !== "object") {
      console.warn("[Auth] Ignoring saved credentials: unrecognized file format");
      return restored;
    }
    for (const [engine, raw] of Object.entries(parsed.credentials)) {
      const credential = parseCredential(raw);
      if (credential) restored.set(engine, credential);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      // The message of a JSON or fs error never contains the file's contents.
      console.warn(`[Auth] Ignoring saved credentials: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return restored;
}

/**
 * Replace the saved copy with `credentials`, owner-only and atomically. An
 * empty set removes the file, so a cleared credential leaves nothing at rest.
 */
export function writeCredentialFile(file: string, credentials: ReadonlyMap<string, StoredCredential>): void {
  if (credentials.size === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: FILE_VERSION, credentials: Object.fromEntries(credentials) }),
      { mode: 0o600 },
    );
    // writeFileSync applies `mode` only on create, and through the umask.
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
