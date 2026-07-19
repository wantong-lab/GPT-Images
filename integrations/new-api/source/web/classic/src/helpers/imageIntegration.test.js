/*
Copyright (C) 2025 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/

import { describe, expect, test } from 'bun:test';

import {
  buildImageIntegrationSettingsPayload,
  canConfigureImageIntegration,
  canUseImageGeneration,
  isImageGenerationSidebarEnabled,
  isImageGenerationUserAllowed,
  readStoredUserRole,
  serializeImageGenerationSidebarStatus,
} from './imageIntegration';

describe('classic image integration policy', () => {
  test('serializes only a normalized HTTPS origin and boolean toggle', () => {
    expect(
      buildImageIntegrationSettingsPayload(
        true,
        ' https://images.example.test/ ',
        0,
        0,
        { web: 'web-secret', worker: 'worker-secret' },
      ),
    ).toEqual({
      image_generation_enabled: true,
      image_generation_public_url: 'https://images.example.test',
      expected_current_revision: 0,
      expected_candidate_version: 0,
      web_service_key: 'web-secret',
      worker_service_key: 'worker-secret',
    });
    expect(
      buildImageIntegrationSettingsPayload(true, 'https://example.test/app', 0, 0),
    ).toBeNull();
  });

  test('preserves unrelated cached sidebar settings and repairs corrupt input', () => {
    expect(
      JSON.parse(
        serializeImageGenerationSidebarStatus(
          '{"chat":{"enabled":true},"console":{"enabled":false}}',
          true,
        ),
      ),
    ).toEqual({
      chat: { enabled: true, image_generation: true },
      console: { enabled: false },
    });
    expect(
      JSON.parse(serializeImageGenerationSidebarStatus('{broken', false)),
    ).toEqual({ chat: { image_generation: false } });
  });

  test('fails closed for malformed flags and enforces UI roles', () => {
    expect(
      isImageGenerationSidebarEnabled({
        chat: { enabled: 'false', image_generation: 'false' },
      }),
    ).toBe(false);
    expect(
      isImageGenerationSidebarEnabled({
        chat: { enabled: true, image_generation: true },
      }),
    ).toBe(true);

    expect(canUseImageGeneration(null, true, true)).toBe(false);
    expect(canUseImageGeneration(1, true, true)).toBe(true);
    expect(canUseImageGeneration(1, true, false)).toBe(false);
    expect(canUseImageGeneration(10, true, false)).toBe(true);
    expect(canUseImageGeneration(100, false, true)).toBe(false);
    expect(canUseImageGeneration(2, true, true)).toBe(false);
    expect(canConfigureImageIntegration(10)).toBe(false);
    expect(canConfigureImageIntegration(100)).toBe(true);
    expect(readStoredUserRole({ getItem: () => '{"role":"100"}' })).toBeNull();
    expect(readStoredUserRole({ getItem: () => '{"role":100}' })).toBe(100);
    expect(
      isImageGenerationUserAllowed({
        chat: { enabled: 'false', image_generation: true },
      }),
    ).toBe(false);
    expect(
      isImageGenerationUserAllowed({
        chat: { enabled: true, image_generation: '0' },
      }),
    ).toBe(false);
    expect(isImageGenerationUserAllowed({})).toBe(true);
  });
});
