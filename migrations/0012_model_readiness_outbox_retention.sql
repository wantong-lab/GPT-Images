DROP INDEX IF EXISTS model_readiness_delivery_idx;

ALTER TABLE model_readiness_outbox
	ADD COLUMN terminal_at timestamptz;

UPDATE model_readiness_outbox
SET terminal_at = CASE
	WHEN state = 'delivered' THEN COALESCE(delivered_at, now())
	ELSE now()
END
WHERE state IN ('delivered', 'failed');

ALTER TABLE model_readiness_outbox
	ADD CONSTRAINT model_readiness_terminal_at_consistency
	CHECK ((state IN ('delivered', 'failed')) = (terminal_at IS NOT NULL));

CREATE INDEX model_readiness_delivery_idx
	ON model_readiness_outbox (next_attempt_at, event_id)
	WHERE state = 'pending';

CREATE INDEX model_readiness_lease_recovery_idx
	ON model_readiness_outbox (lease_expires_at, event_id)
	WHERE state = 'leased';

CREATE INDEX model_readiness_terminal_cleanup_idx
	ON model_readiness_outbox (terminal_at, event_id)
	WHERE state IN ('delivered', 'failed');
