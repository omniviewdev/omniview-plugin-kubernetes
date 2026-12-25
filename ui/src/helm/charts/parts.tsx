import { Badge, Button, Chip, IconButton, Link, Notice, Stack, Status, type StatusRole } from '@omniviewdev/kit';
import { useEffect, useState, type ReactNode } from 'react';

import { loginRefused } from '../sources';
import { SOURCES_PAGE } from '../sources/facts';
import { copy } from '../useRelease';

import type { Refused } from './ask';
import styles from './charts.module.css';
import { isRegistry, type Change, type Fits } from './model';

/** What a chart is beside its name. */
export const ChartChips = ({ library, deprecated, children }: { readonly library: boolean; readonly deprecated: boolean; readonly children?: ReactNode }) =>
  <span className={styles.chips}>{children}{library && <Chip size="small" tone="muted">Library</Chip>}{deprecated && <Chip size="small" tone="warning">Deprecated</Chip>}</span>;

/** How the installed releases of a chart stand to it. */
export function InstalledMark({ installed, update }: { readonly installed: number; readonly update: boolean }) {
  if (!installed) return null;
  return update ? <Chip size="small" tone="info" icon="arrow-up" tip={`${installed} installed, one of them older`}>Update</Chip> : <Chip size="small" tone="success" icon="check" tip={`${installed} installed`}>Installed</Chip>;
}

const fitWords: Readonly<Record<Fits, { readonly role: StatusRole; readonly word: string }>> = { yes: { role: 'healthy', word: 'Fits' }, no: { role: 'error', word: 'Does not fit' }, unstated: { role: 'stopped', word: 'No range stated' }, unknown: { role: 'stopped', word: 'Unknown' } };
/** Whether the chart allows the Kubernetes of this cluster. */
export function KubeFit({ fits, kube, cluster }: { readonly fits: Fits; readonly kube?: string | undefined; readonly cluster?: string | undefined }) {
  const { role, word } = fitWords[fits];
  return role === 'progress' ? null : <Status role={role}>{fits === 'no' ? `Needs ${kube ?? 'another version'}` : fits === 'yes' ? `Fits ${cluster ?? ''}`.trim() : word}</Status>;
}

const marks = { added: { icon: 'plus', tone: 'success', label: 'Added' }, changed: { icon: 'pencil', tone: 'info', label: 'Changed' }, removed: { icon: 'minus', tone: 'error', label: 'Removed' } } as const;
export const ChangeMark = ({ change }: { readonly change: Change['change'] }) => <Badge {...marks[change]} focusable={false} />;

/** A text that a person takes along. The host has no way for a plugin to open an address. */
export function Copied({ text, label, children }: { readonly text: string; readonly label: string; readonly children?: ReactNode }) {
  const [said, say] = useState<string>();
  return <span className={styles.copied}><span className={styles.clip}>{children ?? text}</span><IconButton icon={said === 'Copied' ? 'check' : 'copy'} size="row" label={said ? `${said}: ${label}` : `Copy ${label}`} onClick={() => { void copy(text).then(() => { say('Copied'); }, () => { say('Copy failed'); }); }} /></span>;
}

function faultWords({ code, field, message }: Refused, source: string): { readonly title: string; readonly tone: 'warning' | 'error' } {
  switch (code) {
    case 'CONFLICT': return { tone: 'error', title: field === '/source' ? 'Source changed' : field === '/version' ? 'Package is another chart' : 'Digest does not match' };
    case 'NOT_FOUND': return { tone: 'warning', title: field === '/source' || field === '/repository' ? 'Source removed' : field === '/name' ? 'Chart not found' : 'Version not found' };
    case 'UNAUTHORIZED': return { tone: 'warning', title: loginRefused(isRegistry(source) ? 'registry' : 'repository') };
    case 'UNAVAILABLE': case 'CONNECTION_ERROR': case 'TIMEOUT': return { tone: 'warning', title: 'Source not responding' };
    case 'RESOURCE_LIMIT': return { tone: 'warning', title: 'Package too large' };
    case 'UNSUPPORTED': return { tone: 'warning', title: 'Package not readable' };
    default: return { tone: 'warning', title: message.replace(/\.$/, '') };
  }
}
/** What a slow server is asked, once a person can wonder. */
export function Waiting({ children, stop }: { readonly children: string; readonly stop: () => void }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => { const timer = window.setTimeout(() => { setSlow(true); }, 1000); return () => { window.clearTimeout(timer); }; }, []);
  return slow && <Stack direction="row" align="center" gap={8}><Status role="progress">{children}</Status><Button size="compact" icon="square" onClick={stop}>Stop</Button></Stack>;
}
/** Why there is nothing to read, and what to do next. */
export function Fault({ refused, source, retry, children }: { readonly refused: Refused; readonly source: string; readonly retry: () => void; readonly children?: ReactNode }) {
  const { title, tone } = faultWords(refused, source);
  return <Notice tone={tone} live="status" title={title} actions={<Stack direction="row" align="center" gap={8}>{children}{(refused.code !== 'CONFLICT' || refused.field === '/source') && <Link to={{ page: SOURCES_PAGE, params: { source } }}>Open source</Link>}<Button size="compact" icon="refresh" onClick={retry}>Retry</Button></Stack>} />;
}

/** Links in a dialog: one that is followed closes it, as its page can open in another tab, where a dialog that stays in this one holds the whole window. Enter on a link is a click too. */
export const Leading = ({ close, children }: { readonly close: () => void; readonly children: ReactNode }) =>
  <div role="presentation" onClick={({ target }) => { if (target instanceof Element && target.closest('a')) close(); }}>{children}</div>;
