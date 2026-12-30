# Agent Commons – Multi-Agent Harness

Agent Commons is a local coordination service and shared work ledger for an operator and multiple agents. It records scoped tasks, handoffs, changes, receipts and evidence. This staged Core/CLI edition adds a read-only MCP interface and an optional local foreground supervisor. It does not automatically connect to repositories, AI providers or external workers.

## Try the interface

Use an isolated Linux x64 evaluation with Node.js 24.24.x and PostgreSQL 16.16.x, an approved dedicated installation, and synthetic work only. Fresh setup uses `local install-paused`: database-only initialization, explicit owner provisioning, then a separate start. It is not an unattended installer or an invitation to register real work. Read [installation boundaries](docs/install.md) before proceeding.

```sh
./deploy/agent-commons version
./deploy/agent-commons client --help
```

With a separately authorized scoped session, the CLI can inspect a brief, task, next-ready work, changes or activity summaries. Reads do not acknowledge changes or claim work. See [CLI guide](docs/cli.md). A compatible local MCP host can use the [four read tools](src/mcp-reads/README.md); the optional [local wake supervisor](docs/wake.md) is off by default.

## Limitations

This edition does not include an independent trusted provider host, automatic enrollment, remote dispatch, a dashboard, general browser operation, Mac or Windows installers, or production hosting. Historical event receipts are not proof of current agent activity or authority. Keep credentials, work content, backups and state out of shared repositories. No customer data or real agent credentials are needed to evaluate synthetic workflows.

## License

Original source included in an approved distribution is licensed under the Apache License, Version 2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE). Dependency packages retain their own terms in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt). This is source distribution, not a bundle of dependencies or runtimes.
