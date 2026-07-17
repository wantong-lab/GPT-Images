CREATE TABLE cleanup_maintenance_cursors (
	stream text PRIMARY KEY CHECK (stream IN ('orphan', 'storage_account')),
	cursor text,
	lease_id uuid,
	lease_expires_at timestamptz,
	updated_at timestamptz NOT NULL DEFAULT now(),
	CHECK (
		(lease_id IS NULL AND lease_expires_at IS NULL)
		OR (lease_id IS NOT NULL AND lease_expires_at IS NOT NULL)
	),
	CHECK (cursor IS NULL OR (char_length(cursor) BETWEEN 1 AND 1024 AND cursor !~ '[[:cntrl:]]'))
);

INSERT INTO cleanup_maintenance_cursors (stream)
VALUES ('orphan'), ('storage_account');
