ALTER TABLE user_sessions
	ADD COLUMN session_binding text;

-- Existing sessions predate the New API binding and cannot be revalidated safely.
UPDATE user_sessions
SET revoked_at = COALESCE(revoked_at, now())
WHERE session_binding IS NULL;

ALTER TABLE user_sessions
	ADD CONSTRAINT user_sessions_binding_shape
	CHECK (
		(session_binding IS NULL AND revoked_at IS NOT NULL)
		OR (
			session_binding IS NOT NULL
			AND session_binding ~ '^[A-Za-z0-9_-]{43,128}$'
		)
	);

CREATE INDEX user_sessions_binding_idx
	ON user_sessions (session_binding)
	WHERE session_binding IS NOT NULL;
