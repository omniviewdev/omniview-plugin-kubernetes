import { Button, Chip, EmptyState, Link, LoadingBody, MiddleEllipsis, Notice, PageHeader, SearchField, Select, Status, TabPanel, Tabs, Text, Tree, ViewFrame } from '@omniviewdev/kit';
import type { CustomPageContextV1, CustomPageV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useCallback, useMemo, useState } from 'react';

import { useAnswer, useReturns } from './ask';
import { EntryList } from './entries';
import { entriesIn, entryKey, foldersIn, KUSTOMIZE_PAGE, objectsIn, treeIn, type Entry, type Folder, type Kustomization, type Problem } from './facts';
import styles from './kustomize.module.css';
import { ObjectList } from './objects';
import { useSteps } from './steps';
import { groupId, nodesOf, placeOf, standingsOf } from './tree';
import { canRetry, isOurs, problemPlace, problemWord, roleWords } from './words';

type Params = Readonly<Record<string, string | undefined>>;
const written = (params: Params) => Object.fromEntries(Object.entries(params).filter((item): item is [string, string] => !!item[1]));
const plural = (amount: number, one: string) => `${amount.toLocaleString('en-US')} ${amount === 1 ? one : `${one}s`}`;
const nothing: ReadonlySet<string> = new Set(), none: readonly Entry[] = [];

type PageProps = { readonly context: CustomPageContextV1 };
/** Until the host can pick a folder into the setting, the setting is where one is typed. */
const adding = (context: CustomPageContextV1) => context.settings ? { label: 'Add folder…', onSelect: () => { context.settings?.open(); } } : undefined;

/** The folders that the person added. */
function Folders({ context, folders, fault }: PageProps & { readonly folders: readonly Folder[] | undefined; readonly fault: string | undefined }) {
  const add = adding(context);
  return <ViewFrame label="Kustomize" header={<PageHeader title="Kustomize" tile={{ icon: 'layers', tone: 'blue' }} commands={add && folders?.length ? { primary: { id: 'add', ...add, icon: 'folder-plus' } } : undefined} />}>
    {!folders ? fault ? <EmptyState icon="triangle-alert" title={fault} /> : <LoadingBody label="Folders" columns={2} /> : !folders.length ? <EmptyState icon="folder" title="No folders" action={add} />
      : <ul className={styles.folders}>{folders.map(({ id, name, problem }) => <li key={id}>{problem ? <Text>{name}</Text> : <Link to={{ page: KUSTOMIZE_PAGE, params: { folder: id } }}>{name}</Link>}{problem && <Status role={isOurs(problem) ? 'attention' : 'error'}>{problemWord(problem)}</Status>}</li>)}</ul>}
  </ViewFrame>;
}

/** What is wrong, with the way to it. What only this page does not render is no error. */
const Problems = ({ problems, own, show, retry }: { readonly problems: readonly Problem[]; readonly own: string; readonly show: (problem: Problem) => (() => void) | undefined; readonly retry: () => void }) => <>{problems.slice(0, 3).map((problem, at) => {
  const { code, name } = problem, open = show(problem);
  return <Notice key={`${at} ${code}`} tone={isOurs(code) ? 'warning' : 'error'} live="status" title={[problemWord(code), problemPlace(problem, own)].filter(Boolean).join(' · ')}
    actions={<span className={styles.line}>{name && <span className={styles.address}><MiddleEllipsis path>{name}</MiddleEllipsis></span>}
      {open ? <Button size="compact" onClick={open}>Show entry</Button> : canRetry(code) && <Button size="compact" icon="refresh" onClick={retry}>Retry</Button>}</span>} />;
})}{problems.length > 3 && <Text tone="muted">{`+${problems.length - 3} problems`}</Text>}</>;

