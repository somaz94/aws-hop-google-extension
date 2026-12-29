import { t } from '../i18n/index.js';
import { normalizeProfile, profileAccount, profileTarget, validateProfile } from '../lib/profile.js';
import { looksLikeAesr, profilesFromAesr } from './aesr.js';
import { profilesFromAwsConfig } from './awsConfig.js';
import { profilesFromJson } from './json.js';

// A JSON export is restored as it is; a CLI config often lists one account under several profiles.
const PARSERS = Object.freeze({
  json: { parse: profilesFromJson, dedupe: false },
  'aws-config': { parse: profilesFromAwsConfig, dedupe: true },
  aesr: { parse: profilesFromAesr, dedupe: true },
});

/**
 * `{` is always JSON; `[` is JSON only if it parses, since `[profile x]` also opens an INI file.
 * An INI file is an aws-extend-switch-roles config when it uses that extension's own keys.
 */
export function detectFormat(text) {
  const trimmed = String(text ?? '').trimStart();
  if (trimmed.startsWith('{')) return 'json';
  if (trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch {
      // An INI file; decided below.
    }
  }
  return looksLikeAesr(trimmed) ? 'aesr' : 'aws-config';
}

/** Negative when `a` is the better name to keep: any name over `default`, then the shorter (`shop` over `terraform-shop`). */
const preferred = (a, b) => (a.name === 'default') - (b.name === 'default') || a.name.length - b.name.length;

/** Keeps one profile per sign-in target; the others are reported as skipped. */
export function dedupeProfiles(profiles) {
  const groups = new Map();
  for (const profile of profiles) {
    const key = profileTarget(profile);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(profile);
  }
  const kept = [];
  const skipped = [];
  for (const members of groups.values()) {
    const keep = members.reduce((best, profile) => (preferred(profile, best) < 0 ? profile : best));
    kept.push(keep);
    for (const profile of members) {
      if (profile !== keep) skipped.push({ name: profile.name, reason: t('import.skip.duplicate', { name: keep.name }) });
    }
  }
  return { profiles: kept, skipped };
}

/** Parses, normalizes and validates; invalid entries land in `skipped` with the reason, never in `profiles`. */
export function importProfiles(text, { format = detectFormat(text), idFactory } = {}) {
  const parser = PARSERS[format];
  if (!parser) throw new Error(t('import.error.format', { format }));
  const parsed = parser.parse(text);
  const valid = [];
  const skipped = [...parsed.skipped];
  for (const raw of parsed.profiles) {
    const profile = normalizeProfile(raw, idFactory ? { idFactory } : undefined);
    const errors = validateProfile(profile);
    if (errors.length) skipped.push({ name: profile.name || t('import.unnamed'), reason: errors.map((e) => e.message).join('; ') });
    else valid.push(profile);
  }
  const settings = parsed.settings ?? null;
  if (!parser.dedupe) return { profiles: valid, skipped, settings };
  const deduped = dedupeProfiles(valid);
  return { profiles: deduped.profiles, skipped: [...skipped, ...deduped.skipped], settings };
}

const naturalKey = (profile) => `${profile.provider}\u0000${profile.name.toLowerCase()}`;

/** An update from an import keeps the tag, color, group and protection set in AWS Hop unless the import sets them. */
function keepEdits(current, incoming) {
  return {
    ...incoming,
    id: current.id,
    tag: incoming.tag || current.tag,
    color: incoming.color ?? current.color,
    group: incoming.group || current.group,
    guarded: incoming.guarded || current.guarded,
  };
}

/** The profile in `profiles` for the same AWS account as `profile`, the one with the same name first; undefined when there is none. */
function sameAccountAs(profiles, profile) {
  const account = profileAccount(profile);
  if (!account) return undefined;
  const siblings = profiles.filter((other) => profileAccount(other) === account);
  return siblings.find((other) => other.name.toLowerCase() === profile.name.toLowerCase()) ?? siblings[0];
}

/**
 * Incoming profiles replace existing ones with the same id, or else the same sign-in method and name.
 * One that signs in to the same place as an existing profile under another name is left out and
 * reported in `existing`, so importing the same config twice never doubles the list. A second sign-in
 * method for an account in the list copies its tag, color, group and protection. `outcomes` says,
 * per incoming profile and in its order, what happened to it: `added`, `updated` or `exists` (with `as`).
 */
export function mergeProfiles(current, incoming) {
  const merged = [...current];
  const byId = new Map(merged.map((profile, index) => [profile.id, index]));
  const byKey = new Map(merged.map((profile, index) => [naturalKey(profile), index]));
  const byTarget = new Map(merged.map((profile) => [profileTarget(profile), profile]));
  let added = 0;
  let updated = 0;
  const existing = [];
  const outcomes = [];
  for (const profile of incoming) {
    const index = byId.get(profile.id) ?? byKey.get(naturalKey(profile));
    if (index !== undefined) {
      merged[index] = keepEdits(merged[index], profile);
      byTarget.set(profileTarget(merged[index]), merged[index]);
      updated += 1;
      outcomes.push({ profile, status: 'updated' });
    } else if (byTarget.has(profileTarget(profile))) {
      const as = byTarget.get(profileTarget(profile)).name;
      existing.push({ name: profile.name, reason: t('import.skip.exists', { name: as }) });
      outcomes.push({ profile, status: 'exists', as });
    } else {
      byId.set(profile.id, merged.length);
      byKey.set(naturalKey(profile), merged.length);
      byTarget.set(profileTarget(profile), profile);
      const sibling = sameAccountAs(current, profile);
      merged.push(sibling ? { ...keepEdits(sibling, profile), id: profile.id } : profile);
      added += 1;
      outcomes.push({ profile, status: 'added' });
    }
  }
  return { profiles: merged, added, updated, existing, outcomes };
}

/** The current profiles that replacing the list with `incoming` would drop: none of them matches by id, method and name, or sign-in target. */
export function droppedByReplace(current, incoming) {
  const ids = new Set(incoming.map((profile) => profile.id));
  const keys = new Set(incoming.map(naturalKey));
  const targets = new Set(incoming.map(profileTarget));
  return current.filter((profile) => !ids.has(profile.id) && !keys.has(naturalKey(profile)) && !targets.has(profileTarget(profile)));
}

/** The parsed accounts left selected in the preview; `nothingSelected` when there were some and every one was cleared. */
export function selectImported(result, excluded) {
  const profiles = result.profiles.filter((_, index) => !excluded.has(index));
  return { profiles, nothingSelected: result.profiles.length > 0 && profiles.length === 0 };
}
