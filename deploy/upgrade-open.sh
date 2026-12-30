#!/bin/sh
# Opens the database to the program again, as ac_admin, after deploy/upgrade-close.sql.
#   upgraded   the upgrade is complete. AC_API_PASSWORD_FILE holds a NEW password, so an old program that still runs stays out.
#   cancelled  the upgrade did not happen. The password stays, and the old program works again.
set -eu
umask 077
outcome=${1:-}
: "${PGUSER:=ac_admin}" "${PGDATABASE:=agent_commons}"
export PGUSER PGDATABASE
[ "$#" -eq 1 ] && [ "$PGUSER" = ac_admin ] && [ "$PGDATABASE" = agent_commons ] || { echo 'Usage: upgrade-open.sh upgraded|cancelled, as ac_admin in agent_commons' >&2; exit 64; }
AC_API_NEW_PASSWORD=
case "$outcome" in
 cancelled) ;;
 upgraded)
  : "${AC_API_PASSWORD_FILE:?file with the new api password required}"
  # No symlink, only an exact current-UID 0600 file. BSD/GNU stat compatibility.
  mode=$(stat -c '%a:%u' "$AC_API_PASSWORD_FILE" 2>/dev/null) || mode=$(stat -f '%Lp:%u' "$AC_API_PASSWORD_FILE") || exit 1
  [ -f "$AC_API_PASSWORD_FILE" ] && [ ! -L "$AC_API_PASSWORD_FILE" ] && [ "$mode" = "600:$(id -u)" ] || { echo 'the password file requires exact 0600 and current UID' >&2; exit 1; }
  AC_API_NEW_PASSWORD=$(cat "$AC_API_PASSWORD_FILE")
  [ "${#AC_API_NEW_PASSWORD}" -ge 24 ] || { echo 'long password required' >&2; exit 1; }
  # PostgreSQL answers a role's password differently from a wrong one, even while its login is closed.
  answer() { PGUSER=$1 PGPASSWORD=$2 psql -X -w -c 'SELECT 1' 2>&1 </dev/null || :; }
  is_password_of() { [ "$(answer "$1" "$AC_API_NEW_PASSWORD")" != "$(answer "$1" "wrong-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')")" ]; }
  if is_password_of ac_owner || is_password_of ac_admin; then echo 'a new password is required, another role uses this one' >&2; exit 1; fi
  if is_password_of ac_api; then echo 'a new password is required, this one is in use' >&2; exit 1; fi
  ;;
 *) echo 'Usage: upgrade-open.sh upgraded|cancelled' >&2; exit 64;;
esac
# Only psql reads this private process variable. The password never appears in argv, stdout or the server log.
export AC_API_NEW_PASSWORD
psql -X --quiet --set=ON_ERROR_STOP=1 --set=outcome="$outcome" --single-transaction <<'SQL'
\getenv api_password AC_API_NEW_PASSWORD
SET LOCAL log_statement = 'none';
SET LOCAL log_min_error_statement = 'panic';
SELECT :'outcome'='upgraded' AS upgraded, set_config('ac.upgraded',(:'outcome'='upgraded')::text,true) AS setting \gset
DO $$ DECLARE upgraded boolean := current_setting('ac.upgraded')::boolean; complete boolean; BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('agent-commons-schema-migrations')) THEN RAISE EXCEPTION 'an upgrade is running'; END IF;
  -- The last migration of this release.
  SELECT EXISTS(SELECT FROM ac_deploy.migration WHERE version='011_offline_delivery') INTO complete;
  IF upgraded AND NOT complete THEN RAISE EXCEPTION 'the upgrade is not complete'; END IF;
  IF complete AND NOT upgraded THEN RAISE EXCEPTION 'the upgrade is complete, open with a new password'; END IF;
  IF (SELECT rolcanlogin FROM pg_roles WHERE rolname='ac_api') THEN RAISE EXCEPTION 'the database is not closed'; END IF;
END $$;
\if :upgraded
ALTER ROLE ac_api PASSWORD :'api_password';
\else
ALTER ROLE ac_api LOGIN;
\endif
SQL
if [ "$outcome" = upgraded ]; then
  # The check above counts only if this server tells the right password from a wrong one here. The login is still closed.
  if ! is_password_of ac_api; then echo 'this server does not check the password of ac_api on this connection, so the database stays closed. Correct pg_hba.conf, then repeat with another new password' >&2; exit 1; fi
  psql -X --quiet --set=ON_ERROR_STOP=1 -c 'ALTER ROLE ac_api LOGIN' </dev/null
fi
printf '%s\n' "database open, $outcome"
