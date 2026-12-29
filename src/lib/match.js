import { profileAccount, profileRoles } from './profile.js';

const SSO_ROLE = /^AWSReservedSSO_(.+)_[0-9a-f]+$/;

/** `AWSReservedSSO_ReadOnly_0123abcd` → `readonly`, `path/Admin` → `admin`. */
export function normalizeRoleName(role) {
  const value = String(role ?? '').trim();
  const sso = SSO_ROLE.exec(value);
  return (sso ? sso[1] : value.split('/').pop()).toLowerCase();
}

/**
 * The profile for the detected console identity; on several profiles per account, the one whose role matches.
 * `certain` is false when the identity fits more than one of them, so the pick is good enough for a label only.
 */
export function resolveProfile(profiles, identity) {
  if (!identity?.accounts?.length) return { profile: null, certain: false };
  const candidates = profiles.filter((profile) => identity.accounts.includes(profileAccount(profile)));
  if (candidates.length <= 1) return { profile: candidates[0] ?? null, certain: candidates.length === 1 };
  const role = normalizeRoleName(identity.role);
  if (!role) return { profile: candidates[0], certain: false };
  const byRole = candidates.find((profile) => profileRoles(profile).some((name) => normalizeRoleName(name) === role));
  if (byRole) return { profile: byRole, certain: true };
  // An IAM user session carries the user name here, which no profile stores, so a profile that names no role fits best.
  const roleless = candidates.filter((profile) => !profileRoles(profile).length);
  return { profile: roleless[0] ?? candidates[0], certain: roleless.length === 1 && !SSO_ROLE.test(identity.role) };
}

export function matchProfile(profiles, identity) {
  return resolveProfile(profiles, identity).profile;
}
