/**
 * Express HTTP Server
 *
 * Provides OpenAI-compatible API endpoints that wrap Claude Code CLI
 */

import express, { Express, Request, Response, NextFunction, type RequestHandler } from "express";
import { createServer, Server } from "http";
import {
  handleChatCompletions,
  handleModels,
  handleHealth,
  handleHealthReady,
  handleUsage,
  handleUsageRecent,
} from "./routes.js";
import { HEALTH_PATH, HEALTH_READY_PATH } from "./health.js";
import { startRuntimeManifest, stopRuntimeManifest, trackInFlightCompletion } from "./runtime-manifest.js";
import { acceptRuns, terminateActiveRuns } from "../adapter/run-registry.js";
import { initAuth, authMiddleware } from "./auth.js";
import {
  AUTH_PROVISIONING_PREFIX,
  authAdminMiddleware,
  handleAuthEngines,
  handleAuthStatus,
  handleCancelAuthSession,
  handleCreateAuthSession,
  handleForgetCredential,
  handleGetAuthSession,
  handleSubmitAuthSession,
  initAuthAdmin,
} from "./auth-routes.js";
import {
  PROVISION_PREFIX,
  handleProvisionApprove,
  handleProvisionDelete,
  handleProvisionRegisterManifest,
  handleProvisionStatus,
  handleProvisionSync,
  provisionAdminMiddleware,
  provisionEnabledGate,
} from "./provision-routes.js";
import { getTimeoutMs } from "../config.js";
import { resetSessions } from "../auth/session-manager.js";
import { handleAuthorizedSession, initProvisioning, shutdownProvisioning } from "../provision/sync.js";
import {
  hasSignedIdentityHeaders,
  initRequestIdentity,
  resolveSignedIdentity,
  requestUsesMappedIdentity,
  requireRequestIdentity,
} from "../isolation/request-identity.js";
import type { UserWorkerProxy } from "../isolation/worker-proxy.js";
import { AUTH_UI_PATH, handleAuthUi } from "./auth-ui.js";
import {
  INTERNAL_WORKSPACE_ID_HEADER,
  INTERNAL_WORKSPACE_SCOPED_HEADER,
  INTERNAL_USER_ID_HEADER,
} from "../isolation/worker-protocol.js";
import { environmentMode, runInWorkspace, validWorkspaceId } from "../provision/workspace-context.js";

export interface ServerConfig {
  port?: number;
  host?: string;
  fd?: number;
  role?: "gateway" | "worker";
  userWorkerProxy?: UserWorkerProxy;
}

export interface AppConfig {
  role?: "gateway" | "worker";
  userWorkerProxy?: UserWorkerProxy;
  /** Test seam; production defaults to the gateway-owned provisioning engine. */
  onAuthorizedProvisioningUrl?: (url: string, workspaceId?: string) => void | Promise<void>;
}

let serverInstance: Server | null = null;

export function initializeGatewaySecurity(userWorkerRoutingActive = false) {
  const identity = initRequestIdentity();
  // Mapped keys select an OS user, which only worker routing has. A signed
  // identity also selects an agent workspace, which a solo gateway can honour.
  if (!userWorkerRoutingActive && identity.mappedKeyCount > 0) {
    throw new Error("USER_API_KEYS requires active per-user worker routing");
  }
  const auth = initAuth();
  const admin = initAuthAdmin();
  return { identity, auth, admin };
}

/**
 * Create and configure the Express app
 */
