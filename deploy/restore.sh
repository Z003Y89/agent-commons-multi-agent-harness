#!/bin/bash
# Restore only into an independently provisioned empty LOOPBACK rehearsal database, never live service.
set -euo pipefail
umask 077
: "${PGHOST:?explicit isolated host required}" "${PGPORT:?explicit isolated port required}" "${PGDATABASE:?explicit restore DB required}" "${PGUSER:?operator identity required}" "${PGPASSFILE:?private pgpass required}" "${AC_RESTORE_CONFIRM:?exact restore DB confirmation required}" "${AC_RESTORE_AGE_IDENTITY:?authorized key file required}" "${AC_RESTORE_EXPECTED_SHA256:?independently stored authenticated backup digest required}"
[[ "$PGHOST" == 127.0.0.1 || "$PGHOST" == ::1 ]] || { echo 'restore loopback only' >&2; exit 64; }
[[ "$PGDATABASE" =~ ^agent_commons_restore_[a-z0-9_]+$ && "$AC_RESTORE_CONFIRM" == "$PGDATABASE" && "$PGUSER" == ac_admin && -f "$PGPASSFILE" && -f "$AC_RESTORE_AGE_IDENTITY" ]] || { echo 'restore isolated DB/identity refused' >&2; exit 64; }
[[ $# == 1 && "$1" == /*.dump.age && -f "$1" && -f "$1.sha256" ]] || { echo 'existing encrypted backup and checksum required' >&2; exit 64; }
archive=$1
[[ "$AC_RESTORE_EXPECTED_SHA256" =~ ^[0-9a-f]{64}$ ]] || exit 64
command -v age >/dev/null; command -v pg_restore >/dev/null; command -v shasum >/dev/null
[[ $(shasum -a 256 "$archive" | awk '{print $1}') == "$AC_RESTORE_EXPECTED_SHA256" && $(awk 'NR==1 {print $1}' "$archive.sha256") == "$AC_RESTORE_EXPECTED_SHA256" ]] || { echo 'encrypted backup hash mismatch' >&2; exit 65; }
# The explicit target is required to be empty and a distinct database; roles already set up by isolated operator.
[[ $(psql -X -At --set=ON_ERROR_STOP=1 -c "SELECT current_database() || ':' || current_user") == "$PGDATABASE:ac_admin" ]] || exit 65
[[ $(psql -X -At --set=ON_ERROR_STOP=1 -c "SELECT count(*) FROM pg_namespace WHERE nspname IN ('commons','ac_deploy')") == 0 ]] || { echo 'restore target not empty' >&2; exit 65; }
[[ $(psql -X -At --set=ON_ERROR_STOP=1 -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_%'") == 0 ]] || exit 65
# Fully authenticate the ciphertext before DB writes. No plain dump on disk.
age -d -i "$AC_RESTORE_AGE_IDENTITY" "$archive" >/dev/null
[[ $(shasum -a 256 "$archive" | awk '{print $1}') == "$AC_RESTORE_EXPECTED_SHA256" && $(awk 'NR==1 {print $1}' "$archive.sha256") == "$AC_RESTORE_EXPECTED_SHA256" ]] || exit 65
age -d -i "$AC_RESTORE_AGE_IDENTITY" "$archive" | pg_restore --exit-on-error --single-transaction --no-password --dbname="$PGDATABASE"
# Restored credentials must never become valid again. Still isolated, do not start an application from this script.
psql -X --set=ON_ERROR_STOP=1 --single-transaction --quiet <<'SQL'
UPDATE commons.session_grant SET revoked=true;
SELECT count(*) AS workspaces FROM commons.workspace_clock;
SELECT count(*) AS tasks FROM commons.task;
SELECT count(*) AS events FROM commons.ledger_event;
SQL
printf '%s\n' 'isolated restored database only; all sessions revoked; reconcile claims, deletion instructions and provider state before any promotion'
