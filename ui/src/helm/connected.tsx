import { Button, EmptyState, Stack } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useResolvedResourceTarget } from '@omniviewdev/runtime/ui/v2';
import { useMemo, type ReactNode } from 'react';

import { refusalOf, type Subject } from './operate';
import { ALL_RELEASES_PAGE, RELEASE_TYPE, type ReleaseBinding } from './releases';
import { useReach } from './source';
import { usePageConnection } from './useRelease';
import styles from './views/views.module.css';

/** The connection that carries the reads of a page about this computer. `missing`: what the page says in place of an answer that will not come, with the way out. */
export function useCarried(context: CustomPageContextV1, aside?: { readonly label: string; readonly page: string; readonly params?: Readonly<Record<string, string>> | undefined }) {
  const connection = usePageConnection(context), { id, label, pending, unchosen } = connection, { readiness: { connect }, reach } = useReach(context.plugin, id, id !== undefined), { openPage } = context;
  const out = aside ?? { label: 'All releases', page: ALL_RELEASES_PAGE }, leave = () => { openPage?.({ page: out.page, params: out.params }); };
  const say = (title: string, action: string, onSelect: () => void, more?: ReactNode): ReactNode => <div className={styles.message}><EmptyState icon="plug" title={title} action={{ label: action, onSelect }} />{more}</div>;
  const missing = id === undefined ? pending ? undefined : say(unchosen ?? 'Connection removed', out.label, leave)
    : reach === 'there' ? undefined : say(`${label || 'Cluster'} not connected`, 'Connect', () => { void connect(); },
      // What the page says without the cluster is not taken away with it.
      aside && <Stack align="center"><Button variant="ghost" onClick={leave}>{aside.label}</Button></Stack>);
  return { ...connection, reach, missing };
}

/** The type of releases in one namespace, which is what an install is about: there is no release yet. */
export function useTypeIn(plugin: string, connection: string | undefined, namespace: string | undefined): { readonly subject?: Subject | undefined; readonly refused?: ReturnType<typeof refusalOf> | undefined } {
  return useTypeOver(plugin, connection, useMemo(() => namespace === undefined ? undefined : [{ dimension: 'namespace', match: 'oneOf' as const, values: [namespace] }], [namespace]));
}
/** The same over the scope of a list. */
export function useTypeOver(plugin: string, connection: string | undefined, scope: ReleaseBinding['scope'] | readonly [ReleaseBinding['scope'][0]] | undefined): { readonly subject?: Subject | undefined; readonly refused?: ReturnType<typeof refusalOf> | undefined } {
  const { data, error } = useResolvedResourceTarget({ pluginID: plugin, route: { connection: connection ?? '' }, type: RELEASE_TYPE, scope: scope ?? [], enabled: connection !== undefined && scope !== undefined });
  return useMemo(() => {
    if (!data) return { refused: error ? refusalOf(error) : undefined };
    const { route, provider, authority, type, scope } = data.target;
    return { subject: { route, typeTarget: { provider, authority, type, scope } } };
  }, [data, error]);
}
