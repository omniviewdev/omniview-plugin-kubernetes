import type { Binding, BindingProjection, DataPhase, DataState } from '@omniviewdev/runtime/ui/v2';
import { vi } from 'vitest';

import { decodeInspection } from './decode';
import type { Inspection } from './model';

// Test support only: nothing in the pages imports this file. The goldens of the viewer (`fixtures/*.json`) are what the backend answers for the objects of its own tests (`go test ./pkg/plugin/resource -run TestInspectionGoldens`, rewritten with
// `-update-certificate-goldens`), so the page is held to the backend's own words.

const GOLDEN_FILES = import.meta.glob<unknown>('./fixtures/*.json', { eager: true, import: 'default' });

/** The state of a binding, as the host tells it: followed (`live`) and whole (`complete`) unless a test says otherwise. */
export const dataState = (phase: DataPhase, over: Partial<DataState> = {}): DataState => ({ phase, freshness: 'live', coverage: 'complete', source: { owner: 'test', key: 'test-key' }, ...over });

/** What a fake `useBinding` tells for the bindings of one source: held, so that nothing in it changes unless a test serves another, as the runtime's does not. */
export type FakeAnswer = { readonly data?: unknown; readonly state: DataState; /** The delivery the data came from; goes up on each delivered answer. */ readonly generation?: number };

/** A binding a render asked the fake for, with the projection of its reader. */
export type FakeAsk = { readonly binding: Binding; readonly projection: BindingProjection | undefined };

/**
 * A fake of the runtime's `useBinding` for the tests of what a page does with the host's answer (`mockImplementation(fake.use as never)`): it tells every binding of a source the answer served for the source, and `loading` until one is. A binding
 * that is `undefined` is idle and is not recorded: `asked` is what the page named, in order. `refresh` is what the page calls to ask the host to read again.
 */
export function fakeBindings() {
  const answers: Partial<Record<Binding['source'], FakeAnswer>> = {};
  const asked: FakeAsk[] = [];
  const refresh = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  return {
    asked,
    refresh,
    serve: (source: Binding['source'], answer: FakeAnswer): void => {
      answers[source] = answer;
    },
    use: (binding: Binding | undefined, projection?: BindingProjection) => {
      if (binding === undefined) {
        return { data: undefined, state: dataState('idle'), generation: 0, refresh };
      }

      asked.push({ binding, projection });
      const answer = answers[binding.source];
      return { data: answer?.data, state: answer?.state ?? dataState('loading'), generation: answer?.generation ?? 0, refresh };
    },
  };
}

export type FakeBindings = ReturnType<typeof fakeBindings>;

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
