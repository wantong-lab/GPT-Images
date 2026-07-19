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

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

const originalLocalStorage = globalThis.localStorage;
globalThis.localStorage = {
  clear: () => {},
  getItem: () => null,
  key: () => null,
  get length() {
    return 0;
  },
  removeItem: () => {},
  setItem: () => {},
};

mock.module('./utils', () => ({
  formatMessageForAPI: (message) => message,
  getUserIdFromLocalStorage: () => -1,
  isValidMessage: () => true,
  showError: () => {},
}));

let completeOAuthLogoutPreflight;

beforeAll(async () => {
  ({ completeOAuthLogoutPreflight } = await import('./api'));
});

afterAll(() => {
  if (originalLocalStorage) {
    globalThis.localStorage = originalLocalStorage;
    return;
  }
  delete globalThis.localStorage;
});

describe('classic OAuth logout preflight', () => {
  test('clears local auth and loads state only after confirmed logout', async () => {
    const calls = [];
    const state = await completeOAuthLogoutPreflight({
      requestLogout: async () => {
        calls.push('logout');
        return { data: { success: true } };
      },
      clearLocalAuth: () => calls.push('clear'),
      loadOAuthState: async () => {
        calls.push('state');
        return 'oauth-state';
      },
    });

    expect(state).toBe('oauth-state');
    expect(calls).toEqual(['logout', 'clear', 'state']);
  });

  test.each([
    ['explicit failure', { data: { success: false } }],
    ['missing success', { data: {} }],
    ['string success', { data: { success: 'true' } }],
  ])('aborts on %s response without clearing auth', async (_name, response) => {
    const clearLocalAuth = mock(() => {});
    const loadOAuthState = mock(async () => 'oauth-state');

    const state = await completeOAuthLogoutPreflight({
      requestLogout: async () => response,
      clearLocalAuth,
      loadOAuthState,
    });

    expect(state).toBe('');
    expect(clearLocalAuth).not.toHaveBeenCalled();
    expect(loadOAuthState).not.toHaveBeenCalled();
  });

  test('aborts when the logout request fails', async () => {
    const clearLocalAuth = mock(() => {});
    const loadOAuthState = mock(async () => 'oauth-state');

    const state = await completeOAuthLogoutPreflight({
      requestLogout: async () => {
        throw new Error('network failure');
      },
      clearLocalAuth,
      loadOAuthState,
    });

    expect(state).toBe('');
    expect(clearLocalAuth).not.toHaveBeenCalled();
    expect(loadOAuthState).not.toHaveBeenCalled();
  });
});
