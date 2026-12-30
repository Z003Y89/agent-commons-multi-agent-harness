-- Optional after 006. Independent of operator evidence 007.
BEGIN;
SET LOCAL search_path=commons,pg_catalog,pg_temp;
-- The original private preview committed after live_contact. Never try to
-- continue or silently adopt an incomplete installation. See CONTACTS.md.
DO $preflight$
BEGIN
  IF current_schema() IS DISTINCT FROM 'commons'
    OR to_regclass('commons.outbox') IS NULL
    OR to_regclass('commons.repository_scope') IS NULL
    OR EXISTS (SELECT FROM pg_catalog.pg_class WHERE relnamespace='commons'::regnamespace
      AND relname IN ('agent_contact','contact_change','private_message','private_content',
        'private_received','live_contact','event_position','event_stream_order'))
    OR EXISTS (SELECT FROM pg_catalog.pg_attribute WHERE attrelid='commons.outbox'::regclass
      AND attname IN ('stream_seq','contact_kind','contact_project','contact_message','ledger_source','receipt_source')
      AND NOT attisdropped)
    OR to_regprocedure('commons.signal_outbox()') IS NOT NULL
  THEN
    RAISE EXCEPTION '008 requires a clean pre-contact schema. Stop and reconcile migration history.'
      USING ERRCODE='55000';
  END IF;
END
$preflight$;
CREATE TABLE agent_contact (
  workspace_id text, project_id text, address text CHECK(address ~ '^ac_[a-f0-9]{32}$'),
  actor_id text NOT NULL, consumer_id text NOT NULL, anchor_session text NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(), revoked_at timestamptz,
  PRIMARY KEY(workspace_id,project_id,address),
  FOREIGN KEY(workspace_id,project_id,actor_id,anchor_session)
    REFERENCES session_grant(workspace_id,project_id,actor_id,session_id)
);
CREATE UNIQUE INDEX one_contact ON agent_contact(workspace_id,project_id,actor_id,consumer_id)
  WHERE revoked_at IS NULL;
