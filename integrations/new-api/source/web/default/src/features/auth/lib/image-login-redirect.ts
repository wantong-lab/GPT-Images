/*
Copyright (C) 2023-2026 QuantumNous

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

export const IMAGE_SSO_AUTHORIZE_PATH = '/api/image-sso/authorize'
const IMAGE_SSO_PENDING_KEY = 'newapi_image_sso_login'

export function imageLoginRedirect(value: unknown): string | null {
  return value === IMAGE_SSO_AUTHORIZE_PATH ? IMAGE_SSO_AUTHORIZE_PATH : null
}

export function rememberImageLoginRedirect(value: unknown): string | null {
  const target = imageLoginRedirect(value)
  if (!target || typeof window === 'undefined') return null
  try {
    window.sessionStorage.setItem(IMAGE_SSO_PENDING_KEY, target)
  } catch {
    return null
  }
  return target
}

export function beginImageLogin(
  value: unknown,
  clearStaleUser: () => void
): string | null {
  const target = rememberImageLoginRedirect(value)
  if (target) clearStaleUser()
  return target
}

export function consumeImageLoginRedirect(): string | null {
  if (typeof window === 'undefined') return null
  try {
    const target = window.sessionStorage.getItem(IMAGE_SSO_PENDING_KEY)
    window.sessionStorage.removeItem(IMAGE_SSO_PENDING_KEY)
    return imageLoginRedirect(target)
  } catch {
    return null
  }
}
