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

import { describe, expect, mock, test } from 'bun:test';

import {
  completeImageLoginRedirect,
  consumeImageLoginRedirect,
  IMAGE_SSO_AUTHORIZE_PATH,
  imageLoginRedirect,
  rememberImageLoginRedirect,
} from './imageLoginRedirect';

describe('classic image login redirect', () => {
  test('accepts only the fixed image authorize return path', () => {
    expect(
      imageLoginRedirect(new URLSearchParams('redirect=/api/image-sso/authorize')),
    ).toBe(IMAGE_SSO_AUTHORIZE_PATH);
    for (const value of [
      'https://attacker.example',
      '//attacker.example',
      '/api/image-sso/authorize?request=secret',
      '/console',
    ]) {
      expect(
        imageLoginRedirect(
          new URLSearchParams({ redirect: value }),
        ),
      ).toBeNull();
    }
  });

  test('uses a top-level navigation only for the accepted path', () => {
    const location = { assign: mock(() => {}) };
    expect(
      completeImageLoginRedirect(
        new URLSearchParams({ redirect: IMAGE_SSO_AUTHORIZE_PATH }),
        location,
      ),
    ).toBe(true);
    expect(location.assign).toHaveBeenCalledWith(IMAGE_SSO_AUTHORIZE_PATH);

    expect(
      completeImageLoginRedirect(
        new URLSearchParams({ redirect: 'https://attacker.example' }),
        location,
      ),
    ).toBe(false);
    expect(location.assign).toHaveBeenCalledTimes(1);
  });

  test('persists and consumes only the fixed path across OAuth callbacks', () => {
    const storage = new Map();
    globalThis.window = { sessionStorage: {
      getItem: (key) => storage.get(key) || null,
      removeItem: (key) => storage.delete(key),
      setItem: (key, value) => storage.set(key, value),
    } };
    expect(rememberImageLoginRedirect(new URLSearchParams({
      redirect: IMAGE_SSO_AUTHORIZE_PATH,
    }))).toBe(IMAGE_SSO_AUTHORIZE_PATH);
    expect(consumeImageLoginRedirect()).toBe(IMAGE_SSO_AUTHORIZE_PATH);
    expect(consumeImageLoginRedirect()).toBeNull();
    expect(rememberImageLoginRedirect(new URLSearchParams({
      redirect: 'https://attacker.example',
    }))).toBeNull();
  });
});
