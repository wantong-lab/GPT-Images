CREATE TABLE cleanup_scheduler_turns (
	phase text PRIMARY KEY CHECK (phase IN ('claim', 'schedule')),
	next_kind text NOT NULL CHECK (next_kind IN ('input', 'result')),
	updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO cleanup_scheduler_turns (phase, next_kind)
VALUES ('claim', 'input'), ('schedule', 'input');