export function createApp(config: AppConfig = {}): Express {
  const app = express();
  app.set("query parser", "extended");
  const role = config.role ?? "gateway";
  const userWorkerProxy = config.userWorkerProxy;
  let onAuthorizedProvisioningUrl: AppConfig["onAuthorizedProvisioningUrl"];
  let soloWorkspaceIdentity = false;
  const local = environmentMode() === "local";
  app.locals.cliProxyRole = role;
  app.locals.authUiEnabled = false;
  // Read by /health/ready, which must not report this process's engines as the
  // answer when each user's requests run against their own worker's HOME.
  app.locals.userWorkerRouting = userWorkerProxy !== undefined;

  if (role === "gateway") {
    // Identity mappings must initialize first: mapped user keys are also valid
    // completion keys, and initAuth captures that combined set.
    const { identity: identityStatus, auth: authStatus, admin: adminStatus } =
      initializeGatewaySecurity(userWorkerProxy !== undefined);
    app.locals.authUiEnabled = adminStatus.enabled;
    if (authStatus.enabled) {
      console.log(`[Server] API key auth enabled (${authStatus.keyCount} key(s))`);
    }
    console.log(
      adminStatus.enabled
        ? `[Server] CLI auth provisioning enabled (${adminStatus.keyCount} admin key(s))`
        : "[Server] CLI auth provisioning disabled (set AUTH_ADMIN_KEYS to enable)",
    );
    const provisionStatus = initProvisioning({ perUserWorkers: userWorkerProxy !== undefined });
    if (provisionStatus.enabled) {
      // Worker routing keeps generation/order validation at the gateway, but
      // the callback is intentionally a no-op: only the selected user worker
      // may install a workspace manifest.
      onAuthorizedProvisioningUrl = config.onAuthorizedProvisioningUrl
	?? (userWorkerProxy ? (() => undefined) : handleAuthorizedSession);
    }
    console.log(
      provisionStatus.enabled
        ? `[Server] Agent provisioning enabled (mode: ${provisionStatus.autoApply}`
	  + `${provisionStatus.manifestUrl ? ", fixed manifest configured" : ""})`
        : "[Server] Agent provisioning disabled (set PROVISION_SYNC=1 to enable)",
    );
    soloWorkspaceIdentity = !userWorkerProxy && identityStatus.signedHeadersEnabled;
    app.locals.soloWorkspaceIdentity = soloWorkspaceIdentity;
    if (local && !soloWorkspaceIdentity) {
      throw new Error("Local mode requires a solo gateway with USER_IDENTITY_HMAC_SECRET");
    }
    if (soloWorkspaceIdentity) {
      console.log("[Server] Signed agent workspaces enabled");
    }
    if (userWorkerProxy) {
      console.log(
        `[Server] Per-user workers enabled (${identityStatus.mappedKeyCount} mapped key(s), `
        + `signed identity headers ${identityStatus.signedHeadersEnabled ? "enabled" : "disabled"})`,
      );
    }
  }

  if (role === "worker") {
    // Workers never receive AUTH_ADMIN_KEYS; a per-state-dir key file
    // substitutes for them when persisting the manifest URL.
    const provisionStatus = initProvisioning();
    if (provisionStatus.enabled) {
      console.log(`[Server] Per-user agent provisioning enabled (mode: ${provisionStatus.autoApply})`);
    }
  }

  // Request logging (debug mode)
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (process.env.DEBUG) {
      console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
    }
    next();
  });

  // CORS headers for local development
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      [
        "Content-Type",
        "Authorization",
        "X-CLI-Proxy-User-Key",
        "X-CLI-Proxy-Tenant-ID",
        "X-CLI-Proxy-User-ID",
	"X-CLI-Proxy-Workspace-ID",
        "X-CLI-Proxy-Identity-Timestamp",
        "X-CLI-Proxy-Identity-Signature",
      ].join(", "),
    );
    next();
  });

  // Handle OPTIONS preflight
  app.options(/.*/, (_req: Request, res: Response) => {
    res.sendStatus(200);
  });

  // Only the gateway can mint this private header. The worker socket is already
  // scoped to one OS user; this context selects that user's agent workspace.
  if (role === "worker") {
    app.use((req: Request, res: Response, next: NextFunction) => {
      const workspaceId = req.header(INTERNAL_WORKSPACE_ID_HEADER);
      const workspaceScoped = req.header(INTERNAL_WORKSPACE_SCOPED_HEADER) === "1";
      const userId = req.header(INTERNAL_USER_ID_HEADER) ?? "local";
      if (workspaceId === undefined) {
	next();
	return;
      }
      if (workspaceScoped && !validWorkspaceId(workspaceId)) {
	res.status(400).json({
	  error: {
	    message: "The internal workspace identity is invalid",
	    type: "invalid_request_error",
	    code: "invalid_workspace_id",
	  },
	});
	return;
      }
      if (req.path === "/v1/chat/completions" || req.path.startsWith(PROVISION_PREFIX)) {
	console.log(
	  `[Worker] ${req.method} ${req.path} user=${userId} workspace=${workspaceId}`,
	);
      }
      runInWorkspace(workspaceId, next, workspaceScoped);
    });
  }

  // Auth middleware (skips /health automatically). Runs BEFORE the body parser
  // so an unauthenticated request is rejected with 401 without the server first
  // buffering/parsing its (up to 30MB) body. OPTIONS/CORS above stay ahead of it
  // so preflight requests — which carry no Authorization header — still succeed.
  if (role === "gateway") app.use(authMiddleware);

  // Same reason, for the auth-provisioning surface: reject a request carrying the
  // wrong admin key (or one sent while the feature is off) before its body is buffered.
  if (role === "gateway") app.use(AUTH_PROVISIONING_PREFIX, authAdminMiddleware);

  // And for agent provisioning — admin key always required; the enabled/opt-in
  // answer, though, belongs to whichever engine actually serves the request:
  // the per-user worker when routing is active, this process otherwise.
  if (role === "gateway") {
    app.use(PROVISION_PREFIX, userWorkerProxy ? authAdminMiddleware : provisionAdminMiddleware);
  }

  // Worker role skips the admin-key half: the gateway already authenticated
  // the caller, and the worker's unix socket is per-user. Only the opt-in holds.
  if (role === "worker") app.use(PROVISION_PREFIX, provisionEnabledGate);

  // A valid shared API key alone cannot select an OS user. Resolve the immutable
  // identity before buffering JSON, preserving the same unauthenticated-body DoS
  // boundary as the two API-key gates above.
  if (userWorkerProxy) {
    app.use(
      [
        "/v1/chat/completions",
        "/v1/usage",
        "/v1/usage/recent",
        AUTH_PROVISIONING_PREFIX,
	PROVISION_PREFIX,
      ],
      requireRequestIdentity,
    );
  }

  // A solo gateway has no per-user worker to separate agents, so one shared
  // HOME would let the last-provisioned agent's Collavre token and manifest
  // stand in for every agent. Honour the signed workspace header here as the
  // worker does: verified before the body is buffered, entered after it.
  const soloWorkspaces = new WeakMap<Request, string>();
  const soloWorkspaceRoutes = [
    "/v1/chat/completions",
    "/v1/usage",
    "/v1/usage/recent",
    AUTH_PROVISIONING_PREFIX,
    PROVISION_PREFIX,
  ];
  if (soloWorkspaceIdentity) {
    app.use(soloWorkspaceRoutes, (req: Request, res: Response, next: NextFunction) => {
      if (!local && !hasSignedIdentityHeaders(req)) {
	next();
	return;
      }
      const identity = resolveSignedIdentity(req);
      if (!identity || (local && !identity.workspaceScoped)) {
	// Falling back to the shared HOME would run this agent as whichever
	// agent provisioned it last — the failure this check exists to stop.
	res.status(401).json({
	  error: {
	    message: "The signed agent workspace identity is invalid or expired",
	    type: "authentication_error",
	    code: "invalid_workspace_identity",
	  },
	});
	return;
      }
      if (identity.workspaceScoped) soloWorkspaces.set(req, identity.workspaceId);
      next();
    });
  }

  // Body parsing. 30mb accommodates the 20MB decoded-image ceiling plus base64
  // (~33%) overhead and surrounding text, so oversized images hit the clean 400
  // in the image materializer rather than a raw 413 from the body parser.
  app.use(express.json({ limit: "30mb" }));

  if (soloWorkspaceIdentity) {
    app.use(soloWorkspaceRoutes, (req: Request, _res: Response, next: NextFunction) => {
      runInWorkspace(soloWorkspaces.get(req), next);
    });
  }

  const scoped = (handler: RequestHandler): RequestHandler[] => {
    if (!userWorkerProxy) return [handler];
    return [
      (req, res) => {
	const authUiAvailable = app.locals.authUiEnabled === true && requestUsesMappedIdentity(req);
	void userWorkerProxy.forward(req, res, onAuthorizedProvisioningUrl, authUiAvailable);
      },
    ];
  };

  // Routes. Both health paths stay unscoped: liveness is this process answering
  // for itself, and readiness is the gateway's own rollup — forwarding either to
  // a user worker would make a health check depend on picking a user.
  app.get(HEALTH_PATH, handleHealth);
  app.get(HEALTH_READY_PATH, handleHealthReady);
  if (role === "gateway") app.get(AUTH_UI_PATH, handleAuthUi);
  app.get("/v1/models", handleModels);
  // Counted here rather than in the handler so a per-user gateway's slots
  // include the calls it forwards to workers.
  app.post("/v1/chat/completions", trackInFlightCompletion, ...scoped(handleChatCompletions));
  app.get("/v1/usage", ...scoped(handleUsage));
  app.get("/v1/usage/recent", ...scoped(handleUsageRecent));

  // CLI auth provisioning (gated above, before the body parser)
  app.get(`${AUTH_PROVISIONING_PREFIX}/engines`, ...scoped(handleAuthEngines));
  app.get(`${AUTH_PROVISIONING_PREFIX}/:engine/status`, ...scoped(handleAuthStatus));
  app.post(`${AUTH_PROVISIONING_PREFIX}/:engine/sessions`, ...scoped(handleCreateAuthSession));
  app.get(`${AUTH_PROVISIONING_PREFIX}/:engine/sessions/:sessionId`, ...scoped(handleGetAuthSession));
  app.post(`${AUTH_PROVISIONING_PREFIX}/:engine/sessions/:sessionId`, ...scoped(handleSubmitAuthSession));
  app.delete(`${AUTH_PROVISIONING_PREFIX}/:engine/sessions/:sessionId`, ...scoped(handleCancelAuthSession));
  app.delete(`${AUTH_PROVISIONING_PREFIX}/:engine/credential`, ...scoped(handleForgetCredential));

  // Agent provisioning (gated above). With per-user workers each user's worker
  // runs its own engine in its own HOME, so the surface forwards like /v1/auth;
  // solo gateways keep the process-local engine.
  app.get(PROVISION_PREFIX, ...scoped(handleProvisionStatus));
  app.post(`${PROVISION_PREFIX}/manifest`, ...scoped(handleProvisionRegisterManifest));
  app.post(`${PROVISION_PREFIX}/sync`, ...scoped(handleProvisionSync));
  app.post(`${PROVISION_PREFIX}/items/:type/:name/approve`, ...scoped(handleProvisionApprove));
  app.delete(`${PROVISION_PREFIX}/items/:type/:name`, ...scoped(handleProvisionDelete));

  // 404 handler
  app.use((_req: Request, res: Response) => {
    res.status(404).json({
      error: {
        message: "Not found",
        type: "invalid_request_error",
        code: "not_found",
      },
    });
  });

  // Error handler
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error("[Server Error]:", err.message);
    res.status(500).json({
      error: {
        message: err.message,
        type: "server_error",
        code: null,
      },
    });
  });

  return app;
}

