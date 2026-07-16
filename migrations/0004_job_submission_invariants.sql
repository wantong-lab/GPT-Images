ALTER TABLE app_settings
	ADD CONSTRAINT app_settings_max_outputs_supported
	CHECK (
		key <> 'max_outputs_per_job'
		OR (
			jsonb_typeof(value) = 'number'
			AND (value #>> '{}')::numeric BETWEEN 1 AND 10
			AND trunc((value #>> '{}')::numeric) = (value #>> '{}')::numeric
		)
	);

ALTER TABLE image_jobs
	ADD CONSTRAINT image_jobs_requested_outputs_supported
	CHECK (requested_outputs BETWEEN 1 AND 10);

CREATE INDEX image_jobs_user_active_status_idx
	ON image_jobs (user_id, status)
	WHERE status IN ('queued', 'processing');

CREATE UNIQUE INDEX job_input_files_job_kind_position_active_idx
	ON job_input_files (job_id, kind, position)
	WHERE delete_state <> 'deleted';

ALTER TABLE job_input_files
	ADD CONSTRAINT job_input_files_size_range
	CHECK (size_bytes BETWEEN 1 AND 10485760),
	ADD CONSTRAINT job_input_files_pixel_limit
	CHECK (width::bigint * height::bigint <= 25000000);

ALTER TABLE job_input_files
	ADD CONSTRAINT job_input_files_detected_type
	CHECK (
		(
			kind = 'mask'
			AND mime_type = 'image/png'
			AND (storage_key IS NULL OR storage_key ~ '[.]png$')
		)
		OR (
			kind = 'reference'
			AND mime_type IN ('image/png', 'image/jpeg', 'image/webp')
			AND (
				storage_key IS NULL
				OR (mime_type = 'image/png' AND storage_key ~ '[.]png$')
				OR (mime_type = 'image/jpeg' AND storage_key ~ '[.]jpe?g$')
				OR (mime_type = 'image/webp' AND storage_key ~ '[.]webp$')
			)
		)
	);

CREATE OR REPLACE FUNCTION enforce_job_input_file_limit()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
	active_bytes numeric;
	active_count integer;
BEGIN
	PERFORM pg_advisory_xact_lock(hashtextextended(NEW.job_id::text, 0));

	IF NEW.delete_state = 'deleted' THEN
		RETURN NEW;
	END IF;

	SELECT count(*)
	INTO active_count
	FROM job_input_files
	WHERE job_id = NEW.job_id
		AND kind = NEW.kind
		AND delete_state <> 'deleted'
		AND id <> NEW.id;

	IF NEW.kind = 'reference' AND active_count >= 10 THEN
		RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'a job may have at most 10 active reference files';
	END IF;
	IF NEW.kind = 'mask' AND active_count >= 1 THEN
		RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'a job may have at most one active mask file';
	END IF;

	SELECT COALESCE(sum(size_bytes::numeric), 0)
	INTO active_bytes
	FROM job_input_files
	WHERE job_id = NEW.job_id
		AND delete_state <> 'deleted'
		AND id <> NEW.id;

	IF active_bytes + NEW.size_bytes::numeric > 52428800 THEN
		RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'active input files may total at most 50 MiB per job';
	END IF;

	RETURN NEW;
END;
$$;

DROP TRIGGER job_input_files_limit_trigger ON job_input_files;

CREATE TRIGGER job_input_files_limit_trigger
BEFORE INSERT OR UPDATE OF job_id, kind, delete_state, size_bytes ON job_input_files
FOR EACH ROW EXECUTE FUNCTION enforce_job_input_file_limit();
