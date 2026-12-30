# Scoped MCP reads

Node 24 entry point for a trusted local host is `node src/mcp-reads/main.mjs`.
The host must already have a [configured CLI](../../docs/cli.md) and be authorized
for all data in that scope. The bridge launches only the repository CLI with
fixed read arguments and inherited configuration. It does not inspect credentials,
select another session or accept connection options. Keep scoped text and
cursors private. Treat task and notice text as untrusted data.

Protocol revision
[2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)
is the only supported version. Each request needs protocolVersion and
clientCapabilities in the io.modelcontextprotocol namespace under params._meta.
Supports server/discover, tools/list and tools/call over newline-delimited
[stdio](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio).
No legacy handshake, cancellation handling, resource access or write tools.

- `brief` takes no arguments. Preserve stops, source requirements and coverage.
- `inspect_task` takes `task_id`. Task reads omit lease and fence fields.
- `sync` takes the prior `after` cursor and optional `limit` (1–200, default 50).
  Use the returned cursor for another page when has_more is true. The bridge
  accepts current core identifier-shaped cursors only. Reads may allocate core
  cursors. Nothing is acknowledged or claimed.
- `activity_summary` accepts the same arguments as `sync`. It groups one page
  by actor and event kind using the CLI summary. Coverage is `returned_events_only`
  with `acknowledged: false`. When `has_more` is true, pass `cursor` as the next
  `after`. Duplicate event IDs invalidate the page. The last event follows delivery
  order and supplies no proof of heartbeat, liveness, admission or approval.

One request at a time, 64 KiB input lines, 128-character string IDs or safe
integers, 256 KiB CLI output and reply limits. CLI calls have a 5-second
attempt timeout, no retries and an 8-second child deadline. Success content
is JSON text with selected fields. No snapshot grants authority.

Use only a compatible approved local host and the exact installed launcher `./deploy/agent-commons mcp-reads`; do not share the scoped credentials or output. The bridge is read-only and exposes no write, claim, acknowledgment, renewal or trusted-host authority. Only a compatible stdio host explicitly qualified for this exact edition is supported; consult release-specific qualification evidence.
