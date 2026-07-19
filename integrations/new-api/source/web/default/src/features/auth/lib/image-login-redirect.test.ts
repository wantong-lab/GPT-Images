import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  IMAGE_SSO_AUTHORIZE_PATH,
  beginImageLogin,
  consumeImageLoginRedirect,
  imageLoginRedirect,
  rememberImageLoginRedirect,
} from './image-login-redirect'

describe('default image login redirect', () => {
  test('accepts only the fixed image authorize return path', () => {
    assert.equal(
      imageLoginRedirect(IMAGE_SSO_AUTHORIZE_PATH),
      IMAGE_SSO_AUTHORIZE_PATH
    )
    for (const value of [
      'https://attacker.example',
      '//attacker.example',
      '/api/image-sso/authorize?request=secret',
      '/dashboard',
      null,
    ]) {
      assert.equal(imageLoginRedirect(value), null, String(value))
    }
  })

  test('persists and consumes only the fixed path across OAuth callbacks', () => {
    const values = new Map<string, string>()
    const originalWindow = globalThis.window
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        sessionStorage: {
          getItem: (key: string) => values.get(key) ?? null,
          removeItem: (key: string) => values.delete(key),
          setItem: (key: string, value: string) => values.set(key, value),
        },
      },
    })
    try {
      assert.equal(
        rememberImageLoginRedirect(IMAGE_SSO_AUTHORIZE_PATH),
        IMAGE_SSO_AUTHORIZE_PATH
      )
      assert.equal(consumeImageLoginRedirect(), IMAGE_SSO_AUTHORIZE_PATH)
      assert.equal(consumeImageLoginRedirect(), null)
      assert.equal(rememberImageLoginRedirect('https://attacker.example'), null)
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: originalWindow,
      })
    }
  })

  test('clears stale local auth only when starting the fixed image login', () => {
    const values = new Map<string, string>()
    const originalWindow = globalThis.window
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        sessionStorage: {
          getItem: (key: string) => values.get(key) ?? null,
          removeItem: (key: string) => values.delete(key),
          setItem: (key: string, value: string) => values.set(key, value),
        },
      },
    })
    let clearCount = 0
    try {
      assert.equal(
        beginImageLogin(IMAGE_SSO_AUTHORIZE_PATH, () => {
          clearCount += 1
        }),
        IMAGE_SSO_AUTHORIZE_PATH
      )
      assert.equal(clearCount, 1)
      assert.equal(consumeImageLoginRedirect(), IMAGE_SSO_AUTHORIZE_PATH)

      assert.equal(
        beginImageLogin('/dashboard', () => {
          clearCount += 1
        }),
        null
      )
      assert.equal(clearCount, 1)
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: originalWindow,
      })
    }
  })
})
