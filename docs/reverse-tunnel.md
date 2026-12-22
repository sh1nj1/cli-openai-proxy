# Reverse Tunnel: outbound-only access for your apps

Connect a cloud app to coding CLIs on a private network without opening an
inbound port. The proxy initiates HTTPS connections to a relay server, polls for
HTTP requests, executes them through its local loopback API, and uploads response
streams. No port forwarding, public proxy hostname, or separate tunnel service
is needed. Registration and gateway-supplied settings automate startup.

Collavre implements this relay contract, but the transport is general-purpose:
**any app can implement the same endpoints**. The existing `COLLAVRE_URL` and
`COLLAVRE_REGISTRATION_TOKEN` names apply to other compatible servers too.
Throughout the protocol below, “Collavre” means the relay server when building
your own integration. This relays the proxy's allowed HTTP routes; it is not an
unrestricted TCP tunnel.

```text
 Private network (inbound closed)                               Cloud
┌──────────────────────────────────────┐                      ┌────────────────────────────────┐
│ cli-openai-proxy                     │                      │ Your app / relay server        │
│   TunnelClient                       │── outbound HTTPS ───▶│   /gateway_tunnel/*            │
│     |                                │  poll / post events  │     |                          │
│     v                                │                      │     v                          │
│   Local HTTP API (loopback)          │                      │   Job queue / response stream  │
│     /v1/chat/completions, ...        │                      │     |                          │
│     |                                │                      │     v                          │
│     v                                │                      │   OpenAI client                │
│   Claude Code / Codex                │                      │                                │
└──────────────────────────────────────┘                      └────────────────────────────────┘
```

The proxy initiates every HTTPS connection across the network boundary. Jobs
return in long-poll responses; response events are uploaded over outbound POSTs.
The relay streams each response back to the calling OpenAI client.

## Integrate your own app

Your app needs a server-side relay, not just an OpenAI client or a gateway URL:

