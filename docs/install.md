# Installation and lifecycle boundaries

This staged source edition uses an explicit **install-paused** setup. Plain `local install` is refused; `local install-paused` initializes a new dedicated database and schema but leaves the API stopped. Provision explicitly as an authorized owner before the separate start. It is not an unattended installer, operating-system package, or production deployment. Do not weaken the guard, edit state or registration records, or substitute a manual bypass.

The intended isolated Linux x64 environment uses Node.js 24.24.0 or a separately qualified 24.x security patch, PostgreSQL 16.16 or a separately qualified 16.x security patch, locked npm dependencies, and standard local PostgreSQL tools. Encrypted backup/restore additionally needs the separately supplied `age` tools. No container image, runtime binary, dependency cache, secret, database or production configuration is distributed.

## Read-only first steps

Review the package's published checksum and exact file manifest before extracting. Verify a fresh ordinary-user source tree; use a private dedicated evaluation directory, not an existing project location. Keep database and service on loopback. Do not use any existing production or customer database.

```sh
./deploy/agent-commons version
./deploy/agent-commons client --help
```

Only after a separate installation and dependency qualification, an authorized operator can prepare dependencies from the immutable npm lock. Do not run installation as root; do not run dependency lifecycle scripts or fetch arbitrary packages. The supplied `scripts/package-install.sh` prepares source dependencies, not an authorized registered installation, and its success is not an authorization to start a service.

## Approved synthetic setup (after exact package qualification)

Use a new absolute data directory whose parent exists and whose path has no symlinks. Keep the release, state and coordinator output separate. Review and prepare dependencies with the supplied package-install script only after verifying the exact package and locked dependency graph. Choose two unused, distinct local ports.

```sh
export STATE="$HOME/.local/share/agent-commons-evaluation"
export AC_DB_PORT=55432 AC_PORT=8787 AC_DB_NAME=agent_commons
./deploy/agent-commons local install-paused "$STATE"
./deploy/agent-commons local status "$STATE"
```

Expected: dedicated database running, API stopped. Verify the registration and actual state before provisioning. Failure or uncertain state requires independent review, not a second install. Fresh provisioning requires explicit authorization and a new private token path outside release and state. Use only a unique synthetic workspace and identifiers, never an existing workspace. The owner password stays in its protected file.

```sh
export AC_OWNER_PASSWORD_FILE="$STATE/owner-password"
export AC_PROVISION_CONFIRM=NEW_WORKSPACE_ONLY
export AC_WORKSPACE_ID=ws_local AC_TENANT_ID=tenant_local AC_PROJECT_ID=prj_local \
 AC_ACTOR_ID=coord_local AC_CONSUMER_ID=consumer_local AC_POLICY_REVISION=policy_local \
 AC_SOURCE_ID=src_local AC_REQUEST_KEY=req_local AC_CRITERIA=criterion_local
TOKEN_DIR="$HOME/.local/share/agent-commons-evaluation-coordinator"
mkdir -m 700 "$TOKEN_DIR" && export AC_NEW_TOKEN_FILE="$TOKEN_DIR/coordinator-token" && \
 ./deploy/agent-commons provision
```

Only after confirmed provision success start the API and check readiness with the dedicated scoped token. The fresh source remains proposed-only: bootstrap grants no external agent admission or automatic task execution.

```sh
./deploy/agent-commons local start "$STATE"
./deploy/agent-commons local status "$STATE"
export AC_API_URL=http://127.0.0.1:8787 AC_TOKEN_FILE="$AC_NEW_TOKEN_FILE"
./deploy/agent-commons client brief
```

## Operating an approved installation

An independently approved synthetic installation needs a dedicated database, private state protected from other users, separate operator and API identities, and scoped session credential files with no group/other access. Use the exact operator-issued workspace/consumer identifiers. Never put passwords or credentials into arguments, task text, logs or issue reports. See the [CLI guide](cli.md) and [local wake guide](wake.md). No provider credentials are needed.

The local controller includes status, registration, stop/start, upgrade, rollback, recovery and removal controls. Actual operation and confirmation are limited to the exact registered installation and qualified release. Do not act on copied state or an ambiguous process identity. Preserve any durable recovery-hold evidence; inspect recovery status without mutation and obtain independent operator review before doing anything further. An interrupted or uncertain recovery is not proof no session was issued; never use an uncertain output credential, retry blindly, clear a hold or remove its evidence.

Backups contain sensitive database material. Keep them encrypted in a private location and separate recovery identity. A restore is into an independently approved empty isolated database; restored session revocation and exact record equality must be checked before further use. Never promote a restore, overwrite a nonempty target, manually repair registration or use a recovered database as a production service without separate approval.

Removal and rollback require exact registered identity and explicit operator confirmation. Inspect a read-only preview first. Preserve unrecognized owner files; do not remove another installation or manually clear a safety refusal.

## Qualification limits

A private integrated Linux alpha previously passed installation/restart, encrypted backup and restore, historical upgrade/rollback, clean recovery and durable negative controls. Only release-specific evidence for the exact local-only package establishes its qualification; private development receipts are not substitutes. See the release-specific checks before using this package. Mac, Linux arm64, Windows, general provider integration and real-world agent enrollment are not qualified.
