ALTER TABLE image_jobs
	ADD COLUMN worker_lease_id uuid;

-- A pre-T10 processing row has no safe owner. Give it a fence so only expiry
-- recovery, never a newly started Worker, can mutate it accidentally.
UPDATE image_jobs
SET worker_lease_id = gen_random_uuid()
WHERE status = 'processing' AND worker_lease_id IS NULL;

UPDATE image_jobs
SET lease_expires_at = processing_started_at + interval '1 microsecond'
WHERE status = 'processing' AND lease_expires_at <= processing_started_at;

ALTER TABLE image_jobs
	DROP CONSTRAINT image_jobs_processing_consistency;

ALTER TABLE image_jobs
	ADD CONSTRAINT image_jobs_processing_consistency
	CHECK (
		(
			status = 'queued'
			AND processing_started_at IS NULL
			AND lease_expires_at IS NULL
			AND worker_lease_id IS NULL
		)
		OR (
			status = 'processing'
			AND processing_started_at IS NOT NULL
			AND lease_expires_at IS NOT NULL
			AND worker_lease_id IS NOT NULL
			AND lease_expires_at > processing_started_at
		)
		OR (
			status IN ('succeeded', 'failed', 'uncertain', 'cancelled')
			AND lease_expires_at IS NULL
			AND worker_lease_id IS NULL
		)
	);

ALTER TABLE job_attempts
	ADD CONSTRAINT job_attempts_supported_number
	CHECK (attempt_number BETWEEN 1 AND 3),
	ADD CONSTRAINT job_attempts_request_id_shape
	CHECK (
		request_id IS NULL
		OR request_id ~ '^img_[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
	);

ALTER TABLE image_jobs
	ADD CONSTRAINT image_jobs_attempt_count_supported
	CHECK (attempt_count BETWEEN 0 AND 3);

CREATE UNIQUE INDEX job_attempts_one_started_per_job_idx
	ON job_attempts (job_id)
	WHERE status = 'started';

CREATE INDEX image_jobs_expired_recovery_cursor_idx
	ON image_jobs (lease_expires_at, id)
	WHERE status = 'processing';

ALTER TABLE generated_images
	ADD CONSTRAINT generated_images_position_range
	CHECK (position BETWEEN 0 AND 9),
	ADD CONSTRAINT generated_images_size_range
	CHECK (size_bytes BETWEEN 1 AND 104857600),
	ADD CONSTRAINT generated_images_pixel_limit
	CHECK (width::bigint * height::bigint <= 25000000),
	ADD CONSTRAINT generated_images_detected_type
	CHECK (
		(mime_type = 'image/png' AND (storage_key IS NULL OR storage_key ~ '[.]png$'))
		OR (mime_type = 'image/jpeg' AND (storage_key IS NULL OR storage_key ~ '[.]jpe?g$'))
		OR (mime_type = 'image/webp' AND (storage_key IS NULL OR storage_key ~ '[.]webp$'))
	);

ALTER TABLE job_billing_records
	ADD COLUMN lookup_attempts integer NOT NULL DEFAULT 0 CHECK (lookup_attempts >= 0),
	ADD COLUMN next_lookup_at timestamptz NOT NULL DEFAULT now(),
	ADD COLUMN lookup_lease_id uuid,
	ADD COLUMN lookup_lease_expires_at timestamptz;

ALTER TABLE job_billing_records
	ADD CONSTRAINT job_billing_lookup_lease_consistency
	CHECK (
		(lookup_lease_id IS NULL AND lookup_lease_expires_at IS NULL)
		OR (lookup_lease_id IS NOT NULL AND lookup_lease_expires_at IS NOT NULL)
	),
	ADD CONSTRAINT job_billing_found_not_leased
	CHECK (status <> 'found' OR lookup_lease_id IS NULL);

CREATE INDEX job_billing_lookup_ready_idx
	ON job_billing_records (next_lookup_at, id)
	WHERE status IN ('pending', 'not_found');
