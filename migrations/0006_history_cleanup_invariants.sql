ALTER TABLE job_input_files
	ADD COLUMN cleanup_attempts integer NOT NULL DEFAULT 0,
	ADD COLUMN next_cleanup_at timestamptz,
	ADD COLUMN cleanup_lease_id uuid,
	ADD COLUMN cleanup_lease_expires_at timestamptz,
	ADD COLUMN cleanup_error_code text;

ALTER TABLE generated_images
	ADD COLUMN cleanup_attempts integer NOT NULL DEFAULT 0,
	ADD COLUMN next_cleanup_at timestamptz,
	ADD COLUMN cleanup_lease_id uuid,
	ADD COLUMN cleanup_lease_expires_at timestamptz,
	ADD COLUMN cleanup_error_code text;

-- Rows already waiting for deletion predate the durable cleanup scheduler.
-- Preserve their original retry ordering instead of resetting every row to now().
ALTER TABLE job_input_files
	DISABLE TRIGGER job_input_files_updated_at_trigger;

UPDATE job_input_files
SET next_cleanup_at = updated_at
WHERE delete_state IN ('pending', 'error');

ALTER TABLE job_input_files
	ENABLE TRIGGER job_input_files_updated_at_trigger;

ALTER TABLE generated_images
	DISABLE TRIGGER generated_images_updated_at_trigger;

UPDATE generated_images
SET next_cleanup_at = updated_at
WHERE delete_state IN ('pending', 'error');

ALTER TABLE generated_images
	ENABLE TRIGGER generated_images_updated_at_trigger;

ALTER TABLE job_input_files
	ADD CONSTRAINT job_input_files_cleanup_attempts_nonnegative
	CHECK (cleanup_attempts >= 0),
	ADD CONSTRAINT job_input_files_cleanup_error_code_shape
	CHECK (
		cleanup_error_code IS NULL
		OR cleanup_error_code ~ '^[A-Z][A-Z0-9_]{0,127}$'
	),
	ADD CONSTRAINT job_input_files_cleanup_lease_consistency
	CHECK (
		(cleanup_lease_id IS NULL AND cleanup_lease_expires_at IS NULL)
		OR (
			delete_state IN ('pending', 'error')
			AND cleanup_lease_id IS NOT NULL
			AND cleanup_lease_expires_at IS NOT NULL
		)
	),
	ADD CONSTRAINT job_input_files_cleanup_state_consistency
	CHECK (
		(
			delete_state = 'active'
			AND cleanup_lease_id IS NULL
			AND cleanup_lease_expires_at IS NULL
		)
		OR (
			delete_state IN ('pending', 'error')
			AND next_cleanup_at IS NOT NULL
			AND storage_key IS NOT NULL
		)
		OR (
			delete_state = 'deleted'
			AND next_cleanup_at IS NULL
			AND cleanup_lease_id IS NULL
			AND cleanup_lease_expires_at IS NULL
			AND cleanup_error_code IS NULL
		)
	);

ALTER TABLE generated_images
	ADD CONSTRAINT generated_images_cleanup_attempts_nonnegative
	CHECK (cleanup_attempts >= 0),
	ADD CONSTRAINT generated_images_cleanup_error_code_shape
	CHECK (
		cleanup_error_code IS NULL
		OR cleanup_error_code ~ '^[A-Z][A-Z0-9_]{0,127}$'
	),
	ADD CONSTRAINT generated_images_cleanup_lease_consistency
	CHECK (
		(cleanup_lease_id IS NULL AND cleanup_lease_expires_at IS NULL)
		OR (
			delete_state IN ('pending', 'error')
			AND cleanup_lease_id IS NOT NULL
			AND cleanup_lease_expires_at IS NOT NULL
		)
	),
	ADD CONSTRAINT generated_images_cleanup_state_consistency
	CHECK (
		(
			delete_state = 'active'
			AND cleanup_lease_id IS NULL
			AND cleanup_lease_expires_at IS NULL
		)
		OR (
			delete_state IN ('pending', 'error')
			AND next_cleanup_at IS NOT NULL
			AND storage_key IS NOT NULL
		)
		OR (
			delete_state = 'deleted'
			AND next_cleanup_at IS NULL
			AND cleanup_lease_id IS NULL
			AND cleanup_lease_expires_at IS NULL
			AND cleanup_error_code IS NULL
		)
	);

CREATE INDEX image_jobs_visible_history_idx
	ON image_jobs (user_id, created_at DESC, id DESC)
	WHERE hidden_at IS NULL;

-- image_jobs_status_created_idx from 0001 remains the coordinator index for
-- status/created_at scans. Hidden rows get a separate deterministic cursor.
CREATE INDEX image_jobs_hidden_cursor_idx
	ON image_jobs (hidden_at, id)
	WHERE hidden_at IS NOT NULL;

CREATE INDEX job_input_files_cleanup_ready_idx
	ON job_input_files (next_cleanup_at, id)
	WHERE delete_state IN ('pending', 'error');

CREATE INDEX generated_images_cleanup_ready_idx
	ON generated_images (next_cleanup_at, id)
	WHERE delete_state IN ('pending', 'error');

CREATE INDEX generated_images_user_active_history_idx
	ON generated_images (user_id, created_at DESC, id DESC)
	WHERE delete_state = 'active';

CREATE INDEX generated_images_retention_cursor_idx
	ON generated_images (expires_at, id)
	WHERE delete_state = 'active' AND expires_at IS NOT NULL;