/**
 * Start the HTTP server
 */
export async function startServer(config: ServerConfig): Promise<Server> {
  const { port, host = "127.0.0.1", fd, role = "gateway", userWorkerProxy } = config;
  if ((port === undefined) === (fd === undefined)) {
    throw new Error("Exactly one of port or fd must be configured");
  }

  if (serverInstance) {
    console.log("[Server] Already running, returning existing instance");
    return serverInstance;
  }

  acceptRuns();
  const app = createApp({ role, userWorkerProxy });
  // Background only: /health/ready serves whatever snapshot exists. A worker
  // just needs its engine versions for the per-call runtime headers.
  startRuntimeManifest({
    tools: role !== "worker",
    subscriptions: role === "gateway" && !userWorkerProxy && app.locals.authUiEnabled,
    signedWorkspaces: app.locals.soloWorkspaceIdentity,
  });

  return new Promise((resolve, reject) => {
    serverInstance = createServer(app);

    // A long-running completion (waiting on background subagents) can stay
    // connected for hours with the socket idle between keepalives. Track the
    // configured request timeout (default 0 = never) as the socket inactivity
    // timeout so it isn't severed before the subprocess finishes; a positive
    // TIMEOUT re-imposes the bound here too, matching the subprocess.
    //
    // requestTimeout is intentionally left at Node's default: it only bounds
    // receipt of the request itself (headers + body), a phase that always
    // completes quickly here, and its timer is cleared before the long response
    // phase. Zeroing it would gain nothing and expose a slow-request DoS window.
    serverInstance.timeout = getTimeoutMs(); // socket inactivity timeout

    serverInstance.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        reject(new Error(fd === undefined ? `Port ${port} is already in use` : `Listener fd ${fd} is already in use`));
      } else {
        reject(err);
      }
    });

    const listening = () => {
      if (fd !== undefined) {
        console.log(`[Server] Per-user worker listening on inherited fd ${fd}`);
      } else {
        console.log(`[Server] Claude Code CLI provider running at http://${host}:${port}`);
        console.log(`[Server] OpenAI-compatible endpoint: http://${host}:${port}/v1/chat/completions`);
        console.log(`[Server] Usage dashboard: http://${host}:${port}/v1/usage`);
      }
      resolve(serverInstance!);
    };
    if (fd !== undefined) serverInstance.listen({ fd }, listening);
    else serverInstance.listen(port!, host, listening);
  });
}

