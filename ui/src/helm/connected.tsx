import { EmptyState } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { ReactNode } from 'react';

import { ALL_RELEASES_PAGE } from './releases';
import { useReach } from './source';
import { usePageConnection } from './useRelease';
import styles from './views/views.module.css';

/** The connection that carries the reads of a page about this computer. `missing`: what the page says in place of an answer that will not come, with the way out. */
export function useCarried(context: CustomPageContextV1) {
  const connection = usePageConnection(context), { id, label, pending, unchosen } = connection, { readiness: { connect }, reach } = useReach(context.plugin, id, id !== undefined), { openPage } = context;
  const say = (title: string, action: string, onSelect: () => void): ReactNode => <div className={styles.message}><EmptyState icon="plug" title={title} action={{ label: action, onSelect }} /></div>;
  const missing = id === undefined ? pending ? undefined : say(unchosen ?? 'Connection removed', 'All releases', () => { openPage?.({ page: ALL_RELEASES_PAGE }); })
    : reach === 'there' ? undefined : say(`${label || 'Cluster'} not connected`, 'Connect', () => { void connect(); });
  return { ...connection, reach, missing };
}
