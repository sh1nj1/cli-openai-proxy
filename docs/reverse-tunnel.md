# Reverse Tunnel (proxy dials Collavre)

By default Collavre calls the proxy: the proxy listens, and Collavre needs a
route **into** the network the proxy runs in. That is often impossible — or a
policy violation — when the proxy sits on an office network and Collavre runs in
a cloud (for example AWS ECS).

With the reverse tunnel the direction flips. The proxy opens **outbound** HTTPS
connections to Collavre, long-polls for work, runs it locally and uploads the
results. The office network needs no inbound port, no port forward and no public
tunnel hostname; it only has to allow egress to one Collavre origin.

```
 office network (inbound closed)              cloud
┌───────────────────────────────┐         ┌───────────────────────┐
│ cli-openai-proxy               │  HTTPS  │ Collavre              │
│  ├─ TunnelClient ──────────────┼────────▶│  /gateway_tunnel/*    │
│  │   poll / upload events      │ (out)   │  job queue            │
│  └─ local HTTP server (loopback)│         └───────────────────────┘
│      /v1/chat/completions ...  │
└───────────────────────────────┘
```

## Is it safer?

Yes, for the network: nothing on the office side accepts connections, so there
is nothing to scan, brute-force or exploit from outside, and the office can cut
the link by stopping one process. It does **not** change what Collavre may ask
for: a relayed completion still runs an agentic CLI with approvals bypassed. A
compromised Collavre (or Collavre account) can still execute code on the proxy
host. Contain that separately:

- Run the proxy on a dedicated VM/host with least privilege, and restrict its
  egress to Collavre and the LLM APIs.
- Turn off what Collavre does not need — `TUNNEL_ALLOW_ADMIN=false` blocks the
  credential-mutating `/v1/auth/*` and `/v1/provision*` routes over the tunnel.
- Keep `API_KEYS` / `AUTH_ADMIN_KEYS` set; relayed requests still have to
  present them, exactly like direct ones.
- Revoke the gateway credential in Collavre if the host is retired or suspect.

## Setup

1. In Collavre, create an agent gateway in **reverse** mode and copy its
   one-time registration token.
2. Start the proxy with:

   ```bash
   COLLAVRE_URL=https://collavre.example.com \
   COLLAVRE_REGISTRATION_TOKEN=<one-time token> \
   API_KEYS=<completion key> AUTH_ADMIN_KEYS=<admin key> \
   cli-openai-proxy
   ```

   On first start the token is exchanged for a long-lived credential stored in
   `~/.cli-openai-proxy/tunnel-credential.json` (mode 0600). Later starts reuse
   it, so the registration token can be removed from the environment.

Alternatively supply a credential directly with `COLLAVRE_GATEWAY_TOKEN`
(nothing is written to disk).

| Env var | Default | Meaning |
|---------|---------|---------|
| `COLLAVRE_URL` | *(unset)* | Collavre origin to dial. Unset = tunnel off |
| `COLLAVRE_REGISTRATION_TOKEN` | *(unset)* | One-time token exchanged for a credential on first start |
| `COLLAVRE_GATEWAY_TOKEN` | *(unset)* | Long-lived credential; takes precedence over the stored one |
| `TUNNEL_CREDENTIAL_FILE` | `~/.cli-openai-proxy/tunnel-credential.json` | Where an exchanged credential is kept |
| `TUNNEL_NAME` | hostname | Name reported to Collavre |
| `TUNNEL_MAX_CONCURRENCY` | `4` (max 64) | Jobs run at once |
| `TUNNEL_ALLOW_ADMIN` | `true` | `false` refuses `/v1/auth/*` and `/v1/provision*` over the tunnel |
| `TUNNEL_POLL_WAIT_SECONDS` | `25` (max 60) | Long-poll hold requested from Collavre |
| `TUNNEL_ALLOW_INSECURE` | *(unset)* | Allow `http://` to a non-loopback Collavre (trusted networks only) |

`COLLAVRE_REGISTRATION_TOKEN` and `COLLAVRE_GATEWAY_TOKEN` are proxy-only
secrets: they are removed from the process environment before any CLI starts.
The stored credential file is readable by the proxy's OS user, which is also the
user the CLIs run as unless `USER_WORKER_MODE` is on — in single-user mode a
completion caller could read it, as it could any file of that user. Prefer
per-user worker mode, or `COLLAVRE_GATEWAY_TOKEN`, where that matters.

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

### `GET /gateway_tunnel/jobs?capacity=N&wait=S`

Long poll. Collavre holds the request up to `S` seconds and returns at most `N`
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

| Route | Condition |
|-------|-----------|
| `/health`, `/health/ready`, `/v1/models`, `/v1/chat/completions` | always |
| `/v1/auth/…`, `/v1/provision…` | unless `TUNNEL_ALLOW_ADMIN=false` |

Hop-by-hop, `Host`, `Content-Length` and `X-Forwarded-*` headers are dropped;
everything else (including `Authorization` and identity headers) is passed on,
so the proxy's own auth applies unchanged.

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
an empty batch, `{"events": []}`, every 10 s of upload inactivity. Collavre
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
the grace period ends are aborted.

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
- **Idempotent events.** Retried batches may repeat `seq` values.
- **Jobs that never finish.** The proxy can die without sending a terminal
  event (kill -9, host loss, network down past the grace period). Collavre must
  fail a job whose last event or heartbeat is older than a liveness window
  (recommended: 3 × the 10 s heartbeat, i.e. 30 s) and report it to the caller
  as a gateway error. It must **not** re-queue a job that already received
  `head` or any chunk: the CLI run may have had side effects, and the caller
  has already seen partial output. A job that got no event at all may be
  re-queued (see Leases). Events arriving after the job was failed get `410`.
- **Timeouts.** A job with no gateway connected should fail after a bounded
  wait rather than queue forever.
