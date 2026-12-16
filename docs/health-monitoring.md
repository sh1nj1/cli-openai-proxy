# Health & readiness monitoring

The liveness endpoint checks whether the gateway process responds. The
readiness endpoint also reports engine authentication.

| Endpoint | Answers | Consumer | Reaction to failure |
|----------|---------|----------|---------------------|
| `GET /health` | Is the process alive? | launchd `KeepAlive`, the docker healthcheck, systemd, the installers' post-install probe | Restart the process |
| `GET /health/ready` | Is the gateway available, and which engines are authenticated? | Uptime monitors, Collavre, API clients | Check gateway availability or re-authenticate the affected engine |

Neither endpoint requires an API key, so an external monitor can poll them
without holding a completion credential. Both send `Cache-Control: no-store`.

Supervisors use `/health` to check the process. Engine authentication can be
restored through the login API while the gateway continues to run.

---

## `GET /health` — liveness

Always `200` if the process can answer at all. It never reflects engine state,
credential state, or anything else a restart cannot fix.

```bash
curl -fsS http://127.0.0.1:3456/health
```

```json
{
  "status": "ok",
  "role": "gateway",
  "uptimeSeconds": 84213
}
```

| Field | Meaning |
|-------|---------|
| `status` | Always `"ok"`. A liveness failure is a connection error or a non-2xx, not a field value. |
| `role` | `"gateway"` or `"worker"` (see [per-user workers](linux-user-workers.md)). |
| `uptimeSeconds` | Process uptime. A monitor can watch this for unexpected restarts. |

`curl -fsS` is the intended check: the status code carries the whole answer.

---

## `GET /health/ready` — readiness

Reports gateway availability and summarizes engine authentication. Both `ok`
and `degraded` return HTTP `200`, so a gateway with no logged-in engines
remains available for authentication.

### Without an API key

The minimum an external monitor needs — a rollup and a count. Nothing about the
version, the install, or which engine is broken.

```bash
curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3456/health/ready
```

```json
{ "status": "degraded", "engines": { "ready": 1, "total": 3 } }
```

### With an API key

A caller that already holds a valid `API_KEYS` credential gets the per-engine
detail. There is no separate knob for this: with `API_KEYS` unset the whole
server is open already, so every response is the detailed one.

```bash
curl -s -H "Authorization: Bearer $API_KEY" http://127.0.0.1:3456/health/ready | jq .
```

```json
{
  "status": "degraded",
  "role": "gateway",
  "version": "0.2.0",
  "startedAt": "2026-09-08T01:02:03.000Z",
  "uptimeSeconds": 84213,
  "engines": {
    "mode": "host",
    "probedAt": "2026-09-08T18:41:02.000Z",
    "ageMs": 12400,
    "stale": false,
    "items": {
      "claude": { "state": "unauthenticated" },
      "codex": { "state": "authenticated", "source": "host" },
      "codex_custom": {
        "state": "unauthenticated",
        "detail": "No gateway provisioned. Submit an API key and `base_url` through this API."
      }
    }
  },
  "features": {
    "apiKeyAuth": true,
    "authProvisioning": true,
    "agentProvisioning": false,
    "userWorkers": false
  },
  "usage": {
    "totalRequests": 1420,
    "failedRequests": 3,
    "lastRequestAt": "2026-09-08T18:39:11.000Z"
  },
  "runtime": {
    "schema": 1,
    "collectedAt": "2026-09-08T18:30:00.000Z",
    "os": { "family": "macos", "version": "15", "arch": "arm64" },
    "cpuCount": 10,
    "memoryGb": "32-64",
    "engines": { "claude": "2.1.3", "codex": "0.61.0", "codex_custom": "0.61.0" },
    "tools": { "xcode": "16.2", "git": "2.47.1", "node": "22.11.0" },
    "labels": ["ios-build"],
    "slots": { "active": 1, "max": 4 }
  }
}
```

### Runtime manifest

Only callers with an `AUTH_ADMIN_KEYS` credential receive the `runtime` object. It describes the machine, so a scheduler such as Collavre can
pick a gateway that has the engines and toolchains a task needs. It is sent
**only** in the API-key response (host and per-user mode alike); the
unauthenticated summary never includes it. It never contains a hostname,
username, path, IP address or serial number.

