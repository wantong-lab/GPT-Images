import { describe, expect, it } from 'vitest';
import { GET as getLive } from '../../../src/routes/health/live/+server';
import { GET as getReady } from '../../../src/routes/health/ready/+server';

const event = { locals: { requestId: 'req_health' } };

describe('health endpoints', () => {
	it('reports the process as live', async () => {
		const response = await getLive(event as never);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ request_id: 'req_health', status: 'ok' });
	});

	it('does not report readiness before dependencies are connected', async () => {
		const response = await getReady(event as never);

		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({
			error: { code: 'DEPENDENCIES_NOT_READY', request_id: 'req_health' }
		});
	});
});
