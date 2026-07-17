ALTER TABLE job_input_files
	ADD COLUMN retry_read_lease_expires_at timestamptz;

CREATE TABLE job_input_read_leases (
	lease_id uuid PRIMARY KEY,
	source_job_id uuid NOT NULL,
	user_id uuid NOT NULL,
	expires_at timestamptz NOT NULL,
	created_at timestamptz NOT NULL,
	CHECK (expires_at > created_at),
	UNIQUE (user_id),
	FOREIGN KEY (source_job_id, user_id)
		REFERENCES image_jobs(id, user_id) ON DELETE CASCADE
);

CREATE INDEX job_input_read_leases_source_expiry_idx
	ON job_input_read_leases (source_job_id, expires_at);

CREATE INDEX job_input_read_leases_expiry_idx
	ON job_input_read_leases (expires_at);
