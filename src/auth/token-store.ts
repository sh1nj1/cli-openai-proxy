/**
 * Credential store for engines whose CLI hands the credential back to us rather
 * than persisting it (see StoredCredential).
 *
 * Memory-only by default: a secret this process never writes to disk cannot
 * leak from disk. The cost is that a restart drops every provisioned credential
 * and the next run of each engine fails until someone logs in again — engines
 * that persist their own (codex) are unaffected. An operator who would rather
 * keep logins across restarts opts into an owner-only saved copy (see
 * persistsCredentials).
 */

import { getCredentialsFile, persistsCredentials, trustsCompletionCallers } from "../config.js";
import { readCredentialFile, writeCredentialFile } from "./credential-file.js";
import { notifyCredentialChange } from "./credential-events.js";
import type { CredentialGateway, StoredCredential } from "./types.js";

let credentials = new Map<string, StoredCredential>();
let restored = false;
// The saved copy may differ from memory because a write failed; a later
// deletion then rewrites it even when the engine is already gone from memory.
let diskStale = false;

/**
 * The live map, restored from the saved copy on first use. Lazy rather than a
 * startup call so no entry point (gateway, worker, embedded plugin) can forget
 * it and serve a logged-out engine that has a credential on disk.
 */
function store(): Map<string, StoredCredential> {
  if (!restored) {
    restored = true;
    if (persistsCredentials()) credentials = readCredentialFile(getCredentialsFile());
  }
  return credentials;
}

/** Mirror memory to the saved copy; throws when that fails. */
function persist(): void {
  if (!persistsCredentials()) return;
  diskStale = true;
  writeCredentialFile(getCredentialsFile(), credentials);
  diskStale = false;
}

function save(): void {
  try {
    persist();
  } catch (err) {
    // The login itself succeeded and still works for the life of this process.
    console.warn(`[Auth] Could not save credentials: ${(err as Error).message}`);
  }
}

export function setCredential(engine: string, credential: StoredCredential): void {
  store().set(engine, credential);
  save();
  notifyCredentialChange();
}

export function hasCredential(engine: string): boolean {
  return store().has(engine);
}

/**
 * Whether a stored credential can currently reach its engine.
 *
 * A stored Claude token is not usable merely because it exists: removing the
 * completion-caller trust declaration withholds it from child processes. Keep
 * status checks and environment injection on this same predicate so the API
 * never reports a credential that runs cannot consume.
 */
export function hasInjectableCredential(engine: string): boolean {
  return trustsCompletionCallers() && store().has(engine);
}

/**
 * Forget `engine`'s credential. Unlike a login, a failed write is thrown: a
 * saved copy left behind would be restored after the next restart, so the
 * caller must not be told it is gone. Memory is cleared regardless, and calling
 * again retries the write.
 */
export function clearCredential(engine: string): boolean {
  const cleared = store().delete(engine);
  if (cleared) notifyCredentialChange();
  if (cleared || diskStale) persist();
  return cleared;
}

/** Test-only reset; production code clears per engine. */
export function clearAllCredentials(): void {
  store().clear();
  save();
  notifyCredentialChange();
}

/** Test seam: forget what is in memory the way a process restart does. */
export function simulateRestart(): void {
  credentials = new Map();
  restored = false;
  diskStale = false;
}

/**
 * Env vars to merge into a run of `engine`. Provisioned credentials must reach
 * the CLI subprocess somehow, and env is the only channel that works for a CLI
 * which does not persist its own token.
 *
 * Scoped to one engine, never merged across them: a credential is a secret owned
 * by one vendor's CLI, and returning all of them would launch e.g. the codex
 * child with CLAUDE_CODE_OAUTH_TOKEN in its environment. A caller that cannot
 * name its engine gets nothing rather than a guess.
 *
 * Empty when nothing was provisioned, so a host already logged in through the
 * CLI keeps its existing behavior.
 *
 * Also empty unless the operator declared completion callers trusted: the child
 * this feeds runs with permissions skipped and its exec-time environment is
 * readable via `ps`, so injecting here publishes the credential to whoever wrote
 * the prompt (see trustsCompletionCallers). Enforced at the point of injection,
 * not only at the point of provisioning, so the guarantee does not depend on
 * every future path into the store remembering to ask.
 */
export function getProvisionedAuthEnv(engine: string | undefined): Record<string, string> {
  const cred = getProvisionedCredential(engine);
  return cred ? { [cred.envVar]: cred.value } : {};
}

/**
 * Take one immutable-enough view of a provisioned credential for a single run.
 *
 * A custom gateway's URL and its key are one security boundary: callers that
 * need both must use this rather than reading them independently across async
 * work. Return copies so no consumer can mutate the stored routing for another
 * run.
 */
export function getProvisionedCredential(engine: string | undefined): StoredCredential | null {
  if (!engine || !hasInjectableCredential(engine)) return null;
  const credential = store().get(engine);
  if (!credential) return null;
  return {
    ...credential,
    ...(credential.gateway ? { gateway: { ...credential.gateway } } : {}),
  };
}

/**
 * Where `engine`'s provisioned key is meant to be spent, for an engine whose
 * endpoint the caller chooses (see CredentialGateway). Null when nothing is
 * provisioned, when the credential carries no gateway, or when the operator has
 * not declared completion callers trusted — the same predicate that withholds
 * the key itself, so a run can never be pointed at a gateway it has no key for.
 */
export function getProvisionedGateway(engine: string | undefined): CredentialGateway | null {
  return getProvisionedCredential(engine)?.gateway ?? null;
}
