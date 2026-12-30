-- Before the upgrade of an existing database, as ac_admin: closes it to the program and disconnects it.
-- No program can write from here on, wherever it still runs or is started again. deploy/upgrade-open.sh opens it.
-- Also adds the role that the enrollment migrations name. A repeat changes nothing.
DO $$ BEGIN
  IF current_user<>'ac_admin' OR current_database()<>'agent_commons' THEN RAISE EXCEPTION 'expected ac_admin in agent_commons'; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='ac_enroll') THEN
    CREATE ROLE ac_enroll NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  END IF;
  IF EXISTS (SELECT FROM pg_roles r WHERE rolname='ac_enroll' AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole
      OR rolreplication OR rolbypassrls OR EXISTS (SELECT FROM pg_auth_members m WHERE r.oid IN (m.member,m.roleid)))) THEN
    RAISE EXCEPTION 'ac_enroll exists with other rights';
  END IF;
  ALTER ROLE ac_api NOLOGIN;
END $$;
-- Only after the login is closed, so that nobody comes back.
DO $$ BEGIN
  PERFORM pg_terminate_backend(pid,10000) FROM pg_stat_activity WHERE usename='ac_api';
  PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT FROM pg_stat_activity WHERE usename='ac_api') THEN RAISE EXCEPTION 'the program is still connected, repeat this step'; END IF;
END $$;
