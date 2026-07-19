import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  buildImageIntegrationSettingsPayload,
  canConfigureImageIntegration,
  canUseImageGeneration,
  isImageGenerationSidebarEnabled,
  isImageGenerationUserAllowed,
  normalizeImagePublicOrigin,
} from './image-integration'

describe('image integration public origin', () => {
  test('normalizes an HTTPS origin', () => {
    assert.equal(
      normalizeImagePublicOrigin(' https://images.example.test/ '),
      'https://images.example.test'
    )
  })

  test('rejects non-origin URLs and credentials', () => {
    for (const value of [
      '',
      'http://images.example.test',
      'https://images.example.test/app',
      'https://user:pass@images.example.test',
      'https://images.example.test/?next=1',
      'https://images.example.test/#fragment',
    ]) {
      assert.equal(normalizeImagePublicOrigin(value), null, value)
    }
  })

  test('serializes a normalized settings payload', () => {
    assert.deepEqual(
      buildImageIntegrationSettingsPayload(
        true,
        ' https://images.example.test/ ',
        0,
        0,
        { web: 'web-secret', worker: 'worker-secret' }
      ),
      {
        image_generation_enabled: true,
        image_generation_public_url: 'https://images.example.test',
        expected_current_revision: 0,
        expected_candidate_version: 0,
        web_service_key: 'web-secret',
        worker_service_key: 'worker-secret'
      }
    )
    assert.equal(
      buildImageIntegrationSettingsPayload(
        true,
        'https://images.example.test/app',
        0,
        0
      ),
      null
    )
  })

  test('fails closed for malformed sidebar flags and enforces UI roles', () => {
    assert.equal(
      isImageGenerationSidebarEnabled({
        chat: { enabled: 'false', image_generation: 'false' },
      }),
      false
    )
    assert.equal(
      isImageGenerationSidebarEnabled({
        chat: { enabled: true, image_generation: true },
      }),
      true
    )

    assert.equal(canUseImageGeneration(null, true, true), false)
    assert.equal(canUseImageGeneration(1, true, true), true)
    assert.equal(canUseImageGeneration(1, true, false), false)
    assert.equal(canUseImageGeneration(10, true, false), true)
    assert.equal(canUseImageGeneration(100, false, true), false)
    assert.equal(canUseImageGeneration(2, true, true), false)
    assert.equal(canConfigureImageIntegration(10), false)
    assert.equal(canConfigureImageIntegration(100), true)
    assert.equal(
      isImageGenerationUserAllowed({
        chat: { enabled: 'false', image_generation: true },
      }),
      false
    )
    assert.equal(
      isImageGenerationUserAllowed({
        chat: { enabled: true, image_generation: '0' },
      }),
      false
    )
    assert.equal(isImageGenerationUserAllowed({}), true)
  })
})
