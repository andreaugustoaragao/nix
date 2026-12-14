\set ON_ERROR_STOP on
-- Run locally with one row from Palpo on stdin. Collect existing browser
-- devices as compatibility sessions without copying or issuing access tokens.
BEGIN;
CREATE TEMP TABLE source (subject uuid, devices text[]) ON COMMIT DROP;
\copy source FROM pstdin
DO $$
DECLARE
  provider constant uuid := '019f4c60-acfb-35b6-2a46-da823545f76a';
  owner_id uuid;
  expected uuid;
  existing uuid;
  source_row source%ROWTYPE;
BEGIN
  IF inet_server_addr() IS NOT NULL THEN
    RAISE EXCEPTION 'local socket required';
  END IF;
  SELECT * INTO STRICT source_row FROM source;
  SELECT subject INTO STRICT expected FROM source WHERE subject IS NOT NULL;
  IF NOT EXISTS (SELECT FROM upstream_oauth_providers
                 WHERE upstream_oauth_provider_id = provider AND client_id = 'faragao-palpo'
                 AND issuer = 'https://auth.faragao.net/application/o/palpo/') THEN
    RAISE EXCEPTION 'missing Authentik provider';
  END IF;
  LOCK TABLE users, upstream_oauth_links IN SHARE ROW EXCLUSIVE MODE;
  SELECT user_id INTO owner_id FROM users WHERE username = 'andre';
  IF owner_id IS NOT NULL THEN
    SELECT user_id INTO STRICT existing FROM upstream_oauth_links
      WHERE upstream_oauth_provider_id = provider AND subject = expected::text;
    IF existing IS DISTINCT FROM owner_id THEN
      RAISE EXCEPTION 'conflicting owner';
    END IF;
    RETURN;
  END IF;
  IF EXISTS (SELECT FROM users) OR EXISTS (SELECT FROM upstream_oauth_links) THEN
    RAISE EXCEPTION 'refusing automatic import into nonempty MAS';
  END IF;
  owner_id := gen_random_uuid();
  INSERT INTO users (user_id, username, created_at) VALUES (owner_id, 'andre', now());
  INSERT INTO upstream_oauth_links (upstream_oauth_link_id, upstream_oauth_provider_id,
                                   user_id, subject, created_at)
    VALUES (gen_random_uuid(), provider, owner_id, expected::text, now());
  INSERT INTO compat_sessions (compat_session_id, user_id, device_id, created_at, is_synapse_admin, human_name)
    SELECT gen_random_uuid(), owner_id, id, now(), false, 'Existing Palpo device'
      FROM unnest(source_row.devices) AS id;
END $$;
COMMIT;
