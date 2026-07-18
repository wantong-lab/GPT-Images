import type { Pool } from 'pg';

export const TEST_INTEGRATION_REVISION = 9_001_001;
export const TEST_AVAILABILITY_EPOCH = 11;
const TEST_CANDIDATE_VERSION = 9_001_001;
const TEST_PROMOTION_ID = '90010001-0000-4000-8000-000000000001';
const TEST_INSTALLATION_ID = '90010001-0000-4000-8000-000000000002';

export async function setTestIntegrationAvailable(
	pool: Pool,
	workerUrl = 'http://new-api-internal:3000'
): Promise<void> {
	const client = await pool.connect();
	try {
		await client.query('BEGIN');
		await client.query(
			`INSERT INTO integration_address_candidates
			 (version, public_url, web_url, worker_url)
			 VALUES ($1, 'https://new-api.example.test', $2, $2)
			 ON CONFLICT (version) DO UPDATE
			 SET public_url = EXCLUDED.public_url,
			     web_url = EXCLUDED.web_url,
			     worker_url = EXCLUDED.worker_url`,
			[TEST_CANDIDATE_VERSION, workerUrl]
		);
		await client.query(
			`INSERT INTO integration_revisions
			 (revision, promotion_id, expected_current_revision, local_candidate_version,
			  new_api_installation_id, new_api_candidate_version, svelte_public_url,
			  public_url, web_url, worker_url, candidate_digest, promotion_nonce,
			  web_key_fingerprint, worker_key_fingerprint, phase, prepare_receipt,
			  commit_receipt, ack_receipt, commit_decided_at, expires_at)
			 VALUES ($1, $2, NULL, $3, $4, 1, 'https://images.example.test',
			         'https://new-api.example.test', $5, $5, $6, $7, $8, $9,
			         'acked', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
			         clock_timestamp(), clock_timestamp() + interval '10 minutes')
			 ON CONFLICT (revision) DO UPDATE
			 SET worker_url = EXCLUDED.worker_url,
			     web_url = EXCLUDED.web_url,
			     phase = 'acked',
			     prepare_receipt = '{}'::jsonb,
			     commit_receipt = '{}'::jsonb,
			     ack_receipt = '{}'::jsonb,
			     commit_decided_at = clock_timestamp(),
			     expires_at = clock_timestamp() + interval '10 minutes'`,
			[
				TEST_INTEGRATION_REVISION,
				TEST_PROMOTION_ID,
				TEST_CANDIDATE_VERSION,
				TEST_INSTALLATION_ID,
				workerUrl,
				Buffer.alloc(32, 1),
				Buffer.alloc(32, 2),
				Buffer.alloc(32, 3),
				Buffer.alloc(32, 4)
			]
		);
		await client.query(
			`UPDATE integration_control
			 SET lifecycle = 'paired', current_revision = $1, candidate_phase = 'none',
			     availability = 'available', availability_epoch = $2,
			     generation_service_paused = false,
			     commit_decision_revision = $1,
			     initialization_closed_at = COALESCE(initialization_closed_at, clock_timestamp())
			 WHERE singleton = true`,
			[TEST_INTEGRATION_REVISION, TEST_AVAILABILITY_EPOCH]
		);
		await client.query('COMMIT');
	} catch (error) {
		await client.query('ROLLBACK');
		throw error;
	} finally {
		client.release();
	}
}
