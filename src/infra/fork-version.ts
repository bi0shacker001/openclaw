/** Pure helpers for OMW fork release versions. */

export type ForkVersion = {
  version: string;
  dateCore: string;
  year: number;
  month: number;
  day: number;
  /** Full official upstream version, or null for legacy `-omw.N` versions (upstream prerelease lost). */
  upstream: string | null;
  revision: number;
  legacy: boolean;
};

const DATE = String.raw`([1-9]\d{3})\.(1[0-2]|[1-9])\.([12]\d|3[01]|[1-9])`;
const PRERELEASE = String.raw`(?:alpha|beta)\.[1-9]\d*|[1-9]\d*`;
const FORK_RE = new RegExp(String.raw`^${DATE}(?:-(${PRERELEASE})\.omw|-omw)\.([1-9]\d*)$`, "u");
const UPSTREAM_RE = new RegExp(String.raw`^${DATE}(?:-(${PRERELEASE}))?$`, "u");

function numbersAreSafe(prerelease: string | undefined): boolean {
  return (prerelease?.match(/\d+/gu) ?? []).every((n) => Number.isSafeInteger(Number(n)));
}

export function parseForkVersion(value: string): ForkVersion | null {
  const match = FORK_RE.exec(value);
  if (!match) {
    return null;
  }
  const [, year, month, day, prerelease, rev] = match;
  const revision = Number(rev);
  if (!Number.isSafeInteger(revision) || !numbersAreSafe(prerelease)) {
    return null;
  }
  const dateCore = `${year}.${month}.${day}`;
  return {
    version: value,
    dateCore,
    year: Number(year),
    month: Number(month),
    day: Number(day),
    upstream: prerelease === undefined ? null : `${dateCore}-${prerelease}`,
    revision,
    legacy: prerelease === undefined,
  };
}

export function isForkVersion(value: string): boolean {
  return parseForkVersion(value) !== null;
}

/**
 * Format an OMW version from an exact official upstream release version.
 * `legacyBridge` is a temporary option that emits the legacy `YYYY.M.D-omw.N` form
 * (dropping the upstream prerelease) so older updaters accept the bridge release.
 * Stable upstream versions have no prerelease to preserve and always use that form.
 */
export function formatForkVersion(
  upstream: string,
  revision: number,
  options: { legacyBridge?: boolean } = {},
): string {
  const match = UPSTREAM_RE.exec(upstream);
  if (!match || !numbersAreSafe(match[4])) {
    throw new Error("Invalid upstream OpenClaw release version");
  }
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new Error("Invalid OMW revision");
  }
  const core = `${match[1]}.${match[2]}.${match[3]}`;
  if (options.legacyBridge === true || match[4] === undefined) {
    return `${core}-omw.${revision}`;
  }
  return `${upstream}.omw.${revision}`;
}
