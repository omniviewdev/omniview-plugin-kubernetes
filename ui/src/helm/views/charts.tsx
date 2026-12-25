import { Button, Chip, CodeEditor, EmptyState, IconButton, InspectorPanel, ListRows, LoadingBody, Markdown, Notice, ResourceGlyph, SearchField, SectionCard, Stack, Status, Text } from '@omniviewdev/kit';
import { useState, type ReactNode } from 'react';

import type { Connection, ReleaseAct } from './facts';
import { releaseGlyph } from './objects';
import { brief } from './operations';
import styles from './views.module.css';
import { age, amount } from './words';

// The charts of a repository, and what is inside one of them. Nothing here knows why a person looks at them.

export type FoundChart = { readonly name: string; readonly version?: string | undefined; readonly description?: string | undefined; readonly deprecated: boolean };
/** The charts that match a search in the index on this machine. `none`: the index was never fetched. */
export type Found = { readonly state: 'reading' | 'failed' | 'none' } | { readonly state: 'ready'; readonly items: readonly FoundChart[]; /** How many match, listed or not. */ readonly matched: number; /** When the index was fetched. */ readonly refreshed?: string | undefined };
/** A text out of the package of a chart. */
export type ChartFile = { readonly state: 'reading' } | { readonly state: 'failed'; readonly reason: string } | { readonly state: 'ready'; readonly text: string };

/** An index can name a picture of a chart on any server, which would learn who looks. So every chart has the glyph of Helm. */
const Glyph = ({ connection }: { readonly connection: Connection }) => <ResourceGlyph {...releaseGlyph(connection)} size={20} tone="blue" />;

type ListProps = { readonly found: Found; readonly search: string; readonly searchFor: (text: string) => void; /** The newest version goes with it. */ readonly choose: (chart: string, version: string) => void; readonly connection: Connection; readonly now: string; readonly fetchAgain: () => void };
export function ChartList({ found, search, searchFor, choose, connection, now, fetchAgain }: ListProps) {
  const items = found.state === 'ready' ? found.items : [], more = found.state === 'ready' ? found.matched - items.length : 0;
  return <SectionCard title="Chart" count={found.state === 'ready' ? found.matched : undefined} meta={found.state === 'ready' && found.refreshed ? `Index ${age(found.refreshed, now)} old` : undefined}
    actions={found.state !== 'none' && <SearchField label="Find a chart" placeholder="Find a chart" size="row" value={search} onValueChange={searchFor} />}>
    {found.state === 'reading' ? <LoadingBody label="Charts" columns={2} />
      : found.state === 'none' ? <Stack pad={12}><EmptyState compact icon="archive" title="No index yet" action={{ label: 'Fetch index', onSelect: fetchAgain }} /></Stack>
      : found.state === 'failed' ? <Stack pad={12}><Notice tone="warning" title="Index not read" /></Stack>
      : !items.length ? <Stack pad={12}><EmptyState compact icon="search-x" title={search ? 'No matching chart' : 'No charts'} /></Stack>
      : <div className={styles.listed}><ListRows label="Charts" rows={items.map(({ name, version, description, deprecated }) => ({
        id: name, icon: <Glyph connection={connection} />, title: name, detail: description, onActivate: () => { choose(name, version ?? ''); },
        meta: <span className={styles.facts}>{deprecated && <Chip tone="warning">Deprecated</Chip>}{version}</span> }))} /></div>}
    {more > 0 && <div className={styles.inset}><Text tone="muted" variant="caption">{`+${amount(more)} more`}</Text></div>}
  </SectionCard>;
}
/** The chart that is chosen, and the way to another one. */
export const ChosenChart = ({ name, connection, change, children }: { readonly name: string; readonly connection: Connection; readonly change: () => void; /** What there is to read of it. */ readonly children?: ReactNode }) => <SectionCard title="Chart">
  <ListRows label="Chosen chart" rows={[{ id: name, icon: <Glyph connection={connection} />, title: name, aside: <>{children}<Button size="row" variant="ghost" onClick={change}>Change chart</Button></> }]} /></SectionCard>;

/** The readme of a chart is the text of a stranger. The kit draws no HTML and no picture of it. A plugin has no way to ask the host for a browser, so a link gives its address. */
export function Readme({ title, file, copy, close }: { readonly title: string; readonly file: ChartFile; readonly copy: ReleaseAct['copy']; readonly close: () => void }) {
  const [copied, setCopied] = useState<string>();
  return <section className={styles.readme} aria-label={`Readme of ${title}`}><InspectorPanel title={title} meta="Readme" icon="file-text" onClose={close}>
    <Stack gap={12}>
      {copied && <div role="status"><Status role="info">{copied}</Status></div>}
      {file.state === 'reading' ? <LoadingBody label="Readme" columns={1} /> : file.state === 'failed' ? <Notice tone="warning" title="Readme not read">{brief(file.reason)}</Notice>
        : file.text.trim() ? <Markdown label="Readme" source={file.text} onOpenLink={url => { void copy(url).then(() => { setCopied('Address copied'); }, () => { setCopied('Copy failed'); }); }} /> : <EmptyState compact icon="file-text" title="No readme" />}
    </Stack>
  </InspectorPanel></section>;
}
export const ReadmeButton = ({ chart, open }: { readonly chart: string; readonly open: () => void }) => <IconButton icon="file-text" size="row" label={`Readme of ${chart}`} onClick={open} />;

/** The defaults of a chart, to read beside what a person types. */
export const Defaults = ({ file, uri }: { readonly file: ChartFile; readonly uri: string }) => <div className={styles.typed}>
  <div className={styles.editor}>{file.state === 'ready' ? <CodeEditor uri={uri} language="yaml" readOnly value={file.text} accessibleLabel="Chart defaults" />
    : <Stack pad={12}>{file.state === 'reading' ? <LoadingBody label="Chart defaults" columns={1} /> : <Notice tone="warning" title="Chart defaults not read">{brief(file.reason)}</Notice>}</Stack>}</div>
</div>;
