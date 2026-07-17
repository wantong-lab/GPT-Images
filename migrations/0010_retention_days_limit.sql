-- Values beyond 100 years were previously accepted but cannot be represented
-- safely across the application/SQL date range. Preserve data by treating
-- those effectively permanent policies as the documented permanent value.
UPDATE app_settings
	SET value = '0'::jsonb
	WHERE key = 'retention_days'
		AND (value #>> '{}')::numeric > 36500;

ALTER TABLE app_settings
	ADD CONSTRAINT app_settings_retention_days_supported
	CHECK (
		key <> 'retention_days'
		OR (
			jsonb_typeof(value) = 'number'
			AND (value #>> '{}')::numeric BETWEEN 0 AND 36500
			AND trunc((value #>> '{}')::numeric) = (value #>> '{}')::numeric
		)
	);
