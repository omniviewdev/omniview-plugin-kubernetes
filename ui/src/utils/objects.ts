/**
 * Find a value in an object by a list of keys.
 */
export function findValueByKeys<T>(obj: T, keys: string[]): string {
  for (const key of keys) {
    let currentObject: unknown = obj;
    const keyParts = key.split('.');
    let found = true;

    for (const part of keyParts) {
      if (currentObject && typeof currentObject === 'object' && part in currentObject) {
        currentObject = (currentObject as Record<string, unknown>)[part];
      } else {
        found = false;
        break;
      }
    }

    if (found) {
      // Ensuring the found value is a string before returning it.
      // If the value is not a string, you might want to return a string representation or handle it differently
      return typeof currentObject === 'string' ? currentObject : '';
    }
  }
  return '';
}

export function hasKey<T>(obj: T, key: string): boolean {
  let current: unknown = obj;
  for (const part of key.split('.')) {
    if (typeof current !== 'object' || current === null || !(part in current)) return false;
    current = (current as Record<string, unknown>)[part];
  }
  return true;
}

export function containsKey(obj: Record<string, string> | undefined, key: string): boolean {
  if (!obj) return false;
  return key in obj;
}

export function containsKeyWithPrefix(
  obj: Record<string, string> | undefined,
  prefix: string,
): boolean {
  if (!obj) return false;
  return Object.keys(obj).some((key) => key.startsWith(prefix));
}
