import { useCallback, useState } from 'react';

/**
 * The Secrets that the cluster refused to let the person read, by name, and how a value that finds one refused says so. A Secret that the cluster refuses is refused for every one of its keys, so the refusal is the section's and not one row's.
 */
export function useRefusedSecrets(): { readonly refused: ReadonlySet<string>; readonly onRefused: (secret: string) => void } {
  const [refused, setRefused] = useState<ReadonlySet<string>>(() => new Set());
  const onRefused = useCallback((secret: string) => {
    setRefused((current) => (current.has(secret) ? current : new Set(current).add(secret)));
  }, []);
  return { refused, onRefused };
}