/**
 * Stop the HTTP server
 */
export interface StopServerOptions {
  /** How long a CLI child may take to exit after SIGTERM before it is SIGKILLed. */
  runGraceMs?: number;
  /** How long to wait for a SIGKILLed child to be reaped. */
  runKillWaitMs?: number;
  /** How long remaining requests may finish before their sockets are destroyed. */
  drainMs?: number;
}

// Sized so tunnel.stop()'s 5s grace plus both of these fit well inside the
// installed units' TimeoutStopSec=30.
const RUN_GRACE_MS = 5_000;
const RUN_KILL_WAIT_MS = 2_000;
const DRAIN_MS = 1_000;

/** Waits for closing, at most ms; never rejects (closing's error is read elsewhere). */
async function drainWithin(closing: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([closing.catch(() => undefined), timeout]);
  clearTimeout(timer);
}

export async function stopServer(options: StopServerOptions = {}): Promise<void> {
  const server = serverInstance;
  // Start draining before any await so shutdown cannot admit a new auth
  // session while provisioning waits for a bounded network fetch.
  const closing = server
    ? new Promise<void>((resolve, reject) => {
	server.close((err) => err ? reject(err) : resolve());
      })
    : Promise.resolve();

  // Auth sessions live in module state, not on the listener. Cancelling the
  // current set also unblocks an in-flight submit that close() is draining.
  resetSessions();
  stopRuntimeManifest();

  // Also module state: the refetch timer and registered manifest URL would
  // otherwise survive into (and act during) the next startServer().
  // close() only waits: a streaming completion ends when its CLI does, and an
  // agent run is unbounded by default, so nothing else would end it. Stop the
  // children, give their error responses (and any short request) a moment to
  // flush, then drop whatever is still open (proxied worker streams, slow clients).
  const forceDrain = (async () => {
    await terminateActiveRuns(
      options.runGraceMs ?? RUN_GRACE_MS,
      options.runKillWaitMs ?? RUN_KILL_WAIT_MS,
    );
    await drainWithin(closing, options.drainMs ?? DRAIN_MS);
    server?.closeAllConnections();
  })();

  const [provisioningResult, closeResult] = await Promise.allSettled([
    shutdownProvisioning(),
    closing,
    forceDrain,
  ]);

  // A request already executing when close() began can finish session creation
  // after the first reset. Drain it, then sweep module state once more.
  resetSessions();

  if (closeResult.status === "fulfilled" && server && serverInstance === server) {
    console.log("[Server] Stopped");
    serverInstance = null;
  }
  if (closeResult.status === "rejected") throw closeResult.reason;
  if (provisioningResult.status === "rejected") throw provisioningResult.reason;
}

/**
 * Get the current server instance
 */
export function getServer(): Server | null {
  return serverInstance;
}
