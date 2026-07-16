ALTER TABLE user_profiles
	ADD COLUMN auth_version bigint NOT NULL DEFAULT 1 CHECK (auth_version > 0);

CREATE TABLE session_binding_revocations (
	user_id uuid NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
	binding_hash bytea NOT NULL CHECK (octet_length(binding_hash) = 32),
	revoked_at timestamptz NOT NULL,
	PRIMARY KEY (user_id, binding_hash)
);

CREATE INDEX session_binding_revocations_revoked_at_idx
	ON session_binding_revocations (revoked_at);
