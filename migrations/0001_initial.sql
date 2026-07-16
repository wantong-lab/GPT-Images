CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS schema_migrations (
	version text PRIMARY KEY,
	checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
	applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
	NEW.updated_at = now();
	RETURN NEW;
END;
$$;

CREATE TABLE user_profiles (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	new_api_user_id bigint NOT NULL UNIQUE CHECK (new_api_user_id > 0),
	username text NOT NULL CHECK (char_length(username) BETWEEN 1 AND 255),
	role smallint NOT NULL CHECK (role IN (1, 10, 100)),
	status smallint NOT NULL,
	last_token_id bigint CHECK (last_token_id IS NULL OR last_token_id > 0),
	last_verified_at timestamptz NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_sessions (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
	user_id uuid NOT NULL REFERENCES user_profiles(id) ON DELETE RESTRICT,
	csrf_hash bytea NOT NULL CHECK (octet_length(csrf_hash) = 32),
	expires_at timestamptz NOT NULL,
	last_seen_at timestamptz NOT NULL,
	last_verified_at timestamptz NOT NULL,
	revoked_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app_settings (
	key text PRIMARY KEY CHECK (key IN (
		'default_quota_bytes',
		'retention_days',
		'per_user_running_limit',
		'per_user_queued_limit',
		'worker_concurrency',
		'max_outputs_per_job',
		'new_api_public_url',
		'new_api_internal_url',
		'generation_service_paused'
	)),
	value jsonb NOT NULL,
	updated_by uuid REFERENCES user_profiles(id) ON DELETE SET NULL,
	updated_at timestamptz NOT NULL DEFAULT now(),
	version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
	CHECK (
		(key = 'default_quota_bytes'
			AND jsonb_typeof(value) = 'number'
			AND (value #>> '{}')::numeric BETWEEN 0 AND 9007199254740991
			AND trunc((value #>> '{}')::numeric) = (value #>> '{}')::numeric)
		OR (key = 'retention_days'
			AND jsonb_typeof(value) = 'number'
			AND (value #>> '{}')::numeric >= 0
			AND trunc((value #>> '{}')::numeric) = (value #>> '{}')::numeric)
		OR (key IN ('per_user_running_limit', 'per_user_queued_limit')
			AND jsonb_typeof(value) = 'number'
			AND (value #>> '{}')::numeric >= 0
			AND trunc((value #>> '{}')::numeric) = (value #>> '{}')::numeric)
		OR (key = 'worker_concurrency'
			AND jsonb_typeof(value) = 'number'
			AND (value #>> '{}')::numeric >= 1
			AND trunc((value #>> '{}')::numeric) = (value #>> '{}')::numeric)
		OR (key = 'max_outputs_per_job'
			AND jsonb_typeof(value) = 'number'
			AND (value #>> '{}')::numeric BETWEEN 1 AND 32767
			AND trunc((value #>> '{}')::numeric) = (value #>> '{}')::numeric)
		OR (key IN ('new_api_public_url', 'new_api_internal_url')
			AND (value = 'null'::jsonb OR jsonb_typeof(value) = 'string'))
		OR (key = 'generation_service_paused' AND jsonb_typeof(value) = 'boolean')
	)
);

CREATE TABLE model_capabilities (
	model_id text PRIMARY KEY CHECK (char_length(model_id) BETWEEN 1 AND 255),
	enabled boolean NOT NULL DEFAULT false,
	display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 255),
	capabilities jsonb NOT NULL CHECK (jsonb_typeof(capabilities) = 'object'),
	reservation_bytes_per_output bigint NOT NULL DEFAULT 52428800 CHECK (reservation_bytes_per_output >= 0),
	updated_by uuid NOT NULL REFERENCES user_profiles(id) ON DELETE RESTRICT,
	updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_storage_quotas (
	user_id uuid PRIMARY KEY REFERENCES user_profiles(id) ON DELETE CASCADE,
	mode text NOT NULL CHECK (mode IN ('inherit', 'fixed', 'unlimited')),
	quota_bytes bigint,
	updated_by uuid REFERENCES user_profiles(id) ON DELETE SET NULL,
	updated_at timestamptz NOT NULL DEFAULT now(),
	CHECK (
		(mode = 'fixed' AND quota_bytes IS NOT NULL AND quota_bytes >= 0)
		OR (mode IN ('inherit', 'unlimited') AND quota_bytes IS NULL)
	)
);

CREATE TABLE storage_accounts (
	user_id uuid PRIMARY KEY REFERENCES user_profiles(id) ON DELETE CASCADE,
	result_bytes bigint NOT NULL DEFAULT 0 CHECK (result_bytes >= 0),
	temporary_bytes bigint NOT NULL DEFAULT 0 CHECK (temporary_bytes >= 0),
	reserved_bytes bigint NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
	over_quota boolean NOT NULL DEFAULT false,
	updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE image_jobs (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	user_id uuid NOT NULL REFERENCES user_profiles(id) ON DELETE RESTRICT,
	token_id bigint NOT NULL CHECK (token_id > 0),
	mode text NOT NULL CHECK (mode IN ('generation', 'edit')),
	status text NOT NULL CHECK (status IN ('queued', 'processing', 'succeeded', 'failed', 'uncertain', 'cancelled')),
	prompt text CHECK (prompt IS NULL OR char_length(prompt) <= 32000),
	model text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 255),
	params jsonb CHECK (params IS NULL OR jsonb_typeof(params) = 'object'),
	requested_outputs smallint NOT NULL CHECK (requested_outputs BETWEEN 1 AND 32767),
	reservation_bytes bigint NOT NULL DEFAULT 0 CHECK (reservation_bytes >= 0),
	idempotency_key uuid NOT NULL,
	request_fingerprint bytea NOT NULL CHECK (octet_length(request_fingerprint) = 32),
	last_request_id text CHECK (last_request_id IS NULL OR char_length(last_request_id) BETWEEN 1 AND 255),
	retry_of_job_id uuid,
	attempt_count smallint NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
	error_code text CHECK (error_code IS NULL OR char_length(error_code) BETWEEN 1 AND 128),
	error_message text CHECK (error_message IS NULL OR char_length(error_message) <= 2000),
	cancel_requested_at timestamptz,
	processing_started_at timestamptz,
	lease_expires_at timestamptz,
	finished_at timestamptz,
	hidden_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	UNIQUE (user_id, idempotency_key),
	UNIQUE (id, user_id),
	FOREIGN KEY (retry_of_job_id, user_id) REFERENCES image_jobs(id, user_id) ON DELETE RESTRICT
);

CREATE TABLE job_attempts (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	job_id uuid NOT NULL REFERENCES image_jobs(id) ON DELETE RESTRICT,
	attempt_number smallint NOT NULL CHECK (attempt_number >= 1),
	request_id text UNIQUE CHECK (request_id IS NULL OR char_length(request_id) BETWEEN 1 AND 255),
	status text NOT NULL CHECK (status IN ('started', 'not_forwarded', 'succeeded', 'failed', 'uncertain')),
	request_dispatched_at timestamptz,
	http_status integer CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
	error_code text CHECK (error_code IS NULL OR char_length(error_code) BETWEEN 1 AND 128),
	started_at timestamptz NOT NULL DEFAULT now(),
	finished_at timestamptz,
	UNIQUE (job_id, attempt_number),
	UNIQUE (id, job_id),
	UNIQUE (id, job_id, request_id)
);

CREATE TABLE job_input_files (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	job_id uuid NOT NULL,
	user_id uuid NOT NULL,
	kind text NOT NULL CHECK (kind IN ('reference', 'mask')),
	position smallint NOT NULL CHECK (position >= 0),
	storage_key text CHECK (
		storage_key IS NULL
		OR storage_key ~ ('^users/' || user_id::text || '/' || job_id::text || '/' || id::text || '[.](png|jpe?g|webp)$')
	),
	original_name text NOT NULL CHECK (char_length(original_name) BETWEEN 1 AND 255),
	mime_type text NOT NULL CHECK (char_length(mime_type) BETWEEN 1 AND 127),
	size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
	width integer NOT NULL CHECK (width > 0),
	height integer NOT NULL CHECK (height > 0),
	sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
	expires_at timestamptz,
	delete_state text NOT NULL DEFAULT 'active' CHECK (delete_state IN ('active', 'pending', 'deleted', 'error')),
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	deleted_at timestamptz,
	CHECK (
		(kind = 'mask' AND position = 0)
		OR (kind = 'reference' AND position BETWEEN 0 AND 9)
	),
	CHECK (
		(delete_state = 'deleted' AND storage_key IS NULL AND deleted_at IS NOT NULL)
		OR (delete_state <> 'deleted' AND storage_key IS NOT NULL AND deleted_at IS NULL)
	),
	FOREIGN KEY (job_id, user_id) REFERENCES image_jobs(id, user_id) ON DELETE RESTRICT
);

CREATE TABLE generated_images (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	job_id uuid NOT NULL,
	user_id uuid NOT NULL,
	position smallint NOT NULL CHECK (position >= 0),
	storage_key text CHECK (
		storage_key IS NULL
		OR storage_key ~ ('^users/' || user_id::text || '/' || job_id::text || '/' || id::text || '[.](png|jpe?g|webp)$')
	),
	mime_type text NOT NULL CHECK (char_length(mime_type) BETWEEN 1 AND 127),
	size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
	width integer NOT NULL CHECK (width > 0),
	height integer NOT NULL CHECK (height > 0),
	sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
	expires_at timestamptz,
	delete_state text NOT NULL DEFAULT 'active' CHECK (delete_state IN ('active', 'pending', 'deleted', 'error')),
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	deleted_at timestamptz,
	CHECK (
		(delete_state = 'deleted' AND storage_key IS NULL AND deleted_at IS NOT NULL)
		OR (delete_state <> 'deleted' AND storage_key IS NOT NULL AND deleted_at IS NULL)
	),
	UNIQUE (job_id, position),
	FOREIGN KEY (job_id, user_id) REFERENCES image_jobs(id, user_id) ON DELETE RESTRICT
);

CREATE TABLE job_billing_records (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	job_id uuid NOT NULL REFERENCES image_jobs(id) ON DELETE RESTRICT,
	attempt_id uuid NOT NULL,
	request_id text NOT NULL UNIQUE CHECK (char_length(request_id) BETWEEN 1 AND 255),
	model text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 255),
	consume_quota bigint CHECK (consume_quota IS NULL OR consume_quota >= 0),
	refund_quota bigint CHECK (refund_quota IS NULL OR refund_quota >= 0),
	net_quota bigint CHECK (net_quota IS NULL OR net_quota >= 0),
	status text NOT NULL CHECK (status IN ('pending', 'found', 'not_found')),
	observed_at timestamptz,
	updated_at timestamptz NOT NULL DEFAULT now(),
	UNIQUE (attempt_id),
	FOREIGN KEY (attempt_id, job_id, request_id)
		REFERENCES job_attempts(id, job_id, request_id) ON DELETE RESTRICT,
	CHECK (
		(
			status = 'found'
			AND consume_quota IS NOT NULL
			AND refund_quota IS NOT NULL
			AND net_quota IS NOT NULL
			AND net_quota = GREATEST(0, consume_quota - refund_quota)
			AND observed_at IS NOT NULL
		)
		OR (
			status IN ('pending', 'not_found')
			AND consume_quota IS NULL
			AND refund_quota IS NULL
			AND net_quota IS NULL
			AND observed_at IS NULL
		)
	)
);

CREATE TABLE audit_logs (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	actor_user_id uuid REFERENCES user_profiles(id) ON DELETE SET NULL,
	action text NOT NULL CHECK (char_length(action) BETWEEN 1 AND 128),
	target_type text NOT NULL CHECK (target_type IN ('setting', 'user', 'job', 'image')),
	target_id text NOT NULL CHECK (char_length(target_id) BETWEEN 1 AND 255),
	reason text CHECK (reason IS NULL OR char_length(reason) <= 2000),
	before jsonb CHECK (before IS NULL OR jsonb_typeof(before) = 'object'),
	after jsonb CHECK (after IS NULL OR jsonb_typeof(after) = 'object'),
	request_id text NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 255),
	created_at timestamptz NOT NULL DEFAULT now(),
	CHECK (
		action <> 'admin_image.access'
		OR (target_type = 'image' AND reason IS NOT NULL AND char_length(btrim(reason)) > 0)
	)
);

ALTER TABLE user_sessions
	ADD CONSTRAINT user_sessions_expiry_order
	CHECK (expires_at >= created_at);

ALTER TABLE image_jobs
	ADD CONSTRAINT image_jobs_retry_not_self
	CHECK (retry_of_job_id IS NULL OR retry_of_job_id <> id);

ALTER TABLE image_jobs
	ADD CONSTRAINT image_jobs_finished_at_consistency
	CHECK (
		(status IN ('queued', 'processing') AND finished_at IS NULL)
		OR (status IN ('succeeded', 'failed', 'uncertain', 'cancelled') AND finished_at IS NOT NULL)
	);

ALTER TABLE image_jobs
	ADD CONSTRAINT image_jobs_processing_consistency
	CHECK (
		(status = 'queued' AND processing_started_at IS NULL AND lease_expires_at IS NULL)
		OR (status = 'processing' AND processing_started_at IS NOT NULL AND lease_expires_at IS NOT NULL)
		OR (status IN ('succeeded', 'failed', 'uncertain', 'cancelled') AND lease_expires_at IS NULL)
	);

ALTER TABLE image_jobs
	ADD CONSTRAINT image_jobs_terminal_reservation_released
	CHECK (status IN ('queued', 'processing') OR reservation_bytes = 0);

ALTER TABLE job_attempts
	ADD CONSTRAINT job_attempts_finished_at_consistency
	CHECK (
		(status = 'started' AND finished_at IS NULL)
		OR (status IN ('not_forwarded', 'succeeded', 'failed', 'uncertain') AND finished_at IS NOT NULL)
	);

ALTER TABLE job_attempts
	ADD CONSTRAINT job_attempts_dispatch_consistency
	CHECK (
		(status = 'not_forwarded' AND request_dispatched_at IS NULL)
		OR status IN ('started', 'failed')
		OR (status IN ('succeeded', 'uncertain') AND request_dispatched_at IS NOT NULL)
	);

ALTER TABLE job_attempts
	ADD CONSTRAINT job_attempts_success_request_id
	CHECK (status <> 'succeeded' OR request_id IS NOT NULL);

CREATE INDEX user_sessions_user_active_idx
	ON user_sessions (user_id, revoked_at, expires_at);
CREATE INDEX user_sessions_expires_idx
	ON user_sessions (expires_at);

CREATE INDEX image_jobs_history_idx
	ON image_jobs (user_id, created_at DESC, id DESC);
CREATE INDEX image_jobs_status_created_idx
	ON image_jobs (status, created_at);
CREATE INDEX image_jobs_status_lease_idx
	ON image_jobs (status, lease_expires_at);
CREATE INDEX image_jobs_request_idx
	ON image_jobs (last_request_id)
	WHERE last_request_id IS NOT NULL;

CREATE INDEX job_input_files_job_idx
	ON job_input_files (job_id, created_at);
CREATE UNIQUE INDEX job_input_files_active_position_idx
	ON job_input_files (job_id, kind, position)
	WHERE delete_state <> 'deleted';
CREATE INDEX job_input_files_cleanup_idx
	ON job_input_files (delete_state, expires_at, updated_at);

CREATE INDEX generated_images_history_idx
	ON generated_images (user_id, created_at DESC, id DESC);
CREATE INDEX generated_images_retention_idx
	ON generated_images (expires_at)
	WHERE delete_state = 'active' AND expires_at IS NOT NULL;
CREATE INDEX generated_images_cleanup_idx
	ON generated_images (delete_state, updated_at);

CREATE INDEX job_billing_status_idx
	ON job_billing_records (status, updated_at);
CREATE INDEX audit_logs_target_idx
	ON audit_logs (target_type, target_id, created_at DESC);
CREATE INDEX audit_logs_actor_idx
	ON audit_logs (actor_user_id, created_at DESC);

CREATE OR REPLACE FUNCTION enforce_job_input_file_limit()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
	active_count integer;
BEGIN
	PERFORM pg_advisory_xact_lock(hashtextextended(NEW.job_id::text, 0));

	IF NEW.delete_state = 'deleted' THEN
		RETURN NEW;
	END IF;

	IF NEW.kind = 'reference' THEN
		SELECT count(*) INTO active_count
		FROM job_input_files
		WHERE job_id = NEW.job_id
			AND kind = 'reference'
			AND delete_state <> 'deleted'
			AND id <> NEW.id;
		IF active_count >= 10 THEN
			RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'a job may have at most 10 active reference files';
		END IF;
	ELSE
		SELECT count(*) INTO active_count
		FROM job_input_files
		WHERE job_id = NEW.job_id
			AND kind = 'mask'
			AND delete_state <> 'deleted'
			AND id <> NEW.id;
		IF active_count >= 1 THEN
			RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'a job may have at most one active mask file';
		END IF;
	END IF;

	RETURN NEW;
END;
$$;

CREATE TRIGGER job_input_files_limit_trigger
BEFORE INSERT OR UPDATE OF job_id, kind, delete_state ON job_input_files
FOR EACH ROW EXECUTE FUNCTION enforce_job_input_file_limit();

CREATE TRIGGER user_profiles_updated_at_trigger
BEFORE UPDATE ON user_profiles
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER app_settings_updated_at_trigger
BEFORE UPDATE ON app_settings
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER model_capabilities_updated_at_trigger
BEFORE UPDATE ON model_capabilities
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER user_storage_quotas_updated_at_trigger
BEFORE UPDATE ON user_storage_quotas
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER storage_accounts_updated_at_trigger
BEFORE UPDATE ON storage_accounts
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER image_jobs_updated_at_trigger
BEFORE UPDATE ON image_jobs
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER job_input_files_updated_at_trigger
BEFORE UPDATE ON job_input_files
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER generated_images_updated_at_trigger
BEFORE UPDATE ON generated_images
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER job_billing_records_updated_at_trigger
BEFORE UPDATE ON job_billing_records
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

INSERT INTO app_settings (key, value)
VALUES
	('default_quota_bytes', '5368709120'::jsonb),
	('retention_days', '0'::jsonb),
	('per_user_running_limit', '1'::jsonb),
	('per_user_queued_limit', '3'::jsonb),
	('worker_concurrency', '4'::jsonb),
	('max_outputs_per_job', '10'::jsonb),
	('new_api_public_url', 'null'::jsonb),
	('new_api_internal_url', 'null'::jsonb),
	('generation_service_paused', 'true'::jsonb)
ON CONFLICT (key) DO NOTHING;
