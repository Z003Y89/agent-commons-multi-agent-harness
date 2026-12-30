-- The hint carries no authority and cannot advance the ordered cursor.
BEGIN;
SET LOCAL search_path=commons,pg_catalog,pg_temp;
CREATE FUNCTION commons.signal_critical() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NEW.contact_kind IS NULL AND EXISTS (
    SELECT FROM commons.ledger_event e WHERE e.workspace_id=NEW.workspace_id
      AND e.event_id=NEW.event_id AND e.kind IN
        ('security.alert','security.revoked','security.scope_changed')
  ) THEN
    PERFORM pg_notify('commons_critical','');
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER critical_outbox AFTER INSERT ON commons.outbox
  FOR EACH ROW EXECUTE FUNCTION commons.signal_critical();
COMMIT;
