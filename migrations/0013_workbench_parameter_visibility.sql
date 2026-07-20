-- Workbench visibility is an administrator-controlled presentation policy.
-- Keep defaults hidden for the newly introduced controls; administrators can
-- opt back into each control independently.
ALTER TABLE app_settings
	DROP CONSTRAINT app_settings_key_check,
	DROP CONSTRAINT app_settings_check;

ALTER TABLE app_settings
	ADD CONSTRAINT app_settings_key_check CHECK (key IN (
		'default_quota_bytes',
		'retention_days',
		'per_user_running_limit',
		'per_user_queued_limit',
		'worker_concurrency',
		'max_outputs_per_job',
		'new_api_public_url',
		'new_api_internal_url',
		'generation_service_paused',
		'workbench_show_quality',
		'workbench_show_resolution',
		'workbench_show_custom_dimensions'
	)),
	ADD CONSTRAINT app_settings_check CHECK (
		(key = 'default_quota_bytes'
			AND jsonb_typeof(value) = 'number'
			AND (value #>> '{}')::numeric BETWEEN 0 AND 9007199254740991
			AND trunc((value #>> '{}')::numeric) = (value #>> '{}')::numeric)
		OR (key = 'retention_days'
			AND jsonb_typeof(value) = 'number'
			AND (value #>> '{}')::numeric >= 0
			AND trunc((value #>> '{}')::numeric) = (value #>> '{}')::numeric)
		OR (key IN ('per_user_running_limit', 'per_user_queued_limit')
			AND jsonb_typeof(value) = 'number'
			AND (value #>> '{}')::numeric >= 0
			AND trunc((value #>> '{}')::numeric) = (value #>> '{}')::numeric)
		OR (key = 'worker_concurrency'
			AND jsonb_typeof(value) = 'number'
			AND (value #>> '{}')::numeric >= 1
			AND trunc((value #>> '{}')::numeric) = (value #>> '{}')::numeric)
		OR (key = 'max_outputs_per_job'
			AND jsonb_typeof(value) = 'number'
			AND (value #>> '{}')::numeric BETWEEN 1 AND 32767
			AND trunc((value #>> '{}')::numeric) = (value #>> '{}')::numeric)
		OR (key IN ('new_api_public_url', 'new_api_internal_url')
			AND (value = 'null'::jsonb OR jsonb_typeof(value) = 'string'))
		OR (key IN (
			'generation_service_paused',
			'workbench_show_quality',
			'workbench_show_resolution',
			'workbench_show_custom_dimensions'
		) AND jsonb_typeof(value) = 'boolean')
	);

INSERT INTO app_settings (key, value)
VALUES
	('workbench_show_quality', 'false'::jsonb),
	('workbench_show_resolution', 'false'::jsonb),
	('workbench_show_custom_dimensions', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;
