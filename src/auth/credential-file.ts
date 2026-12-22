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
    // O_NOFOLLOW refuses a symlink, and checking the opened descriptor rather
    // than the path leaves no window to swap the file between check and read.
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    let text: string;
    try {
      const reason = refusal(fs.fstatSync(fd));
      if (reason) {
        console.warn(`[Auth] Ignoring saved credentials: ${reason}`);
        return restored;
      }
      text = fs.readFileSync(fd, "utf-8");
    } finally {
      fs.closeSync(fd);
    }
    const parsed = JSON.parse(text) as { version?: unknown; credentials?: unknown };
    if (parsed?.version !== FILE_VERSION || !parsed.credentials || typeof parsed.credentials !== "object") {
      console.warn("[Auth] Ignoring saved credentials: unrecognized file format");
      return restored;
    }
    for (const [engine, raw] of Object.entries(parsed.credentials)) {
      const credential = parseCredential(raw);
      if (credential) restored.set(engine, credential);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ELOOP") {
      console.warn("[Auth] Ignoring saved credentials: it is a symbolic link");
    } else if (code !== "ENOENT") {
      // Fixed text only: JSON.parse quotes the input around a syntax error, and
      // here that input is the secret.
      const reason = err instanceof SyntaxError ? "it is not valid JSON" : `it could not be read (${code ?? "unknown error"})`;
      console.warn(`[Auth] Ignoring saved credentials: ${reason}`);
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
  // A leftover from a crashed process is cleared so the exclusive create below
  // can succeed; "wx" then refuses anything planted there since, symlink included.
  fs.rmSync(tmp, { force: true });
  try {
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: FILE_VERSION, credentials: Object.fromEntries(credentials) }),
      { mode: 0o600, flag: "wx" },
    );
    // writeFileSync applies `mode` only on create, and through the umask.
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
