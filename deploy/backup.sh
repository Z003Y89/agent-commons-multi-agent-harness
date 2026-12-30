#!/bin/bash
# Encrypted logical backup. Operator credentials only, never ac_api. No plaintext temporary dump.
set -euo pipefail
umask 077
: "${PGHOST:?explicit dedicated DB host required}" "${PGPORT:?explicit port required}" "${PGDATABASE:?explicit DB required}" "${PGUSER:?operator identity required}" "${PGPASSFILE:?private pgpass file required}" "${AC_BACKUP_AGE_RECIPIENT:?age recipient required}"
[[ "$PGDATABASE" == agent_commons && "$PGUSER" == ac_admin && -f "$PGPASSFILE" ]] || { echo 'dedicated DB/backup operator required' >&2; exit 64; }
case "$PGHOST" in 127.0.0.1|::1) ;; *) [[ ${PGSSLMODE:-} == verify-full && -f ${PGSSLROOTCERT:-/nonexistent} ]] || { echo 'verified remote TLS required' >&2; exit 64; };; esac
[[ $# == 1 && "$1" == /*.dump.age && ! -e "$1" && ! -e "$1.sha256" ]] || { echo 'new absolute .dump.age output required' >&2; exit 64; }
command -v age >/dev/null; command -v pg_dump >/dev/null; command -v shasum >/dev/null
out=$1; tmp=$(mktemp "${out}.tmp.XXXXXX"); sumtmp=$(mktemp "${out}.sha.tmp.XXXXXX")
trap 'rm -f -- "$tmp" "$sumtmp"' EXIT
# Refuse to silently launch a backup against a different database or role, even if environment misconfigured.
[[ $(psql -X -At --set=ON_ERROR_STOP=1 -c "SELECT current_database() || ':' || current_user") == agent_commons:ac_admin ]] || exit 65
pgversion=$(psql -X -At --set=ON_ERROR_STOP=1 -c "SHOW server_version_num")
[[ $pgversion =~ ^[0-9]+$ && $pgversion -ge 160016 && $pgversion -lt 170000 ]] || { echo 'unexpected DB version' >&2; exit 65; }
pg_dump --format=custom --no-password --lock-wait-timeout=5000 | age -r "$AC_BACKUP_AGE_RECIPIENT" > "$tmp"
[[ -s "$tmp" ]] || exit 65
hash=$(shasum -a 256 "$tmp" | awk '{print $1}')
printf '%s  %s\n' "$hash" "$(basename "$out")" > "$sumtmp"
# Atomic exclusive publication (hard link within this destination filesystem), never clobber a prior backup.
ln "$tmp" "$out"; ln "$sumtmp" "$out.sha256"
printf '%s\n' 'encrypted backup written; restore drill still required'
