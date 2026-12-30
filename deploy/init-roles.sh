#!/bin/sh
# Run only against a NEW dedicated database as its explicitly authenticated bootstrap admin.
set -eu
umask 077
: "${AC_OWNER_PASSWORD_FILE:?owner password file required}" "${AC_API_PASSWORD_FILE:?api password file required}"
: "${POSTGRES_USER:=ac_admin}" "${POSTGRES_DB:=agent_commons}"
[ "$POSTGRES_USER" = ac_admin ] && [ "$POSTGRES_DB" = agent_commons ] || { echo 'unexpected bootstrap identity' >&2; exit 1; }
# No symlink, only exact current-UID 0600 files. BSD/GNU stat compatibility.
secret_mode() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  mode=$(stat -c '%a:%u' "$1" 2>/dev/null) || mode=$(stat -f '%Lp:%u' "$1") || return 1
  [ "$mode" = "600:$(id -u)" ]
}
secret_mode "$AC_OWNER_PASSWORD_FILE" && secret_mode "$AC_API_PASSWORD_FILE" || { echo 'role secrets require exact 0600 and current UID' >&2; exit 1; }
AC_OWNER_BOOTSTRAP_PASSWORD=$(cat "$AC_OWNER_PASSWORD_FILE")
AC_API_BOOTSTRAP_PASSWORD=$(cat "$AC_API_PASSWORD_FILE")
[ "${#AC_OWNER_BOOTSTRAP_PASSWORD}" -ge 24 ] && [ "${#AC_API_BOOTSTRAP_PASSWORD}" -ge 24 ] && [ "$AC_OWNER_BOOTSTRAP_PASSWORD" != "$AC_API_BOOTSTRAP_PASSWORD" ] || { echo 'distinct long role secrets required' >&2; exit 1; }
# Only psql reads these private process variables. Passwords never appear in argv, stdout or a tracked SQL file.
export AC_OWNER_BOOTSTRAP_PASSWORD AC_API_BOOTSTRAP_PASSWORD
psql -X --quiet --set=ON_ERROR_STOP=1 --single-transaction --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" <<'SQL'
\getenv owner_password AC_OWNER_BOOTSTRAP_PASSWORD
\getenv api_password AC_API_BOOTSTRAP_PASSWORD
SET LOCAL log_statement = 'none';
SET LOCAL log_min_error_statement = 'panic';
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname IN ('ac_owner','ac_api','ac_enroll')) OR
    EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_%') THEN
   RAISE EXCEPTION 'bootstrap requires new dedicated database and roles';
 END IF;
END $$;
CREATE ROLE ac_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD :'owner_password';
CREATE ROLE ac_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD :'api_password';
-- The enrollment migrations name this role. Enrollment is off, so nobody can log in with it.
CREATE ROLE ac_enroll NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
ALTER DATABASE agent_commons OWNER TO ac_owner;
REVOKE ALL ON DATABASE agent_commons FROM PUBLIC;
GRANT CONNECT ON DATABASE agent_commons TO ac_admin, ac_owner, ac_api;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
SQL
unset AC_OWNER_BOOTSTRAP_PASSWORD AC_API_BOOTSTRAP_PASSWORD
printf '%s\n' 'new dedicated database roles initialized'