1. Implement registration and credential authentication, a job queue and the
   polling/events endpoints described in [Wire protocol](#wire-protocol).
2. Implement `/gateway_tunnel/config` to supply startup keys and provisioning
   settings. Returning `404` uses host-configured keys instead; the remaining
   tunnel endpoints are still required.
3. Translate incoming API calls into HTTP jobs (`method`, allowed `path`,
   `headers`, `body_base64`). Include the local proxy's completion/admin keys as
   appropriate: the tunnel credential authenticates the relay connection, not
   the relayed API call.
4. Reconstruct HTTP responses from ordered `head`, `chunk`, and terminal events,
   forwarding SSE chunks as they arrive. Implement deduplication, leases,
   cancellation and bounded waits as specified below.
5. Give the operator your HTTPS origin and a one-time registration token. They
   install the npm package and start it with the two existing environment vars.

The proxy's existing routes and adapters handle the relayed calls unchanged.
App-specific agents, UI, storage and routing stay on your server. See
[server requirements](#requirements-on-the-collavre-side) for failure handling.

## Is it safer?

Yes, for the network: nothing on the office side accepts connections, so there
is nothing to scan, brute-force or exploit from outside, and the office can cut
the link by stopping one process. It does **not** change what Collavre may ask
for: a relayed completion still runs an agentic CLI with approvals bypassed. A
compromised Collavre (or Collavre account) can still execute code on the proxy
host. Contain that separately:

- Run the proxy on a dedicated VM/host with least privilege, and restrict its
  egress to Collavre and the LLM APIs.
- Relayed requests still have to present the completion / admin keys, exactly
  like direct ones. Collavre hands the proxy those keys at start (see
  [Gateway settings](#get-gateway_tunnelconfig)); they live only in memory.
- Revoke the gateway credential in Collavre if the host is retired or suspect.

## Setup

Install with `npm install -g cli-openai-proxy` (Node.js 24.11+). Install the
supported CLIs on the host; authenticate them locally or through the remote auth
API. The steps below use Collavre; another compatible server supplies its own
registration UI/token and implements the same contract.

1. In Collavre, create an agent gateway in **reverse** mode (leave the keys
   blank to have them generated) and copy its one-time registration token.
2. Start the proxy with:

   ```bash
   COLLAVRE_URL=https://collavre.example.com \
   COLLAVRE_REGISTRATION_TOKEN=<one-time token> \
   cli-openai-proxy
   ```

   On first start the token is exchanged for a long-lived credential stored in
   `~/.cli-openai-proxy/tunnel-credential.json` (mode 0600). Later starts reuse
   it, so the registration token can be removed from the environment.

On every start, before it listens, the proxy fetches the gateway's settings
from Collavre and installs them:

| Collavre gateway field | Becomes |
|------------------------|---------|
| admin key | added to `AUTH_ADMIN_KEYS` (CLI login, provisioning) |
| completion key | added to `API_KEYS` |
| identity secret | `USER_IDENTITY_HMAC_SECRET`, with `USER_WORKER_MODE` only |
| provisioning | `PROVISION_SYNC=1` unless `PROVISION_SYNC` is set explicitly |
| completion key, when it is the only caller | `AUTH_TRUST_COMPLETION_CALLERS=1` unless set explicitly |

Collavre holds both the admin key that logs a CLI in and the completion key that
writes every prompt, so trusting completion callers with the provisioned Claude
credential trusts nobody new. If completions are open (no completion key) or
accept other keys (`API_KEYS` entries of your own, `USER_API_KEYS`), that no
longer holds: the proxy leaves the variable unset and logs a warning, and Claude
login answers `caller_trust_not_declared` until you set it yourself.

Keys you set yourself are kept alongside, so other callers keep working. A key
changed in Collavre takes effect at the proxy's next restart. Per-user worker
mode (`USER_WORKER_MODE`) is a host setup and stays an explicit setting.

| Env var | Default | Meaning |
|---------|---------|---------|
| `COLLAVRE_URL` | *(unset)* | Collavre origin to dial. Unset = tunnel off |
| `COLLAVRE_REGISTRATION_TOKEN` | *(unset)* | One-time token exchanged for a credential on first start |
| `TUNNEL_CREDENTIAL_FILE` | `~/.cli-openai-proxy/tunnel-credential.json` | Where an exchanged credential is kept (mount a volume in containers) |
| `TUNNEL_MAX_CONCURRENCY` | `4` (max 64) | Jobs run at once; also reported as `runtime.slots.max` |
| `RUNTIME_LABELS` | *(unset)* | Capability labels (e.g. `ios-build,gpu`) reported in `runtime.labels` |
| `TUNNEL_ALLOW_INSECURE` | *(unset)* | Allow `http://` to a non-loopback Collavre (trusted networks only) |

`COLLAVRE_REGISTRATION_TOKEN` is a proxy-only secret: it is removed from the
process environment before any CLI starts.
The stored credential file is readable by the proxy's OS user, which is also the
user the CLIs run as unless `USER_WORKER_MODE` is on — in single-user mode a
completion caller could read it, as it could any file of that user — and with
it fetch the gateway settings. Prefer per-user worker mode where that matters.

## Wire protocol

Collavre implements these endpoints; the proxy is the client. All requests carry
`Authorization: Bearer <credential>` (except registration),
`X-Gateway-Version` and `User-Agent: cli-openai-proxy/<version>`.

### `POST /gateway_tunnel/register`

```json
{ "registration_token": "…", "name": "office-1", "version": "0.1.0" }
```

`200 {"credential": "…", "gateway_id": 9}`. Any other 4xx (except 408/429) is
treated as a permanent configuration error and the proxy exits; 5xx, 408, 429
and network errors are retried with backoff.

### `GET /gateway_tunnel/config`

Fetched once per start, before the local server listens.

```json
{ "admin_key": "…", "completion_key": "…", "identity_secret": "…",
  "workspace_mode": "shared", "provisioning": true,
  "tunnel": { "heartbeat_ms": 10000, "liveness_ms": 60000 } }
```

`completion_key` and `identity_secret` may be `null`; `workspace_mode` is
`shared` or `per_user`. `tunnel` is Collavre's job timing (see
[Heartbeat](#post-gateway_tunneljobsidevents)): `heartbeat_ms` is the upload
silence after which a running job sends a heartbeat, `liveness_ms` the silence
after which Collavre fails the job. Collavre owns both, because it is the side
that judges liveness and knows how long it may itself stall. When `tunnel` is
absent or unusable (non-integer, `heartbeat_ms` < 1000 or above the
2³¹−1 ms timer limit, `liveness_ms` ≤ `heartbeat_ms`) the proxy keeps its defaults: a 10 s heartbeat and a 30 s
upload attempt timeout. `401`/`403` deletes the stored credential (and, if a
fresh `COLLAVRE_REGISTRATION_TOKEN` is set, registers again); `404` means an
older Collavre — the proxy starts with its env keys only; anything else is
retried with backoff, since without the keys it could not authenticate
Collavre's requests. Collavre should answer with `Cache-Control: no-store`.

### `GET /gateway_tunnel/jobs?capacity=N&wait=25`

Long poll. Collavre holds the request up to `wait` seconds and returns at most `N`
jobs. Each poll also serves as the gateway's heartbeat (`X-Gateway-Name`).

- `200 {"jobs": [{"id", "method", "path", "headers", "body_base64"}]}`
- `204` — nothing to do; the proxy polls again immediately
- `401`/`403` — credential revoked; the proxy stops the tunnel and deletes a
  stored credential
- anything else — retried with exponential backoff (1s → 30s, jittered)

A job is a plain HTTP request for the local proxy. `id` matches
`[A-Za-z0-9_-]{1,128}`; `path` is origin-form (`/v1/chat/completions`).
Only these routes are relayed; anything else is answered `403` without reaching
the local server:

| Route | Key the proxy then checks |
|-------|-----------|
| `/health`, `/health/ready` | none |
| `/v1/models`, `/v1/chat/completions` | completion key |
| `/v1/auth/…`, `/v1/provision…` | admin key |

Hop-by-hop, `Host`, `Content-Length` and `X-Forwarded-*` headers are dropped;
everything else (including `Authorization` and identity headers) is passed on,
so the proxy's own auth applies unchanged.

### Runtime manifest and per-call headers

Collavre learns what each gateway can run from two relayed responses; nothing
extra is sent on the tunnel itself.

- **`GET /health/ready`** with an `AUTH_ADMIN_KEYS` credential returns a `runtime`
  object (OS family/major/arch, CPU count, RAM bucket, engine CLI versions,
  installed toolchains, `RUNTIME_LABELS`, and `slots`). In tunnel mode
  `slots.max` is `TUNNEL_MAX_CONCURRENCY` and `slots.active` the completions in
  flight. It contains no hostname, username or path. Field rules are in
  [health-monitoring.md](health-monitoring.md#runtime-manifest).
- **`/v1/chat/completions`** responses carry `X-Runtime-Engine` and, when known,
  `X-Runtime-Engine-Version`. They are ordinary response headers, so the `head`
  event relays them (names lowercased, like every relayed header):

```json
{ "seq": 0, "type": "head", "status": 200,
  "headers": { "content-type": "text/event-stream",
               "x-runtime-engine": "claude", "x-runtime-engine-version": "2.1.3" } }
```

### `POST /gateway_tunnel/jobs/:id/events`

```json
{ "events": [
  { "seq": 0, "type": "head",  "status": 200, "headers": {"content-type": "text/event-stream"} },
  { "seq": 1, "type": "chunk", "data_base64": "…" },
  { "seq": 2, "type": "end" }
] }
```

Events are strictly ordered by `seq` and uploaded one batch at a time per job.
Chunks are coalesced (≈64 KB or 25 ms); `head`, `end` and `error` flush at
once. A job ends with exactly one `end` or `error` (`{"type":"error",
"message":"…"}` — local server unreachable, or the gateway is shutting down).

**Heartbeat.** While a job has nothing to upload — the CLI has not sent
response headers yet, or the stream is silent between chunks — the proxy posts
an empty batch, `{"events": []}`, once `heartbeat_ms` (default 10 s) have
passed since its last upload settled — timed from that upload, not on a fixed
tick, so Collavre hears from a live job at least every `heartbeat_ms` plus one
upload round trip. Each upload attempt is aborted (and retried) after
`min(30 s, liveness_ms − heartbeat_ms)`, so a lost request cannot use up the
liveness window on its own. Collavre
answers it like any other batch: `2xx` keeps the job alive (and should renew
its lease), `410`/`404` cancels it. This is how a cancel reaches a job that
produces no output; without it the CLI run and its concurrency slot would stay
busy until the run ended on its own. A failed heartbeat is not fatal — the next
one is tried — only a real batch that exhausts its retries abandons the job.

**Shutdown.** On `SIGTERM`/`SIGINT` the proxy has a 5 s grace period. It aborts
every in-flight upload and retry backoff, then sends each job's
*unacknowledged* events — from the first seq Collavre has not confirmed through
the terminal `end`/`error` — as one final batch. The terminal event is never
queued behind a slow retry, and the final batch may repeat seqs Collavre has
already stored (dedupe by `seq`, as for retries). Uploads still running when
the grace period ends are aborted. The HTTP server then ends any CLI run still
alive (SIGTERM, then SIGKILL) — see "Shutdown" in ARCHITECTURE.md.

Responses:

- `2xx` — continue
- `410` or `404` — Collavre no longer wants the job (caller gone, timed out);
  the proxy aborts the local request, which kills the CLI run
- `401`/`403` — credential revoked; the whole tunnel stops
- `5xx`, `408`, `429`, network errors — the same batch is retried (up to 5
  attempts); Collavre must deduplicate by `seq`

### Requirements on the Collavre side

- **Leases.** A job handed to a poll that the proxy never received (e.g. the
  proxy restarted mid-poll) must be re-queued if no `head`/`error` event arrives
  within a lease window. The proxy ignores a redelivered id it is still running.
  *Known limit:* until a job's first event arrives it is judged by the lease
  (Collavre: 30 s), not by `liveness_ms`. A heartbeat Collavre accepts renews
  the lease, but the first heartbeat only goes out `heartbeat_ms` after the
  claim, so a Collavre stall of about `lease − heartbeat_ms` (≈20 s) before the
  CLI's first output can redeliver the job while the first run is still alive.
  The proxy ignores a redelivered id it is still running, so this only bites
  across a proxy restart or a second proxy on the same gateway, where the CLI
  can run twice.
- **Idempotent events.** Retried batches may repeat `seq` values.
- **Jobs that never finish.** The proxy can die without sending a terminal
  event (kill -9, host loss, network down past the grace period). Collavre must
  fail a job whose last event or heartbeat is older than the `liveness_ms` it
  hands out, and report it to the caller
  as a gateway error. It must **not** re-queue a job that already received
  `head` or any chunk: the CLI run may have had side effects, and the caller
  has already seen partial output. A job that got no event at all may be
  re-queued (see Leases). Events arriving after the job was failed get `410`.
- **Liveness window.** Size `liveness_ms` to cover one heartbeat interval, one
  upload attempt that times out (30 s) and the longest stall Collavre itself
  may have (a saturated thread pool queues heartbeats too). Collavre uses
  10 s + 30 s + 20 s = 60 s. A window that only counts heartbeats (e.g. 3 ×
  10 s) fails healthy jobs whenever Collavre stalls for ~20 s.
- **Timeouts.** A job with no gateway connected should fail after a bounded
  wait rather than queue forever.

The trusted readiness runtime manifest can include an optional `gpus` array
with up to 16 GPU models and `vramMiB` when dedicated memory is available.
The proxy probes macOS with `/usr/sbin/system_profiler SPDisplaysDataType -json` and
NVIDIA GPUs on Linux and Windows with `nvidia-smi`. GPU facts are omitted if
the probe is unavailable or returns no usable data.
