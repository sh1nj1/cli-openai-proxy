# Promotional Drafts — Reverse Tunnel

Draft copy for sharing after the documentation is published. These drafts do
not claim competitor feature parity, unlimited CLI usage, or guaranteed savings.
CLI access remains subject to the provider’s authentication and usage terms.

## npm / repository introduction

Run Claude Code and Codex behind an OpenAI-compatible API, even on a private
network with no inbound ports. Built-in reverse tunneling connects out over
HTTPS; a compatible gateway supplies keys and provisioning settings at startup.
Install from npm, provide a gateway URL and a one-time token, and reuse the saved
credential on later starts.

Collavre supports this workflow, and any app can implement the documented HTTP
relay contract. The existing `COLLAVRE_URL` variable accepts any compatible
server; a standard OpenAI endpoint alone is not a tunnel server.

## Community post (Reddit / Hacker News)

**Title:** cli-openai-proxy: connect cloud apps to local coding CLIs without inbound ports

Claude Code and Codex can run on your own host while remote apps call them
through an OpenAI-compatible API. The proxy initiates the HTTPS connection to
your relay server, polls for jobs, and uploads streamed responses. No inbound
firewall rule, port forwarding, public proxy hostname, or separate tunnel service
is needed.

A compatible gateway can provide completion/admin keys and provisioning settings
automatically. Registration uses a one-time token; restarts reuse the saved
credential. Per-user worker isolation is a separate host setup.

```bash
npm install -g cli-openai-proxy
COLLAVRE_URL=https://gateway.example.com \
COLLAVRE_REGISTRATION_TOKEN='YOUR_ONE_TIME_TOKEN' \
cli-openai-proxy
```

You need Node.js 24.11+, supported CLIs installed and authenticated locally or
through remote auth, and a compatible relay server. Collavre is one integration;
your app can implement the same registration, config, job queue and event APIs.
The contract covers streaming, cancellation, authentication and failure handling.

- [Source and quick start](https://github.com/sh1nj1/cli-openai-proxy)
- [Relay contract](https://github.com/sh1nj1/cli-openai-proxy/blob/main/docs/reverse-tunnel.md)
- [npm package](https://www.npmjs.com/package/cli-openai-proxy)

## Short post (Discord / X)

Cloud app, local coding CLIs, no inbound ports. cli-openai-proxy exposes Claude
Code and Codex through an OpenAI-compatible API with built-in outbound HTTPS
reverse tunneling and gateway-managed startup settings. Works with Collavre or
any app implementing its documented relay contract.

Install: `npm install -g cli-openai-proxy`
https://github.com/sh1nj1/cli-openai-proxy
