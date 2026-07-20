ALTER TABLE image_jobs
	ADD COLUMN conversation_id uuid;

-- Existing jobs predate conversations, so preserve each one as an independent
-- conversation instead of guessing relationships that were never persisted.
UPDATE image_jobs
SET conversation_id = id
WHERE conversation_id IS NULL;

ALTER TABLE image_jobs
	ALTER COLUMN conversation_id SET NOT NULL,
	ALTER COLUMN conversation_id SET DEFAULT gen_random_uuid();

CREATE INDEX image_jobs_conversation_history_idx
	ON image_jobs (user_id, conversation_id, created_at, id)
	WHERE hidden_at IS NULL;

ALTER TABLE audit_logs
	DROP CONSTRAINT audit_logs_target_type_check;

ALTER TABLE audit_logs
	ADD CONSTRAINT audit_logs_target_type_check
	CHECK (target_type IN ('setting', 'user', 'job', 'image', 'integration', 'conversation'));
