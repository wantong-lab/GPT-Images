import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { completeOAuthLogoutPreflight } from './use-oauth-login'

describe('default OAuth logout preflight', () => {
  test('clears local auth only after a confirmed server logout', async () => {
    const calls: string[] = []
    const state = await completeOAuthLogoutPreflight(
      async () => {
        calls.push('logout')
        return { data: { success: true } }
      },
      () => calls.push('clear'),
      async () => {
        calls.push('state')
        return 'oauth-state'
      }
    )

    assert.equal(state, 'oauth-state')
    assert.deepEqual(calls, ['logout', 'clear', 'state'])
  })

  test('rejects unsuccessful and malformed success responses', async () => {
    for (const response of [
      { data: { success: false } },
      { data: {} },
      { data: { success: 'true' } },
    ]) {
      const calls: string[] = []
      const state = await completeOAuthLogoutPreflight(
        async () => response,
        () => calls.push('clear'),
        async () => {
          calls.push('state')
          return 'oauth-state'
        }
      )

      assert.equal(state, '')
      assert.deepEqual(calls, [])
    }
  })

  test('preserves local auth when the logout request fails', async () => {
    const calls: string[] = []
    const state = await completeOAuthLogoutPreflight(
      async () => {
        throw new Error('network failure')
      },
      () => calls.push('clear'),
      async () => {
        calls.push('state')
        return 'oauth-state'
      }
    )

    assert.equal(state, '')
    assert.deepEqual(calls, [])
  })
})