| Field | Meaning |
|-------|---------|
| `schema` | Integer, currently `1`. |
| `collectedAt` | When the cached snapshot was taken. |
| `os.subsystem` | Optional `wsl` for Windows Subsystem for Linux. The family stays `linux` and the version describes the kernel. |
| `os.family` | `macos`, `linux`, `windows` or `other`. |
| `os.version` | Major version only. macOS: product version (`15`); Linux: kernel major; Windows: NT major. Omitted if unknown. |
| `os.arch` | `arm64`, `x64` or `other`. |
| `cpuCount` | Logical CPUs available to the process (1–1024). |
| `memoryGb` | Total RAM bucket: `<8`, `8-16`, `16-32`, `32-64`, `64-128`, `128+`. Lower bound inclusive; a total within 8% under a boundary counts as reaching it (firmware/kernel-reserved memory). |
| `engines` | Every registered engine (`claude`, `codex`, `codex_custom`, …) mapped to its CLI's `--version`, or `null` when the CLI is missing or did not answer. `codex_custom` runs the `codex` binary, so it reports the same version. |
| `tools` | Installed toolchains only (missing ones are omitted), from the fixed set `xcode`, `git`, `node`, `python` (`python3`), `ruby`, `docker`, `swift`, `java`, `go`, `rust` (`rustc`). `xcode` is reported only if both `xcodebuild -version` and `xcode-select -p` succeed. |
| `labels` | From `RUNTIME_LABELS` (comma-separated): trimmed, lowercased, only `^[a-z0-9-]{1,32}$` kept, deduped, at most 16. |
| `slots.active` | `/v1/chat/completions` requests in flight right now (computed per request). |
| `slots.max` | `TUNNEL_MAX_CONCURRENCY` when the [reverse tunnel](reverse-tunnel.md) is on; `null` in direct mode, which has no concurrency limit. |

Collection runs at startup and every 10 minutes in the background, using a
fixed table of commands run with `execFile` (no shell), each killed after 2
seconds. Only a parsed version string is kept from any output. A health request
never waits for or triggers a collection: it serves the cached snapshot, and
`runtime` is absent until the first collection finishes (a second or two after
start). Under per-user routing the gateway collects it under its own service
user; the engines a user's worker runs may differ if their `PATH` does.

### Per-call runtime headers

Every `/v1/chat/completions` response, streaming or not, carries:

| Header | Value |
|--------|-------|
| `X-Runtime-Engine` | Engine that ran the call: `claude`, `codex` or `codex_custom` |
| `X-Runtime-Engine-Version` | That engine CLI's version from the runtime snapshot; omitted when unknown |

For a streamed call the headers are set before the SSE head is flushed, so they
arrive with the `200` before the first event. Under per-user routing the worker
that ran the call sets them and the gateway passes them through unchanged. A
request rejected before an engine is chosen (bad JSON, unknown model) has
neither header.

---

## Status semantics

`status` is a rollup over the per-engine `state` values.

| `state` | Meaning |
|---------|---------|
| `authenticated` | The engine answered, and it is logged in. |
| `unauthenticated` | The engine answered, and it is **not** logged in. Someone must run a login flow. |
| `unknown` | No verdict. The check timed out, the CLI is missing from the service `PATH`, or the CLI gave an inconclusive response. |

| Rollup | HTTP | Condition |
|--------|------|-----------|
| `ok` | 200 | Every engine is `authenticated`. |
| `degraded` | 200 | At least one engine is `unauthenticated` or `unknown`, or the first probe is still pending. |

For engine authentication alerts, read `engines.items.<engine>.state` from the
authenticated response and alert on `unauthenticated` for the engines you
actually route to.

### Freshness

Engine state is probed in the background and served from a snapshot, so a
request to `/health/ready` never blocks and never spawns a CLI itself. That
matters: the CLI status checks spawn subprocesses, and an unauthenticated
endpoint that spawned one per request would be a denial-of-service lever.

| Field | Meaning |
|-------|---------|
| `probedAt` | When the snapshot was taken. `null` before the first probe lands. |
| `ageMs` | Snapshot age. `null` before the first probe lands. |
| `stale` | `true` when the snapshot has aged past 30s (a refresh is already running) or has not been taken yet. |

Consequences for an integrator:

- **The first call after a restart returns `probedAt: null`, `stale: true`, and
  an empty `items`** — the probe was kicked by that very request. `status` is
  `degraded`. Poll again in a few seconds for a real answer; do not treat the
  first response after a restart as a verdict.
