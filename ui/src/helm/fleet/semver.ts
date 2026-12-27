// The order of two versions as Semantic Versioning has it, for versions that run in different clusters. What a source has is compared by the backend.

type Version = { readonly numbers: readonly [number, number, number]; readonly before: readonly string[] };
export function versionOf(text: string): Version | undefined {
  const [, major, minor, patch, before] = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text) ?? [];
  return major === undefined ? undefined : { numbers: [Number(major), Number(minor ?? 0), Number(patch ?? 0)], before: before?.split('.') ?? [] };
}
const isNumber = (part: string) => /^\d+$/.test(part);
function comparePart(a: string, b: string): number {
  if (isNumber(a) && isNumber(b)) return Number(a) - Number(b);
  return isNumber(a) ? -1 : isNumber(b) ? 1 : a < b ? -1 : a > b ? 1 : 0;
}
/** Negative: `a` is older. A text that is no version is older than every version, so it is never the newest. */
export function compareVersions(a: string, b: string): number {
  const one = versionOf(a), other = versionOf(b);
  if (!one || !other) return one ? 1 : other ? -1 : a < b ? -1 : a > b ? 1 : 0;
  for (const [index, number] of one.numbers.entries()) if (number !== other.numbers[index]) return number - (other.numbers[index] ?? 0);
  // A pre-release comes before its release.
  if (!one.before.length || !other.before.length) return other.before.length - one.before.length;
  for (let index = 0; index < Math.max(one.before.length, other.before.length); index += 1) {
    const [left, right] = [one.before[index], other.before[index]];
    if (left === undefined || right === undefined) return left === undefined ? -1 : 1;
    const order = comparePart(left, right);
    if (order) return order;
  }
  return 0;
}
export const isPreRelease = (text: string) => (versionOf(text)?.before.length ?? 0) > 0;
