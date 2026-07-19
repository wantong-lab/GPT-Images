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
export function normalizeImagePublicOrigin(raw: string): string | null {
  const value = raw.trim()
  if (!value) return null

  try {
    const parsed = new URL(value)
    if (
      parsed.protocol !== 'https:' ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      (parsed.pathname !== '' && parsed.pathname !== '/')
    ) {
      return null
    }
    return `https://${parsed.host}`
  } catch {
    return null
  }
}

export type ImageIntegrationSettingsPayload = {
  image_generation_enabled: boolean
  image_generation_public_url: string
  expected_current_revision: number
  expected_candidate_version: number
  web_service_key?: string
  worker_service_key?: string
}

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function buildImageIntegrationSettingsPayload(
  enabled: unknown,
  publicURL: string,
  expectedCurrentRevision: number,
  expectedCandidateVersion: number,
  serviceKeys?: { web: string; worker: string }
): ImageIntegrationSettingsPayload | null {
  const normalized = normalizeImagePublicOrigin(publicURL)
  if (
    !normalized ||
    !Number.isSafeInteger(expectedCurrentRevision) ||
    expectedCurrentRevision < 0 ||
    !Number.isSafeInteger(expectedCandidateVersion) ||
    expectedCandidateVersion < 0 ||
    (serviceKeys && (!serviceKeys.web || !serviceKeys.worker))
  ) return null

  return {
    image_generation_enabled: enabled === true,
    image_generation_public_url: normalized,
    expected_current_revision: expectedCurrentRevision,
    expected_candidate_version: expectedCandidateVersion,
    ...(serviceKeys
      ? { web_service_key: serviceKeys.web, worker_service_key: serviceKeys.worker }
      : {}),
  }
}

export function isImageGenerationSidebarEnabled(config: unknown): boolean {
  if (!isRecord(config) || !isRecord(config.chat)) return false
  return config.chat.enabled === true && config.chat.image_generation === true
}

function isUserSidebarFlagAllowed(value: unknown): boolean {
  if (value === undefined || value === null) return true
  return value === true || value === 'true' || value === 1 || value === '1'
}

export function isImageGenerationUserAllowed(config: unknown): boolean {
  if (!isRecord(config) || config.chat === undefined) return true
  if (!isRecord(config.chat)) return false
  return (
    isUserSidebarFlagAllowed(config.chat.enabled) &&
    isUserSidebarFlagAllowed(config.chat.image_generation)
  )
}

export function canUseImageGeneration(
  role: unknown,
  integrationReady: unknown,
  modelReady: unknown
): boolean {
  if (integrationReady !== true) return false
  if (role === 10 || role === 100) return true
  return role === 1 && modelReady === true
}

export function canConfigureImageIntegration(role: unknown): boolean {
  return role === 100
}
