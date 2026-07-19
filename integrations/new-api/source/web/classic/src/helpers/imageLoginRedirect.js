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

export const IMAGE_SSO_AUTHORIZE_PATH = '/api/image-sso/authorize';
const IMAGE_SSO_PENDING_KEY = 'newapi_image_sso_login';

export const imageLoginRedirect = (searchParams) =>
  searchParams?.get('redirect') === IMAGE_SSO_AUTHORIZE_PATH
    ? IMAGE_SSO_AUTHORIZE_PATH
    : null;

export const rememberImageLoginRedirect = (searchParams) => {
  const target = imageLoginRedirect(searchParams);
  if (!target) return null;
  try {
    window.sessionStorage.setItem(IMAGE_SSO_PENDING_KEY, target);
  } catch (_error) {
    void _error;
  }
  return target;
};

export const consumeImageLoginRedirect = () => {
  try {
    const target = window.sessionStorage.getItem(IMAGE_SSO_PENDING_KEY);
    window.sessionStorage.removeItem(IMAGE_SSO_PENDING_KEY);
    return target === IMAGE_SSO_AUTHORIZE_PATH ? target : null;
  } catch (_error) {
    void _error;
    return null;
  }
};

export const completeImageLoginRedirect = (searchParams, location) => {
  const target = imageLoginRedirect(searchParams) || consumeImageLoginRedirect();
  if (!target) return false;
  try {
    window.sessionStorage.removeItem(IMAGE_SSO_PENDING_KEY);
  } catch (_error) {
    void _error;
  }
  location.assign(target);
  return true;
};
