import { Badge, Button, Chip, Icon, IconButton, Link, Notice, Stack, Status, tip, type StatusRole } from '@omniviewdev/kit';
import { useEffect, useState, type ReactNode } from 'react';

import { loginRefused } from '../sources';
import { SOURCES_PAGE } from '../sources/facts';
import { copy } from '../useRelease';
import { amount } from '../views/words';

import type { Refused } from './ask';
import styles from './charts.module.css';
import { HUB, isHub, isRegistry, type CatalogChart, type Change, type Fits, type HubFacts } from './model';

/** What a chart is beside its name. */
export const ChartChips = ({ library, deprecated, children }: { readonly library: boolean; readonly deprecated: boolean; readonly children?: ReactNode }) =>
  <span className={styles.chips}>{children}{library && <Chip size="small" tone="muted">Library</Chip>}{deprecated && <Chip size="small" tone="warning">Deprecated</Chip>}</span>;

/** How the installed releases of a chart stand to it. */
function InstalledMark({ installed, update }: { readonly installed: number; readonly update: boolean }) {
  if (!installed) return null;
  return update ? <Chip size="small" tone="info" icon="arrow-up" tip={`${installed} installed, some older`}>Update</Chip> : <Chip size="small" tone="success" icon="check" tip={`${installed} installed`}>Installed</Chip>;
}

/** The repository of a chart on Artifact Hub, and its host. The mark is about these two, and never about the name that a publisher gives itself. The host is there whole, so the name of the repository goes where the host says it, or `named`: the name of the publisher stands beside it. */
export function Repository({ hub: { repository, host, verified, publisher }, named = false }: { readonly hub: HubFacts; readonly named?: boolean }) {
  const told = (named && publisher === repository) || host.split('.').includes(repository);
  return <span className={styles.by} {...tip(`${publisher} · ${repository} · ${host}`)}>{!told && <span className={styles.repository}>{repository}</span>}{verified && <span className={styles.tick} role="img" aria-label="Verified publisher" {...tip('Verified publisher')}><Icon name="badge-check" size={12} /></span>}<span className={styles.host}><bdi dir="ltr">{host}</bdi></span></span>;
}
/** With fewer nobody can tell anything from them. */
const FEW = 10;
const starsOf = (stars: number) => stars < FEW ? undefined : amount(stars);
export const Stars = ({ stars }: Pick<HubFacts, 'stars'>) => starsOf(stars) ? <span className={styles.by} role="img" aria-label={`${starsOf(stars) ?? ''} stars`}><Icon name="star" size={12} />{starsOf(stars)}</span> : null;
const HubMarks = ({ hub: { official, signed } }: { readonly hub: HubFacts }) => <>{official && <Chip size="small" tone="info">Official</Chip>}{signed && <Badge icon="fingerprint" label="Signed, not verified" focusable={false} />}</>;

/** What a chart is, and how the installed releases stand to it. */
export const Marks = ({ chart: { library, deprecated, installed, update, hub } }: { readonly chart: CatalogChart }) => <ChartChips library={library} deprecated={deprecated}><InstalledMark installed={installed} update={update} />{hub && <HubMarks hub={hub} />}</ChartChips>;

const fitRoles: Readonly<Record<Fits, StatusRole>> = { yes: 'healthy', no: 'error', unstated: 'stopped', unknown: 'stopped' };
/** The Kubernetes that the chart asks for, and whether that of the cluster is one of them. */
export function KubeFit({ fits, kube, cluster }: { readonly fits: Fits; readonly kube?: string | undefined; readonly cluster?: string | undefined }) {
  const role = fitRoles[fits], asks = kube ?? (fits === 'unstated' ? 'any' : 'unknown');
  return role === 'progress' ? null : <span {...tip(cluster && `Cluster: ${cluster}`)}><Status role={role}>{fits === 'no' ? `Needs Kubernetes ${kube ?? ''}`.trim() : `Kubernetes: ${asks}`}</Status></span>;
}

const marks = { added: { icon: 'plus', tone: 'success', label: 'Added' }, changed: { icon: 'pencil', tone: 'info', label: 'Changed' }, removed: { icon: 'minus', tone: 'error', label: 'Removed' } } as const;
export const ChangeMark = ({ change }: { readonly change: Change['change'] }) => <Badge {...marks[change]} focusable={false} />;

/** A text that a person takes along. The host has no way for a plugin to open an address. */
export function Copied({ text, label, children }: { readonly text: string; readonly label: string; readonly children?: ReactNode }) {
  const [said, say] = useState<string>();
  return <span className={styles.copied}><span className={styles.clip}>{children ?? text}</span><IconButton icon={said === 'Copied' ? 'check' : 'copy'} size="row" label={said ? `${said}: ${label}` : `Copy ${label}`} onClick={() => { void copy(text).then(() => { say('Copied'); }, () => { say('Copy failed'); }); }} /></span>;
}

function faultWords({ code, field, message }: Refused, source: string): { readonly title: string; readonly tone: 'warning' | 'error' } {
  // No login was sent, so none was refused.
  if (field === '/login') return { tone: 'warning', title: message };
  switch (code) {
    case 'CONFLICT': return { tone: 'error', title: field === '/source' ? 'Source changed' : field === '/version' || field === '/name' ? 'Package is another chart' : 'Digest does not match' };
    case 'NOT_FOUND': return { tone: 'warning', title: field === '/source' || field === '/repository' ? isHub(source) ? 'Artifact Hub removed' : 'Source removed' : field === '/name' ? 'Chart not found' : 'Version not found' };
    case 'UNAUTHORIZED': return { tone: 'warning', title: loginRefused(isRegistry(source) ? 'registry' : 'repository') };
    case 'UNAVAILABLE': if (isHub(source) && message.startsWith('Artifact Hub')) return { tone: 'warning', title: message.replace(/\.$/, '') };
      return { tone: 'warning', title: 'Source not responding' };
    case 'CONNECTION_ERROR': case 'TIMEOUT': return { tone: 'warning', title: 'Source not responding' };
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
  return <Notice tone={tone} live="status" title={title} actions={<Stack direction="row" align="center" gap={8}>{children}{(refused.code !== 'CONFLICT' || refused.field === '/source') && <Link to={{ page: SOURCES_PAGE, params: { source: isHub(source) ? HUB : source } }}>Open source</Link>}<Button size="compact" icon="refresh" onClick={retry}>Retry</Button></Stack>} />;
}

/** Links in a dialog: one that is followed closes it, as its page can open in another tab, where a dialog that stays in this one holds the whole window. Enter on a link is a click too. */
export const Leading = ({ close, children }: { readonly close: () => void; readonly children: ReactNode }) =>
  <div role="presentation" onClick={({ target }) => { if (target instanceof Element && target.closest('a')) close(); }}>{children}</div>;