type DetailProps = PageProps & { readonly folder: Folder; readonly item: Kustomization; readonly turn: number; readonly refresh: () => void; readonly change: (next: Params) => void };
function Detail({ context: { plugin, route: { params } }, folder: { id: folder, name: top }, item, turn, refresh, change }: DetailProps) {
  const { path, role, file, problems: own } = item, input = { folder, path }, tab = params.tab === 'objects' ? 'objects' : 'entries', [open, setOpen] = useState(nothing);
  const entries = useAnswer(plugin, 'kustomize.entries', input, entriesIn, turn), objects = useAnswer(plugin, 'kustomize.result', input, objectsIn, turn);
  const explained = useSteps(plugin, folder, path, turn, entries.value?.items ?? none, open);
  const toggle = useCallback((key: string, on: boolean) => { setOpen(last => { const next = new Set(last); if (on) next.add(key); else next.delete(key); return next; }); }, []);
  // A kustomization that cannot be read has entries, and nobody knows which.
  const listed = entries.value && (entries.value.items.length > 0 || !entries.value.problems.length) ? entries.value.items : undefined;
  // The result says what the build found, and else the folder what its files say.
  const problems = objects.value?.problems.length ? objects.value.problems : own, fault = objects.fault ?? entries.fault;
  return <section className={styles.detail} aria-label={path}>
    <div className={styles.head}><span className={styles.title}><MiddleEllipsis path>{path === '.' ? top : path}</MiddleEllipsis></span><Chip size="small" tone="muted">{roleWords[role]}</Chip><Text tone="muted">{file}</Text></div>
    <div className={styles.strip}><Tabs id="kustomization" label={`Sections of ${path}`} selected={tab} onSelect={next => { change({ tab: next === 'entries' ? undefined : next, object: undefined }); }}
      tabs={[{ id: 'entries', label: 'Entries', count: listed?.length }, { id: 'objects', label: 'Objects', count: objects.value && !objects.value.problems.length ? objects.value.items.length : undefined }]} />
      {tab === 'entries' && listed && listed.length > 0 && (explained.all ? <Button size="compact" icon="square" onClick={explained.stop}>Stop</Button> : <Button size="compact" onClick={explained.explainAll}>Explain all</Button>)}</div>
    {(problems.length > 0 || fault) && <div className={styles.problems}>{problems.length ? <Problems problems={problems} own={file} retry={refresh} show={({ file: at, field, index }) => { const key = field && at === file ? entryKey({ field, index }) : undefined; return key && listed?.some(entry => entryKey(entry) === key) ? () => { change({ tab: undefined, object: undefined }); toggle(key, true); } : undefined; }} /> : <Notice tone="warning" live="status" title={fault ?? ''} actions={<Button size="compact" icon="refresh" onClick={refresh}>Retry</Button>} />}</div>}
    <div className={styles.body}><TabPanel id="kustomization" selected={tab}>{tab === 'entries' ? !listed && !entries.reading ? null : <EntryList entries={listed} explained={explained} problems={problems} open={open} toggle={toggle} refresh={refresh} />
      : problems.length && !objects.reading ? null : <ObjectList plugin={plugin} folder={folder} path={path} turn={turn} items={objects.value?.items} chosen={params.object} choose={object => { change({ object }); }} />}</TabPanel></div>
  </section>;
}

