import { promises as fs } from "fs";
import path from "path";

/** A credential exchanged from a registration token, bound to one Collavre. */
export interface StoredCredential {
  collavreUrl: string;
  credential: string;
  gatewayId?: string | number;
}

/**
 * Loads the persisted credential for this Collavre. A file written for another
 * URL is ignored rather than reused: a credential must never be presented to
 * a server it was not issued by.
 */
export async function loadCredential(file: string, collavreUrl: string): Promise<StoredCredential | null> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Partial<StoredCredential>;
  if (record.collavreUrl !== collavreUrl || typeof record.credential !== "string" || !record.credential) {
    return null;
  }
  return { collavreUrl: record.collavreUrl, credential: record.credential, gatewayId: record.gatewayId };
}

/** Persists a credential with owner-only permissions, atomically. */
export async function saveCredential(file: string, record: StoredCredential): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
  await fs.chmod(tmp, 0o600);
  await fs.rename(tmp, file);
}

/** Removes a credential Collavre has revoked, so a restart re-registers. */
export async function clearCredential(file: string): Promise<void> {
  await fs.rm(file, { force: true });
}
