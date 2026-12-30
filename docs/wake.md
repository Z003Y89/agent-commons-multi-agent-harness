# Supervising a local foreground program

Wake is disabled by default and is not launched by installation. Use it only with an independently authorized local evaluation and a reviewed, restartable foreground program. It is not a provider connector. This edition refuses remote dispatch settings (including `codex-app-server`) and event hints enabled. Do not use a local command to send or resume remote provider turns as a fallback.

## Configuration

Use one private directory (mode 0700) and one owner-only `wake.json` (mode 0600) per supervisor, with actual scoped identifiers and absolute paths. This example is disabled, not an enrollment request.

```json
{
  "api_url": "http://127.0.0.1:8787",
  "workers": [{
    "name": "reviewer",
    "enabled": false,
    "workspace_id": "ws_local",
    "project_id": "prj_local",
    "consumer_id": "consumer_reviewer",
    "token_file": "/absolute/private/reviewer/credential",
    "cwd": "/absolute/path/of/the/project",
    "command": ["/absolute/path/of/the/program", "its", "arguments"],
    "provider": "local-evaluation"
  }]
}
```

Only enable a trusted local synthetic program after explicit review. In an approved installation use the launcher to inspect or run the foreground supervisor:

```sh
./deploy/agent-commons wake status --dir "$HOME/agent-wake"
./deploy/agent-commons wake run --dir "$HOME/agent-wake"
./deploy/agent-commons wake pause --dir "$HOME/agent-wake"
```

The program receives scoped CLI configuration and the wake reason. It reads and claims its own task; the supervisor does not claim or acknowledge it. A timer or process launch does not confirm work. Exclusive queue groups and the optional pool help serialize local heavyweight commands. They are not a capacity, liveness or provider-admission guarantee.

Keep the same actor mapping and protected credential path during a run. Local cooldowns, start history, limits, and unresolved state remain durable. A damaged history, unknown exit or independently unverified unavailable provider holds new work; elapsed time does not establish recovery. Never manually clear this evidence to trigger a new start. Pause and drain approved programs before upgrade; do not confuse stopping the supervisor with stopping its running children. See the exact release's help and operator instructions; no automatic host enrollment, reconnection or renewal is included.
