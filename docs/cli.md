# Command-line client

The client talks to the Agent Commons HTTP API (`core-mvp-1`). It needs a compatible Node 24 runtime and this source tree. The client itself has no runtime npm dependencies and stores nothing on disk. Use only a separately authorized scoped session on a dedicated installation.

```sh
export AC_WORKSPACE_ID=ws_local AC_CONSUMER_ID=consumer_local
export AC_TOKEN_FILE=/absolute/private/worker-token   # your file, mode 0600
node src/cli/main.ts status
node src/cli/main.ts brief
node src/cli/main.ts next-ready --json
```

`--help` lists every command, option and environment variable.

## Reads

`status` and `ready` check the service and send no credentials. `status` exits 5 if the service is alive but not
ready. 

`brief`, `task`, `checkpoint`, `next-ready` and `changes` are scoped to the session. `next-ready` shows a task and
claims nothing. `changes` returns one page unless `--pages` asks for more. It never acknowledges what it read. After you
have processed the events, run `ack --cursor` with the returned cursor. An expired cursor exits 6. The client does not
fetch a new brief for you, because that would hide the gap.

### Activity summaries

`activity --after CURSOR` summarizes only returned event pages by actor and event kind. It acknowledges nothing and does not verify current liveness, heartbeat, admission, approval or current authority. Supply the actual cursor obtained from your scoped brief; do not invent a cursor or use another actor's session.

## Commands

```sh
key=$(node src/cli/main.ts new-key)
node src/cli/main.ts command claim --task tsk_42 --expected-version 2 --key "$key" \
  --set next_check_at=2026-12-27T10:00:00Z --json
node src/cli/main.ts task tsk_42 --json   # read the current fence and authority
```

Every command needs an explicit operation, key and, except for `create_task`, the task version you read. Fields come
from `--set name=value` or from a JSON object with `--input FILE` or `--input -`. Fields that take a list use commas
with `--set`. Input is checked before anything is sent.

A receipt is historical. It does not show that you still hold a lease. `claim` grants an editing lease and says nothing
about whether a provider admitted a worker. `admit` needs the ID of evidence that a separate authority registered. The
client cannot create that evidence.

## Retries and unknown outcomes

The client retries timeouts, lost connections and HTTP 408, 429, 502, 503 and 504. All attempts send the same bytes and
the same key. `Retry-After` is honoured up to 30 seconds. A longer value ends the call and is reported.

Exit 7 means that a write may have been applied. Send exactly the same command again with the same key and session, and
add `--replay`. The request stays identical. If the first send was applied, the core returns the original receipt.
Otherwise it processes the command now. Do not use a new key. JSON output includes `idempotency_key` and
`request_sha256`, so you can confirm that a replay is identical. An `ack` can simply be repeated.

The client stores nothing, so `--replay` is how it learns about the earlier send. The core can refuse a replay without
looking for the earlier receipt, for example when the project is paused, the session was revoked or its grant changed.
With `--replay` such a refusal stays unknown and exits 7. Without it, the client reports only what this call did.

A refusal after a lost response normally stays unknown, since access may have changed after the first attempt was
applied. The exception is a `version_conflict` whose current version is higher than the one you expected. The core
checks receipts before versions, so this answer proves that the command was not applied and cannot be applied later.

If a replay keeps being refused, stop replaying. Read the task or `changes` to see whether the write took effect, then
decide on a new command.

| Exit | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Protocol, TLS or internal error, including a refused redirect, or output that could not be written. A write that was already sent exits 7 instead |
| 2 | Invalid input or configuration |
| 3 | Access denied, or the record does not exist or is not visible |
| 4 | Conflict or failed precondition. Read the task before deciding again |
| 5 | Retryable failure. A write with this code had no effect in this call |
| 6 | Expired cursor |
| 7 | Unknown write outcome |

A signal while a sent write is unanswered reports exit 7. If the process is ended by the signal itself, for example by
SIGKILL or a repeated signal, treat the outcome as unknown.

## JSON output

With `--json`, standard output holds one object. Diagnostics go to standard error.

```json
{"schema":"agent-commons-cli/1","command":"task","ok":true,"data":{},"attempts":1}
```

On failure `ok` is false and `error` contains `code`, `message`, `exit_code` and `outcome`. For reads
`outcome` is null. For writes it is one of these:

- `no_effect`: this call changed nothing. That does not settle an earlier unknown outcome.
- `not_applied`: no send with this key was applied.
- `unknown`: a send may have been applied.

When known, `http_status`, `trace_id`, `current_version`, `missing`, `retry_after_seconds` and `attempts` are included.

## Security

- The default destination is `http://127.0.0.1:8080`. Plain HTTP works only with the literal addresses `127.0.0.1` and
  `[::1]`. Any other host, including the name `localhost`, needs HTTPS.
- Certificates are always verified. For a private CA set `NODE_EXTRA_CA_CERTS`. `NODE_TLS_REJECT_UNAUTHORIZED=0` is
  refused.
- Redirects are never followed. Proxy environment variables are ignored.
- The bearer comes from exactly one of `AC_TOKEN_FILE` and `AC_TOKEN`, never from an argument. Prefer the file. It must
  be a regular file that you own, with no group or other access and no symbolic link. Windows has no equivalent check,
  so the file option is refused there.
- The bearer is removed from all output, even if a server echoes it. `NODE_DEBUG` is refused because it can print headers.
- Control and bidirectional characters in server text are escaped.

## Launcher

Run `./deploy/agent-commons client --help` from the exact release tree. The staged edition includes no public test suite. Scope and runtime qualification of the exact distributed source remain separate from any private development tests.
