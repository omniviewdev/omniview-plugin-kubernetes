import { decodeInspection } from './decode';
import type { Inspection } from './model';

// Test support only: nothing in the pages imports this file. The goldens of the viewer (`fixtures/*.json`) are what the backend answers for the objects of its own tests (`go test ./pkg/plugin/resource -run TestInspectionGoldens`, rewritten with
// `-update-certificate-goldens`), so the page is held to the backend's own words.

const GOLDEN_FILES = import.meta.glob<unknown>('./fixtures/*.json', { eager: true, import: 'default' });

/** The wire answer of a golden, as the host's value reader gives it. It is a copy: a test may change it. */
export function wireOf(name: string): unknown {
  const found = GOLDEN_FILES[`./fixtures/${name}.json`];
  if (found === undefined) {
    throw new Error(`There is no golden ${name}.`);
  }

  return structuredClone(found);
}

/** What the page reads of a golden. A golden that the page cannot read is a failure of the test that asks for it. */
export function inspectionOf(name: string): Inspection {
  const decoded = decodeInspection(wireOf(name));
  if (decoded === undefined) {
    throw new Error(`The golden ${name} is not an answer the page can read.`);
  }

  return decoded;
}

export const GOLDENS = [
  'chain-problems',
  'chain-real',
  'config-bundle',
  'mixed',
  'nothing',
  'pull',
  'requests-keys',
  'tls-broken',
  'tls-expired',
  'tls-many-names',
  'tls-mismatch',
  'tls-pair',
  'tls-rsa',
  'token-bound',
  'token-legacy',
] as const;
