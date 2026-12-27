import { jsonToValue } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { Choice } from './views/choice';
import { useValueHelp } from './valueHelp';

// Which names the editor offers while a person goes to another namespace or another cluster.

type Request = { readonly route: { readonly connection: string }; readonly action: string; readonly typeTarget?: { readonly scope: unknown } };
const host = vi.hoisted(() => ({ silent: false, targets: {} as Record<string, unknown> }));
vi.mock('@omniviewdev/runtime/ui/v2', async original => ({
  ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(),
  useResolvedResourceTarget: ({ route, type, scope, enabled }: { readonly route: Request['route']; readonly type: string; readonly scope: unknown; readonly enabled?: boolean }) => enabled === false ? {} : host.targets[JSON.stringify([route, type, scope])] ??= { data: { target: { route, provider: 'kubernetes', authority: 'a', type, scope } } },
  callAction: async ({ request: { route, action, typeTarget } }: { readonly request: Request }) => {
    if (action !== 'helm.release.choices') return jsonToValue({ name: 'web', version: '1.0.0', fields: [{ path: 'auth.existingSecret', type: 'string', typed: false, line: 1, from: 'values', required: false, enum: [] }], closed: [], trust: { digest: 'sha256:a', stated: 'matches', provenance: 'unsigned' }, files: [] });
    if (host.silent) throw new Error('silent');
    return jsonToValue({ storageClasses: [], ingressClasses: [], secrets: [`secret of ${route.connection} ${JSON.stringify(typeTarget?.scope).includes('pay') ? 'pay' : 'shop'}`] });
  },
}));
vi.mock('./host', async original => ({ ...await original<typeof import('./host')>(), useServerVersion: () => undefined }));
afterEach(() => { cleanup(); host.silent = false; });

const settle = () => act(async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); });
const choice = { source: 'repository', repository: 'lab', mark: 'm', chart: 'web', version: '1.0.0', reference: '', tag: '', digest: '' } as Choice;

it.each([['another namespace', { cluster: 'a', namespace: 'pay' }], ['another cluster', { cluster: 'b', namespace: 'shop' }]])('offers no Secret of the place before in %s', async (_, next) => {
  const { result, rerender } = renderHook(({ cluster, namespace }) => useValueHelp('kubernetes', cluster, choice, namespace), { initialProps: { cluster: 'a', namespace: 'shop' } });
  await settle();
  expect(JSON.stringify(result.current) ?? '').toContain('secret of a shop');
  host.silent = true;
  rerender(next);
  expect(JSON.stringify(result.current) ?? '').not.toContain('secret of a shop');
  await settle();
  expect(JSON.stringify(result.current) ?? '').not.toContain('secret of a shop');
});
