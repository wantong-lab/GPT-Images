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

const USER_ROLE = 1;
const SUPER_ADMIN_ROLE = 100;

const isRecord = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const normalizeImagePublicOrigin = (value) => {
  const trimmed = String(value || '').trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      (parsed.pathname !== '' && parsed.pathname !== '/')
    ) {
      return null;
    }
    return `https://${parsed.host}`;
  } catch {
    return null;
  }
};

export const buildImageIntegrationSettingsPayload = (
  enabled,
  publicUrl,
  expectedCurrentRevision,
  expectedCandidateVersion,
  serviceKeys,
) => {
  const normalized = normalizeImagePublicOrigin(publicUrl);
  if (
    !normalized ||
    !Number.isSafeInteger(expectedCurrentRevision) ||
    expectedCurrentRevision < 0 ||
    !Number.isSafeInteger(expectedCandidateVersion) ||
    expectedCandidateVersion < 0 ||
    (serviceKeys && (!serviceKeys.web || !serviceKeys.worker))
  ) return null;

  return {
    image_generation_enabled: enabled === true,
    image_generation_public_url: normalized,
    expected_current_revision: expectedCurrentRevision,
    expected_candidate_version: expectedCandidateVersion,
    ...(serviceKeys
      ? { web_service_key: serviceKeys.web, worker_service_key: serviceKeys.worker }
      : {}),
  };
};

export const isImageGenerationSidebarEnabled = (config) => {
  if (!isRecord(config) || !isRecord(config.chat)) return false;
  return config.chat.enabled === true && config.chat.image_generation === true;
};

const isUserSidebarFlagAllowed = (value) => {
  if (value === undefined || value === null) return true;
  if (value === true || value === 'true' || value === 1 || value === '1') {
    return true;
  }
  return false;
};

export const isImageGenerationUserAllowed = (config) => {
  if (!isRecord(config) || config.chat === undefined) return true;
  if (!isRecord(config.chat)) return false;
  return (
    isUserSidebarFlagAllowed(config.chat.enabled) &&
    isUserSidebarFlagAllowed(config.chat.image_generation)
  );
};

export const canUseImageGeneration = (role, integrationReady, modelReady) => {
  if (integrationReady !== true) return false;
  if (role === 10 || role === SUPER_ADMIN_ROLE) return true;
  return role === USER_ROLE && modelReady === true;
};

export const canConfigureImageIntegration = (role) => role === SUPER_ADMIN_ROLE;

export const readStoredUserRole = (storage = globalThis.localStorage) => {
  try {
    const user = JSON.parse(storage?.getItem('user') || 'null');
    return typeof user?.role === 'number' ? user.role : null;
  } catch {
    return null;
  }
};

export const serializeImageGenerationSidebarStatus = (raw, enabled) => {
  let sidebar = {};
  try {
    const parsed = raw ? JSON.parse(raw) : {};
    if (isRecord(parsed)) sidebar = parsed;
  } catch {
    // A corrupt cache must not prevent the dedicated settings response from
    // replacing the local image-generation flag.
  }

  const chat = isRecord(sidebar.chat) ? sidebar.chat : {};
  return JSON.stringify({
    ...sidebar,
    chat: {
      ...chat,
      image_generation: enabled === true,
    },
  });
};
