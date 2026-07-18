-- The image platform can be started before New API has been configured.  Keep
-- that bootstrap state separate from normal user sessions and app settings so
-- a partially configured deployment cannot accidentally serve SSO traffic.

CREATE TABLE integration_control (
	singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
	lifecycle text NOT NULL DEFAULT 'unconfigured'
		CHECK (lifecycle IN ('unconfigured', 'paired')),
	current_revision bigint CHECK (current_revision > 0),
	candidate_phase text NOT NULL DEFAULT 'none'
		CHECK (candidate_phase IN ('none', 'draft', 'probing', 'prepared', 'committing', 'awaiting_ack', 'failed')),
	availability text NOT NULL DEFAULT 'unknown'
		CHECK (availability IN ('unknown', 'available', 'unavailable')),
	availability_epoch bigint NOT NULL DEFAULT 0 CHECK (availability_epoch >= 0),
	generation_service_paused boolean NOT NULL DEFAULT true,
	current_candidate_version bigint NOT NULL DEFAULT 0 CHECK (current_candidate_version >= 0),
	commit_decision_revision bigint CHECK (commit_decision_revision > 0),
	initialization_epoch bigint NOT NULL DEFAULT 0 CHECK (initialization_epoch >= 0),
	initialization_closed_at timestamptz,
	break_glass_phase text NOT NULL DEFAULT 'inactive'
		CHECK (break_glass_phase IN ('inactive', 'issued', 'authenticated', 'consumed', 'expired')),
	installation_id uuid NOT NULL DEFAULT gen_random_uuid(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	CHECK ((lifecycle = 'unconfigured' AND current_revision IS NULL) OR (lifecycle = 'paired' AND current_revision IS NOT NULL)),
	CHECK (commit_decision_revision IS NULL OR initialization_closed_at IS NOT NULL)
);

INSERT INTO integration_control (singleton, generation_service_paused)
SELECT true,
	COALESCE(
		(SELECT (value #>> '{}')::boolean FROM app_settings WHERE key = 'generation_service_paused'),
		true
	)
ON CONFLICT (singleton) DO NOTHING;

-- These rows are drafts until a cross-service promotion reaches ACK.  All
-- application-level URL validation happens before insertion; the database
-- still keeps the three addresses atomic and versioned.
CREATE TABLE integration_address_candidates (
	version bigint PRIMARY KEY CHECK (version > 0),
	public_url text NOT NULL CHECK (char_length(public_url) BETWEEN 1 AND 2048),
	web_url text NOT NULL CHECK (char_length(web_url) BETWEEN 1 AND 2048),
	worker_url text NOT NULL CHECK (char_length(worker_url) BETWEEN 1 AND 2048),
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now()
);

-- Preserve an earlier two-address deployment as an untrusted draft.  It must
-- still pass probes and promotion before becoming current; no upgrade can
-- manufacture an ACK receipt for legacy configuration.
INSERT INTO integration_address_candidates (version, public_url, web_url, worker_url)
SELECT 1, public_setting.value #>> '{}', internal_setting.value #>> '{}', internal_setting.value #>> '{}'
FROM app_settings AS public_setting
JOIN app_settings AS internal_setting ON internal_setting.key = 'new_api_internal_url'
WHERE public_setting.key = 'new_api_public_url'
	AND jsonb_typeof(public_setting.value) = 'string'
	AND jsonb_typeof(internal_setting.value) = 'string'
	AND char_length(public_setting.value #>> '{}') BETWEEN 1 AND 2048
	AND char_length(internal_setting.value #>> '{}') BETWEEN 1 AND 2048
ON CONFLICT (version) DO NOTHING;

UPDATE integration_control
SET current_candidate_version = 1, candidate_phase = 'draft'
WHERE singleton = true
	AND EXISTS (SELECT 1 FROM integration_address_candidates WHERE version = 1);

CREATE TABLE integration_revisions (
	revision bigint PRIMARY KEY CHECK (revision > 0),
	promotion_id uuid NOT NULL UNIQUE,
	expected_current_revision bigint CHECK (expected_current_revision > 0),
	local_candidate_version bigint NOT NULL REFERENCES integration_address_candidates(version) ON DELETE RESTRICT,
	remote_offer_id uuid UNIQUE,
	new_api_installation_id uuid NOT NULL,
	new_api_candidate_version bigint NOT NULL CHECK (new_api_candidate_version > 0),
	svelte_public_url text NOT NULL CHECK (char_length(svelte_public_url) BETWEEN 1 AND 2048),
	public_url text NOT NULL CHECK (char_length(public_url) BETWEEN 1 AND 2048),
	web_url text NOT NULL CHECK (char_length(web_url) BETWEEN 1 AND 2048),
	worker_url text NOT NULL CHECK (char_length(worker_url) BETWEEN 1 AND 2048),
	candidate_digest bytea NOT NULL CHECK (octet_length(candidate_digest) = 32),
	promotion_nonce bytea NOT NULL CHECK (octet_length(promotion_nonce) = 32),
	web_key_fingerprint bytea NOT NULL CHECK (octet_length(web_key_fingerprint) = 32),
	worker_key_fingerprint bytea NOT NULL CHECK (octet_length(worker_key_fingerprint) = 32),
	phase text NOT NULL CHECK (
		phase IN ('draft', 'probing', 'prepared', 'commit_decided', 'committed', 'acked', 'failed', 'expired')
	),
	prepare_receipt jsonb CHECK (prepare_receipt IS NULL OR jsonb_typeof(prepare_receipt) = 'object'),
	commit_receipt jsonb CHECK (commit_receipt IS NULL OR jsonb_typeof(commit_receipt) = 'object'),
	ack_receipt jsonb CHECK (ack_receipt IS NULL OR jsonb_typeof(ack_receipt) = 'object'),
	commit_decided_at timestamptz,
	expires_at timestamptz NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	CHECK (expires_at > created_at),
	CHECK (phase NOT IN ('commit_decided', 'committed', 'acked') OR commit_decided_at IS NOT NULL),
	CHECK (phase NOT IN ('prepared', 'commit_decided', 'committed', 'acked') OR prepare_receipt IS NOT NULL),
	CHECK (phase NOT IN ('committed', 'acked') OR commit_receipt IS NOT NULL),
	CHECK (phase <> 'acked' OR ack_receipt IS NOT NULL),
	CHECK (web_key_fingerprint <> worker_key_fingerprint)
);

CREATE UNIQUE INDEX integration_revisions_one_pending_idx
	ON integration_revisions ((true))
	WHERE phase IN ('draft', 'probing', 'prepared', 'commit_decided', 'committed');

CREATE VIEW current_integration_configuration AS
SELECT control.current_revision AS revision,
	control.availability,
	control.availability_epoch,
	control.generation_service_paused,
	revision.public_url,
	revision.web_url,
	revision.worker_url,
	revision.svelte_public_url,
	revision.web_key_fingerprint,
	revision.worker_key_fingerprint
FROM integration_control AS control
JOIN integration_revisions AS revision ON revision.revision = control.current_revision
WHERE control.singleton = true
	AND control.lifecycle = 'paired'
	AND revision.phase = 'acked';

CREATE TABLE integration_remote_offers (
	offer_id uuid PRIMARY KEY,
	new_api_installation_id uuid NOT NULL,
	new_api_candidate_version bigint NOT NULL CHECK (new_api_candidate_version > 0),
	expected_current_revision bigint CHECK (expected_current_revision > 0),
	svelte_public_url text NOT NULL CHECK (char_length(svelte_public_url) BETWEEN 1 AND 2048),
	web_key_fingerprint bytea NOT NULL CHECK (octet_length(web_key_fingerprint) = 32),
	worker_key_fingerprint bytea NOT NULL CHECK (octet_length(worker_key_fingerprint) = 32),
	manifest_digest bytea NOT NULL CHECK (octet_length(manifest_digest) = 32),
	phase text NOT NULL DEFAULT 'received'
		CHECK (phase IN ('received', 'consumed', 'superseded', 'expired')),
	expires_at timestamptz NOT NULL,
	received_at timestamptz NOT NULL DEFAULT now(),
	CHECK (expires_at > received_at),
	CHECK (web_key_fingerprint <> worker_key_fingerprint),
	UNIQUE (new_api_installation_id, new_api_candidate_version)
);

ALTER TABLE integration_revisions
	ADD CONSTRAINT integration_revisions_remote_offer_fk
	FOREIGN KEY (remote_offer_id) REFERENCES integration_remote_offers(offer_id) ON DELETE RESTRICT;

CREATE TABLE integration_probe_requests (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	revision bigint NOT NULL REFERENCES integration_revisions(revision) ON DELETE RESTRICT,
	kind text NOT NULL CHECK (kind IN ('public', 'web', 'worker')),
	state text NOT NULL DEFAULT 'pending'
		CHECK (state IN ('pending', 'leased', 'succeeded', 'failed', 'expired')),
	candidate_digest bytea NOT NULL CHECK (octet_length(candidate_digest) = 32),
	lease_owner text CHECK (lease_owner IS NULL OR char_length(lease_owner) BETWEEN 1 AND 255),
	lease_expires_at timestamptz,
	result_code text CHECK (result_code IS NULL OR char_length(result_code) BETWEEN 1 AND 128),
	finished_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now(),
	CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
	CHECK (state <> 'leased' OR lease_owner IS NOT NULL),
	CHECK (state NOT IN ('succeeded', 'failed', 'expired') OR finished_at IS NOT NULL),
	UNIQUE (revision, kind)
);

CREATE INDEX integration_probe_lease_idx
	ON integration_probe_requests (lease_expires_at, id)
	WHERE state = 'leased';

CREATE TABLE integration_secret_state (
	singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
	web_key_fingerprint bytea CHECK (web_key_fingerprint IS NULL OR octet_length(web_key_fingerprint) = 32),
	worker_key_fingerprint bytea CHECK (worker_key_fingerprint IS NULL OR octet_length(worker_key_fingerprint) = 32),
	pairing_state text NOT NULL DEFAULT 'unverified'
		CHECK (pairing_state IN ('unverified', 'available', 'viewed', 'sealed')),
	updated_at timestamptz NOT NULL DEFAULT now(),
	CHECK (
		(web_key_fingerprint IS NULL AND worker_key_fingerprint IS NULL)
		OR (
			web_key_fingerprint IS NOT NULL
			AND worker_key_fingerprint IS NOT NULL
			AND web_key_fingerprint <> worker_key_fingerprint
		)
	)
);

INSERT INTO integration_secret_state (singleton) VALUES (true);

CREATE TABLE queue_wakeup_outbox (
	availability_epoch bigint PRIMARY KEY CHECK (availability_epoch > 0),
	state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'completed')),
	lease_owner text CHECK (lease_owner IS NULL OR char_length(lease_owner) BETWEEN 1 AND 255),
	lease_expires_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now(),
	completed_at timestamptz,
	CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
	CHECK (state <> 'leased' OR lease_owner IS NOT NULL),
	CHECK (state <> 'completed' OR completed_at IS NOT NULL)
);

CREATE TABLE model_catalog_state (
	singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
	catalog_version bigint NOT NULL DEFAULT 0 CHECK (catalog_version >= 0),
	enabled_model_count integer NOT NULL DEFAULT 0 CHECK (enabled_model_count >= 0),
	updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO model_catalog_state (singleton, enabled_model_count)
SELECT true, count(*)::integer FROM model_capabilities WHERE enabled = true;

CREATE TABLE model_readiness_outbox (
	event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	integration_revision bigint NOT NULL CHECK (integration_revision > 0),
	catalog_version bigint NOT NULL CHECK (catalog_version >= 0),
	enabled_model_count integer NOT NULL CHECK (enabled_model_count >= 0),
	ready boolean NOT NULL,
	valid_until timestamptz NOT NULL,
	state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'delivered', 'failed')),
	attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
	next_attempt_at timestamptz NOT NULL DEFAULT now(),
	lease_owner text CHECK (lease_owner IS NULL OR char_length(lease_owner) BETWEEN 1 AND 255),
	lease_expires_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now(),
	delivered_at timestamptz,
	CHECK (ready = (enabled_model_count > 0)),
	CHECK (valid_until > created_at),
	CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
	UNIQUE (integration_revision, catalog_version, valid_until)
);

CREATE INDEX model_readiness_delivery_idx
	ON model_readiness_outbox (next_attempt_at, event_id)
	WHERE state IN ('pending', 'failed');

CREATE TABLE model_sync_previews (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	actor_user_id uuid NOT NULL REFERENCES user_profiles(id) ON DELETE RESTRICT,
	token_id bigint NOT NULL CHECK (token_id > 0),
	base_catalog_version bigint NOT NULL CHECK (base_catalog_version >= 0),
	source_model_ids jsonb NOT NULL CHECK (jsonb_typeof(source_model_ids) = 'array'),
	source_digest bytea NOT NULL CHECK (octet_length(source_digest) = 32),
	idempotency_key uuid NOT NULL,
	state text NOT NULL DEFAULT 'ready'
		CHECK (state IN ('ready', 'applied', 'expired', 'superseded')),
	expires_at timestamptz NOT NULL,
	applied_catalog_version bigint CHECK (applied_catalog_version IS NULL OR applied_catalog_version >= 0),
	created_at timestamptz NOT NULL DEFAULT now(),
	CHECK (expires_at > created_at),
	CHECK ((state = 'applied') = (applied_catalog_version IS NOT NULL)),
	UNIQUE (actor_user_id, idempotency_key)
);

ALTER TABLE image_jobs
	ADD COLUMN deferred_reason text
		CHECK (deferred_reason IS NULL OR deferred_reason IN ('integration_unavailable'));

ALTER TABLE job_attempts
	ADD COLUMN integration_revision bigint CHECK (integration_revision IS NULL OR integration_revision > 0),
	ADD COLUMN availability_epoch bigint CHECK (availability_epoch IS NULL OR availability_epoch >= 0),
	ADD COLUMN retry_budget_consumed boolean NOT NULL DEFAULT true,
	ADD CONSTRAINT job_attempts_integration_fence_pair
	CHECK ((integration_revision IS NULL) = (availability_epoch IS NULL)),
	ADD CONSTRAINT job_attempts_retry_budget_dispatch_fence
	CHECK (retry_budget_consumed OR request_dispatched_at IS NULL);

-- attempt_number is an audit sequence, while image_jobs.attempt_count tracks
-- only attempts that actually consumed the three-attempt business budget.
ALTER TABLE job_attempts
	DROP CONSTRAINT job_attempts_supported_number;

CREATE TABLE initialization_credentials (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	epoch bigint NOT NULL UNIQUE CHECK (epoch > 0),
	token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
	issued_at timestamptz NOT NULL DEFAULT now(),
	expires_at timestamptz NOT NULL,
	consumed_at timestamptz,
	revoked_at timestamptz,
	pairing_bundle_viewed_at timestamptz,
	CHECK (expires_at > issued_at),
	CHECK (consumed_at IS NULL OR consumed_at >= issued_at),
	CHECK (revoked_at IS NULL OR revoked_at >= issued_at)
);

CREATE TABLE setup_sessions (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	credential_id uuid NOT NULL REFERENCES initialization_credentials(id) ON DELETE RESTRICT,
	token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
	csrf_hash bytea NOT NULL CHECK (octet_length(csrf_hash) = 32),
	created_at timestamptz NOT NULL DEFAULT now(),
	expires_at timestamptz NOT NULL,
	revoked_at timestamptz,
	CHECK (expires_at > created_at)
);

CREATE INDEX setup_sessions_active_idx
	ON setup_sessions (expires_at)
	WHERE revoked_at IS NULL;

CREATE TABLE recovery_credentials (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	epoch bigint NOT NULL UNIQUE CHECK (epoch > 0),
	token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
	issued_at timestamptz NOT NULL DEFAULT now(),
	expires_at timestamptz NOT NULL,
	consumed_at timestamptz,
	superseded_at timestamptz,
	CHECK (expires_at > issued_at),
	CHECK (consumed_at IS NULL OR consumed_at >= issued_at),
	CHECK (superseded_at IS NULL OR superseded_at >= issued_at)
);

CREATE TABLE recovery_sessions (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	credential_id uuid NOT NULL REFERENCES recovery_credentials(id) ON DELETE RESTRICT,
	token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
	csrf_hash bytea NOT NULL CHECK (octet_length(csrf_hash) = 32),
	created_at timestamptz NOT NULL DEFAULT now(),
	expires_at timestamptz NOT NULL,
	revoked_at timestamptz,
	CHECK (expires_at > created_at)
);

CREATE INDEX recovery_sessions_active_idx
	ON recovery_sessions (expires_at)
	WHERE revoked_at IS NULL;

CREATE OR REPLACE FUNCTION integration_control_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
	NEW.updated_at = now();
	RETURN NEW;
END;
$$;

CREATE TRIGGER integration_control_updated_at_trigger
BEFORE UPDATE ON integration_control
FOR EACH ROW EXECUTE FUNCTION integration_control_updated_at();

CREATE TRIGGER integration_address_candidates_updated_at_trigger
BEFORE UPDATE ON integration_address_candidates
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER integration_revisions_updated_at_trigger
BEFORE UPDATE ON integration_revisions
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER integration_secret_state_updated_at_trigger
BEFORE UPDATE ON integration_secret_state
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE OR REPLACE FUNCTION sync_generation_pause_from_app_setting()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
	IF NEW.key = 'generation_service_paused' AND jsonb_typeof(NEW.value) = 'boolean' THEN
		UPDATE integration_control
		SET generation_service_paused = (NEW.value #>> '{}')::boolean
		WHERE singleton = true
			AND generation_service_paused IS DISTINCT FROM (NEW.value #>> '{}')::boolean;
	END IF;
	RETURN NEW;
END;
$$;

CREATE TRIGGER app_settings_generation_pause_sync_trigger
AFTER INSERT OR UPDATE OF value ON app_settings
FOR EACH ROW EXECUTE FUNCTION sync_generation_pause_from_app_setting();

CREATE OR REPLACE FUNCTION sync_generation_pause_to_app_setting()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
	IF NEW.generation_service_paused IS DISTINCT FROM OLD.generation_service_paused THEN
		UPDATE app_settings
		SET value = to_jsonb(NEW.generation_service_paused)
		WHERE key = 'generation_service_paused'
			AND value IS DISTINCT FROM to_jsonb(NEW.generation_service_paused);
	END IF;
	RETURN NEW;
END;
$$;

CREATE TRIGGER integration_generation_pause_sync_trigger
AFTER UPDATE OF generation_service_paused ON integration_control
FOR EACH ROW EXECUTE FUNCTION sync_generation_pause_to_app_setting();

CREATE OR REPLACE FUNCTION advance_model_catalog_state()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
	next_version bigint;
	next_enabled_count integer;
	active_revision bigint;
BEGIN
	SELECT count(*)::integer INTO next_enabled_count FROM model_capabilities WHERE enabled = true;
	UPDATE model_catalog_state
	SET catalog_version = catalog_version + 1,
		enabled_model_count = next_enabled_count,
		updated_at = clock_timestamp()
	WHERE singleton = true
	RETURNING catalog_version INTO next_version;

	SELECT current_revision INTO active_revision
	FROM integration_control
	WHERE singleton = true AND lifecycle = 'paired';

	IF active_revision IS NOT NULL THEN
		INSERT INTO model_readiness_outbox
		 (integration_revision, catalog_version, enabled_model_count, ready, valid_until)
		VALUES (
			active_revision,
			next_version,
			next_enabled_count,
			next_enabled_count > 0,
			clock_timestamp() + interval '10 minutes'
		);
	END IF;
	RETURN NULL;
END;
$$;

CREATE TRIGGER model_capabilities_catalog_sync_trigger
AFTER INSERT OR UPDATE OR DELETE ON model_capabilities
FOR EACH STATEMENT EXECUTE FUNCTION advance_model_catalog_state();

ALTER TABLE audit_logs
	DROP CONSTRAINT IF EXISTS audit_logs_target_type_check;

ALTER TABLE audit_logs
	ADD CONSTRAINT audit_logs_target_type_check
	CHECK (target_type IN ('setting', 'user', 'job', 'image', 'integration'));