function FolderView({ context, folder }: PageProps & { readonly folder: Folder }) {
  const { plugin, route: { params }, setParams } = context, [turn, setTurn] = useState(0), refresh = () => { setTurn(last => last + 1); };
  const { value: tree, fault, reading } = useAnswer(plugin, 'kustomize.read', useMemo(() => ({ folder: folder.id }), [folder.id]), treeIn, turn);
  const [words, find] = useState(''), [open, setOpen] = useState<ReadonlySet<string>>(() => new Set((['overlay', 'base', 'component'] as const).map(groupId))), [place, setPlace] = useState<string>();
  const items = tree?.items, item = items?.find(({ path }) => path === params.path) ?? items?.find(({ role, broken }) => role === 'overlay' && !broken) ?? items?.[0];
  const nodes = useMemo(() => nodesOf(items ?? [], words.trim() ? new Set() : open, folder.name, words), [items, open, folder.name, words]);
  // The same one can stand in more places. The one that was pressed is it for as long as it is there.
  const selected = item && (place?.endsWith(`>${item.path}`) && !words.trim() ? place : placeOf(item));
  const change = (next: Params) => { setParams(written({ ...params, ...next })); }, choose = (path: string) => { change({ path, tab: params.tab, object: undefined }); };
  const standings = [...standingsOf(items ?? []).values()], broken = standings.filter(one => one === 'broken').length, unrendered = standings.length - broken, problems = tree?.problems ?? [];
  const facts = items && [{ text: tree.cut ? `${items.length.toLocaleString('en-US')}+ kustomizations` : plural(items.length, 'kustomization') }, ...(broken ? [{ text: `${broken} broken` }] : []), ...(unrendered ? [{ text: `${unrendered} not rendered` }] : [])];
  return <ViewFrame label={folder.name} fill resetKey={folder.id} header={<PageHeader title={folder.name} tile={{ icon: 'layers', tone: 'blue' }} path={[{ label: 'Kustomize', onSelect: () => { context.openPage?.({ page: KUSTOMIZE_PAGE, params: {} }); } }, { label: folder.name }]} facts={facts}
    commands={{ secondary: [{ id: 'refresh', label: 'Refresh', icon: 'refresh', busy: reading && items !== undefined, onSelect: refresh }] }} />}>
    {problems.length > 0 && !items?.length ? <EmptyState icon="triangle-alert" title={problemWord(problems[0].code)} action={{ label: 'Retry', icon: 'refresh', onSelect: refresh }} />
      : !items ? fault ? <EmptyState icon="triangle-alert" title={fault} action={{ label: 'Retry', icon: 'refresh', onSelect: refresh }} /> : <LoadingBody label="Kustomizations" columns={2} />
      : !item ? <EmptyState icon="layers" title="No kustomizations" action={{ label: 'Refresh', icon: 'refresh', onSelect: refresh }} />
      : <div className={styles.whole}><div className={styles.split}>
        <div className={styles.tree}>
          <div className={styles.find}><SearchField label="Find a kustomization" placeholder="Find" size="row" value={words} onValueChange={find} /></div>
          <Tree label="Kustomizations" nodes={nodes} open={words.trim() ? new Set(nodes.map(({ id }) => id)) : open} onOpenChange={setOpen} selected={selected} onSelect={(id, node) => { if (node.path !== undefined) { setPlace(id); choose(node.path); } }} />
          {tree.cut && <div className={styles.foot}><Text tone="muted">{`First ${items.length.toLocaleString('en-US')}`}</Text></div>}
        </div>
        <div className={styles.pick}><Select label="Kustomization" value={item.path} onValueChange={choose} options={items.map(({ path, role }) => ({ value: path, label: path === '.' ? folder.name : path, description: roleWords[role] }))} /></div>
        <Detail key={item.path} context={context} folder={folder} item={item} turn={turn} refresh={refresh} change={change} />
      </div></div>}
  </ViewFrame>;
}

function Kustomize({ context }: PageProps) {
  const { plugin, route: { params: { folder: id } } } = context, { value: folders, fault, reading } = useAnswer(plugin, 'kustomize.folders', nowhere, foldersIn, useReturns()), folder = folders?.find(one => one.id === id);
  if (!id) return <Folders context={context} folders={folders} fault={fault} />;
  if (folder && !folder.problem) return <FolderView key={id} context={context} folder={folder} />;
  const add = adding(context);
  return <ViewFrame label="Kustomize" header={<PageHeader title={folder?.name ?? 'Kustomize'} tile={{ icon: 'layers', tone: 'blue' }} path={[{ label: 'Kustomize', onSelect: () => { context.openPage?.({ page: KUSTOMIZE_PAGE, params: {} }); } }, { label: folder?.name ?? 'Folder' }]} />}>
    {!folders ? reading ? <LoadingBody label="Kustomizations" columns={2} /> : <EmptyState icon="triangle-alert" title={fault ?? 'Not read'} /> : <EmptyState icon="folder" title={folder?.problem ? problemWord(folder.problem) : 'Folder removed'} action={add} />}
  </ViewFrame>;
}
const nowhere = {};

export const kustomizePages = { [KUSTOMIZE_PAGE]: { kind: 'custom', scope: 'plugin', title: 'Kustomize', icon: 'layers', layout: 'frame', Body: Kustomize } } as const satisfies Readonly<Record<string, CustomPageV1>>;