- Concurrent callers cost exactly one probe, not one per request.
- A login through `/v1/auth/*` or a credential deletion drops the snapshot
  immediately, so readiness does not lag behind an authentication by up to 30s.
  This includes the device-code flow, which completes on its own without a final
  request: the snapshot is dropped when the CLI reaches its verdict, not when
  your next poll observes it.

---

## Per-user worker mode

When the gateway routes to [per-user workers](linux-user-workers.md), engine
credentials live in each worker's `HOME`. The gateway has no host engines of its
own to report, so it says so instead of guessing:

```json
{
  "status": "ok",
  "engines": {
    "mode": "per-user",
    "note": "Engine credentials are per user; ask /v1/auth/:engine/status with your identity."
  }
}
```

`status: "ok"` here means the gateway is ready to route — it is not a claim
about any user's engines. For a specific user's engine state, call
`GET /v1/auth/{engine}/status` with that user's identity; the gateway forwards
it to their worker. Note that `/health` and `/health/ready` are deliberately
**not** forwarded to a worker: a health check must not depend on picking a user.

---

## Wiring recipes

### Docker Compose

Already configured in [`deploy/docker/docker-compose.yml`](../deploy/docker/docker-compose.yml):

```yaml
healthcheck:
  test: ["CMD", "curl", "-fsS", "http://127.0.0.1:3456/health"]
  interval: 30s
  timeout: 5s
  retries: 3
```

Keep this on `/health`. Container restart policies must not be driven by engine
state.

### Kubernetes

```yaml
livenessProbe:
  httpGet: { path: /health, port: 3456 }
  periodSeconds: 30
readinessProbe:
  httpGet: { path: /health/ready, port: 3456 }
  periodSeconds: 30
  failureThreshold: 3
```

A fully logged-out pod stays in the Service so callers can still authenticate.

### External uptime monitor (over Tailscale, UptimeRobot, Checkly, …)

Point it at `/health/ready` and alert when the gateway fails to return a
successful HTTP response.

```
URL:      https://<host>:3456/health/ready
Expect:   HTTP 2xx
Interval: 60s
```

Use the authenticated response to monitor the specific engines you need.

### Client-side pre-flight

```js
const res = await fetch(`${base}/health/ready`, {
  headers: { Authorization: `Bearer ${apiKey}` },
});
const health = await res.json();

if (health.engines?.stale) {
  // Snapshot not settled yet (fresh restart). Retry rather than conclude.
}

const usable = Object.entries(health.engines?.items ?? {})
  .filter(([, s]) => s.state !== "unauthenticated")
  .map(([engine]) => engine);
```

An engine with state `unknown` can still serve completions if the status check
could not determine whether it was logged in.

### launchd / systemd

Both installers already probe `/health` after install and use it as the service
liveness check. Nothing to add; see [macos-setup.md](macos-setup.md) and the
Linux sections of the [README](../README.md).

---

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| All engines are `unauthenticated` | All engines are logged out | Log in via `/auth` or `/v1/auth/{engine}/sessions` |
| `items` is `{}`, `probedAt` is `null` | First call since restart; probe was kicked by this request | Poll again in a few seconds |
| `claude` is `unknown` | The CLI status check gave no verdict | Run `claude auth status --json` as the service user |
| `codex` is `unknown` with `codex CLI not found on the service PATH` | The service's `PATH` lacks the CLI | Rerun the installer after adding the install directory to `PATH` |
| Response has no `engines.items` | The request carried no valid API key | Send `Authorization: Bearer <API_KEYS value>` |
| `engines.mode` is `per-user` | Per-user worker routing is active | Use `/v1/auth/{engine}/status` with a user identity |
| Authenticated response has no `runtime` | First collection since restart has not finished | Poll again in a few seconds |
| `runtime.engines.<engine>` is `null` | The CLI is missing from the service `PATH`, or `--version` took over 2 s | Run `<cli> --version` as the service user |

## See also

- [Remote CLI auth provisioning](cli-auth-provisioning.md)
- [Per-user Linux workers](linux-user-workers.md)
- [Docker deployment](docker.md)

The trusted readiness runtime manifest can include an optional `gpus` array
with up to 16 GPU models and `vramMiB` when dedicated memory is available.
The proxy probes macOS with `/usr/sbin/system_profiler SPDisplaysDataType -json` and
NVIDIA GPUs on Linux and Windows with `nvidia-smi`. GPU facts are omitted if
the probe is unavailable or returns no usable data.