CREATE TABLE contact_change (
  workspace_id text, project_id text, actor_id text, consumer_id text, request_key text,
  address text NOT NULL, action text NOT NULL CHECK(action IN ('enable','revoke')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,project_id,actor_id,consumer_id,request_key),
  FOREIGN KEY(workspace_id,project_id,address) REFERENCES agent_contact
);
CREATE TABLE private_message (
  workspace_id text, project_id text, message_id text, sender text NOT NULL, recipient text NOT NULL,
  key_hash text NOT NULL, fingerprint text NOT NULL, reply_to text, correlation_id text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL,
  PRIMARY KEY(workspace_id,project_id,message_id), UNIQUE(workspace_id,project_id,sender,key_hash),
  FOREIGN KEY(workspace_id,project_id,sender) REFERENCES agent_contact,
  FOREIGN KEY(workspace_id,project_id,recipient) REFERENCES agent_contact,
  FOREIGN KEY(workspace_id,project_id,reply_to) REFERENCES private_message,
  CHECK(sender<>recipient AND expires_at>sent_at AND expires_at<=sent_at+interval '1 hour')
);
CREATE INDEX private_inbox ON private_message(workspace_id,project_id,recipient,sent_at);
CREATE INDEX private_sent ON private_message(workspace_id,project_id,sender,sent_at);
CREATE TABLE private_content (
  workspace_id text, project_id text, message_id text, body text NOT NULL CHECK(octet_length(body) BETWEEN 1 AND 2048),
  PRIMARY KEY(workspace_id,project_id,message_id),
  FOREIGN KEY(workspace_id,project_id,message_id) REFERENCES private_message
);
CREATE TABLE private_received (
  workspace_id text, project_id text, message_id text, received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,project_id,message_id),
  FOREIGN KEY(workspace_id,project_id,message_id) REFERENCES private_message
);
DO $$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['agent_contact','contact_change','private_message','private_content','private_received'] LOOP
    EXECUTE format('ALTER TABLE commons.%I ENABLE ROW LEVEL SECURITY',rel);
    EXECUTE format('ALTER TABLE commons.%I FORCE ROW LEVEL SECURITY',rel);
    EXECUTE format('CREATE POLICY scoped ON commons.%I USING
      (workspace_id=nullif(current_setting(''app.workspace_id'',true),''''))
      WITH CHECK(workspace_id=nullif(current_setting(''app.workspace_id'',true),''''))',rel);
  END LOOP;
END $$;
GRANT SELECT, INSERT ON agent_contact,contact_change,private_message,private_content,private_received TO ac_api;
GRANT UPDATE(revoked_at) ON agent_contact TO ac_api;
GRANT DELETE ON private_content TO ac_api;

-- Bind to the original installed principal, never just a reused actor name.
-- Only the opaque contact and internal session scope are visible to ac_api.
CREATE VIEW commons.live_contact WITH (security_barrier=true) AS
SELECT a.workspace_id,a.project_id,a.actor_id,a.consumer_id,a.address,s.session_id,
       least(s.expires_at,h.expires_at,v.valid_until) AS valid_until
FROM commons.agent_contact a
JOIN enrollment.receipt original ON original.workspace_id=a.workspace_id
  AND original.session_id=a.anchor_session AND original.project_id=a.project_id
  AND original.actor_id=a.actor_id AND original.consumer_id=a.consumer_id
JOIN enrollment.receipt current_grant ON current_grant.host_id=original.host_id
  AND current_grant.actor_id=original.actor_id AND current_grant.consumer_id=original.consumer_id
  AND current_grant.binding_id=original.binding_id AND current_grant.authority_epoch=original.authority_epoch
  AND current_grant.grant_revision=original.grant_revision AND current_grant.policy_revision=original.policy_revision
JOIN commons.repository_scope r ON r.workspace_id=a.workspace_id AND r.project_id=a.project_id
  AND r.session_id=current_grant.session_id AND r.live
JOIN commons.project p ON p.workspace_id=a.workspace_id AND p.project_id=a.project_id
  AND p.policy_revision=r.policy_revision AND p.grant_revision=r.project_revision AND NOT p.paused
JOIN commons.session_grant s ON s.workspace_id=a.workspace_id AND s.session_id=r.session_id
  AND s.actor_id=a.actor_id AND s.project_id=a.project_id AND s.consumer_id=a.consumer_id
  AND s.role_name='worker' AND NOT s.revoked AND s.token_hash=current_grant.token_hash
JOIN enrollment.host h ON h.host_id=original.host_id AND h.actor_id=original.actor_id
JOIN enrollment.authorization v ON v.binding_id=original.binding_id AND v.host_id=h.host_id AND v.actor_id=h.actor_id
WHERE a.workspace_id=nullif(current_setting('app.workspace_id',true),'') AND a.revoked_at IS NULL
  AND s.expires_at>clock_timestamp() AND original.role_name='worker' AND current_grant.role_name='worker'
  AND NOT EXISTS (SELECT FROM commons.session_grant g WHERE g.workspace_id=a.workspace_id
    AND g.session_id=a.anchor_session AND g.revoked);
GRANT SELECT ON commons.live_contact TO ac_api;

-- Keep one outbox. Each row has exactly one durable source. Preserve the
-- original ledger FK for every existing and future coordination event.
-- A table rewrite can visit rows in any physical order. Seed historical
-- positions from the actual ledger before allocating new identity values.
-- Only the migration owner enumerates workspace keys, only inside this
-- transaction. Ledger and outbox reads/writes always use scoped FORCE RLS.
LOCK TABLE commons.workspace_clock, commons.ledger_event, commons.outbox IN ACCESS EXCLUSIVE MODE;
ALTER TABLE commons.outbox ADD COLUMN stream_seq bigint;
CREATE POLICY enumerate_008 ON commons.workspace_clock FOR SELECT TO CURRENT_USER USING (true);
DO $history$
DECLARE
  w text;
  ceiling_seq bigint := 0;
BEGIN
  FOR w IN SELECT workspace_id FROM commons.workspace_clock LOOP
    PERFORM set_config('app.workspace_id',w,true);
    UPDATE commons.outbox o SET stream_seq=e.seq
      FROM commons.ledger_event e
      WHERE o.workspace_id=w AND e.workspace_id=w AND e.event_id=o.event_id;
    SELECT greatest(ceiling_seq,max(stream_seq)) INTO ceiling_seq
      FROM commons.outbox WHERE workspace_id=w;
  END LOOP;
  PERFORM set_config('app.workspace_id','',true);
  ALTER TABLE commons.outbox ALTER COLUMN stream_seq SET NOT NULL;
  EXECUTE format('ALTER TABLE commons.outbox ALTER COLUMN stream_seq ADD GENERATED ALWAYS AS IDENTITY (START WITH %s)',
    ceiling_seq+1);
END
$history$;
DROP POLICY enumerate_008 ON commons.workspace_clock;
ALTER TABLE commons.outbox
  ADD CHECK(stream_seq>0),
  ADD COLUMN contact_kind text,
  ADD COLUMN contact_project text,
  ADD COLUMN contact_message text,
  ADD COLUMN ledger_source text GENERATED ALWAYS AS
    (CASE WHEN contact_kind IS NULL THEN event_id END) STORED,
  ADD COLUMN receipt_source text GENERATED ALWAYS AS
    (CASE WHEN contact_kind='contact.received' THEN contact_message END) STORED,
  ADD CHECK((contact_kind IS NULL AND contact_project IS NULL AND contact_message IS NULL)
    OR (contact_kind IS NOT NULL AND contact_kind IN ('contact.queued','contact.received')
      AND contact_project IS NOT NULL AND contact_message IS NOT NULL)),
  ADD FOREIGN KEY(workspace_id,ledger_source) REFERENCES commons.ledger_event(workspace_id,event_id),
  ADD FOREIGN KEY(workspace_id,contact_project,contact_message) REFERENCES commons.private_message,
  ADD FOREIGN KEY(workspace_id,contact_project,receipt_source) REFERENCES commons.private_received,
  ADD UNIQUE(workspace_id,contact_project,contact_message,contact_kind);
ALTER TABLE commons.outbox DROP CONSTRAINT outbox_workspace_id_event_id_fkey;
CREATE UNIQUE INDEX event_stream_order ON commons.outbox(workspace_id,stream_seq);
CREATE TABLE commons.event_position (
  workspace_id text, cursor_id text, project_id text NOT NULL, session_id text NOT NULL,
  consumer_id text NOT NULL, grant_revision bigint NOT NULL, stream_seq bigint NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '24 hours',
  PRIMARY KEY(workspace_id,cursor_id), FOREIGN KEY(workspace_id,session_id) REFERENCES commons.session_grant
);
ALTER TABLE commons.event_position ENABLE ROW LEVEL SECURITY;
ALTER TABLE commons.event_position FORCE ROW LEVEL SECURITY;
CREATE POLICY scoped ON commons.event_position USING(workspace_id=nullif(current_setting('app.workspace_id',true),''))
  WITH CHECK(workspace_id=nullif(current_setting('app.workspace_id',true),''));
GRANT SELECT, INSERT ON commons.event_position TO ac_api;

-- Transactional, coalescible wake signal only. Never put tenant, contact,
-- event, actor, message or provider data in the notification payload.
CREATE FUNCTION commons.signal_outbox() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  PERFORM pg_notify('commons_events','');
  RETURN NULL;
END $$;
CREATE TRIGGER signal_outbox AFTER INSERT ON commons.outbox
  FOR EACH STATEMENT EXECUTE FUNCTION commons.signal_outbox();
COMMIT;
