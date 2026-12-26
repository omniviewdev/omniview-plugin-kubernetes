import { Button, Chip, EmptyState, Link, LoadingBody, MiddleEllipsis, Notice, PageHeader, SearchField, Select, Status, TabPanel, Tabs, Text, Tree, ViewFrame } from '@omniviewdev/kit';
import type { CustomPageContextV1, CustomPageV1, PickFolderResultV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { tellFolders, useAnswer, useReturns } from './ask';
import { Compare } from './compare';
import { EntryList } from './entries';
import { entriesIn, entryKey, foldersIn, KUSTOMIZE_PAGE, objectsIn, treeIn, type Entry, type Folder, type Kustomization, type Problem } from './facts';
import styles from './kustomize.module.css';
import { ObjectList } from './objects';
import { Problems } from './problems';
import { useSteps } from './steps';
import { between, groupId, nodesOf, placeOf } from './tree';
import { absentWord, factsOf, usersWord, verdictOf, type Outcomes } from './says';
import { choicesOf, roleWords } from './words';

type Params = Readonly<Record<string, string | undefined>>;
const written = (params: Params) => Object.fromEntries(Object.entries(params).filter((item): item is [string, string] => !!item[1]));
const nothing: ReadonlySet<string> = new Set(), none: readonly Entry[] = [];

type PageProps = { readonly context: CustomPageContextV1 };
const FOLDERS = 'kustomize_folders';
/** What came of a folder that a person chose, where the list does not say it. */
const came: Partial<Record<PickFolderResultV1, { readonly role: 'attention' | 'error'; readonly word: string }>> = { saved: { role: 'attention', word: 'Added after a restart' }, there: { role: 'attention', word: 'Already added' }, busy: { role: 'attention', word: 'Another dialog is open' }, failed: { role: 'error', word: 'Not added' } };
type Adding = { readonly action?: { readonly label: string; readonly onSelect: () => void } | undefined; readonly note?: ReactNode };
/** Asks for a folder in the dialog of the window. A window without one, or a host that does not have it yet, shows the setting, where a path is typed. */
function useAdding({ settings }: CustomPageContextV1, again: () => void): Adding {
  const [result, tell] = useState<PickFolderResultV1>(), said = result && came[result];
  if (!settings) return {};
  const onSelect = async () => {
    tell(undefined);
    const answer = await settings.pickFolder?.(FOLDERS) ?? 'unavailable';
    if (answer === 'unavailable') { settings.open(); return; }
    tell(answer);
    if (answer === 'added') again();
  };
  return { action: { label: 'Add folder…', onSelect: () => { void onSelect(); } }, note: said && <Status role={said.role}>{said.word}</Status> };
}

/** The folders that the person added. */
function Folders({ adding: { action: add, note }, folders, fault }: { readonly adding: Adding; readonly folders: readonly Folder[] | undefined; readonly fault: string | undefined }) {
  return <ViewFrame label="Kustomize" header={<PageHeader title="Kustomize" tile={{ icon: 'layers', tone: 'blue' }} commands={add && folders?.length ? { primary: { id: 'add', ...add, icon: 'folder-plus' } } : undefined} />}>
    {note}
    {!folders ? fault ? <EmptyState icon="triangle-alert" title={fault} /> : <LoadingBody label="Folders" columns={2} /> : !folders.length ? <EmptyState icon="folder" title="No folders" action={add} />
      : <ul className={styles.folders}>{folders.map(({ id, name, problem }) => <li key={id}>{problem ? <Text>{name}</Text> : <Link to={{ page: KUSTOMIZE_PAGE, params: { folder: id } }}>{name}</Link>}{problem && <Status role={verdictOf(problem).role}>{verdictOf(problem).word}</Status>}</li>)}</ul>}
  </ViewFrame>;
}

const Head = ({ item: { path, role, file }, top, children }: { readonly item: Kustomization; readonly top: string; readonly children?: ReactNode }) => <div className={styles.head}><span className={styles.title}><MiddleEllipsis path>{path === '.' ? top : path}</MiddleEllipsis></span><Chip size="small" tone="muted">{roleWords[role]}</Chip><Text tone="muted">{file}</Text>{children}</div>;

type DetailProps = PageProps & { readonly folder: Folder; readonly item: Kustomization; /** The whole folder was read. */ readonly whole: boolean; readonly turn: number; readonly refresh: () => void; readonly change: (next: Params) => void; /** What came of the build. */ readonly tell: (path: string, turn: number, problems: readonly Problem[]) => void };
function Detail({ context: { plugin, route: { params } }, folder: { id: folder, name: top }, item, whole, turn, refresh, change, tell }: DetailProps) {
  const { path, role, file, problems: own } = item, input = role === 'component' ? undefined : { folder, path }, tab = params.tab === 'objects' ? 'objects' : 'entries', [open, setOpen] = useState(nothing);
  const entries = useAnswer(plugin, 'kustomize.entries', input, entriesIn, turn), objects = useAnswer(plugin, 'kustomize.result', input, objectsIn, turn);
  const { value: built, reading: building } = objects;
  useEffect(() => { if (built && !building) tell(path, turn, built.problems); }, [tell, path, turn, built, building]);
  const explained = useSteps(plugin, folder, path, turn, entries.value?.items ?? none, open);
  const toggle = useCallback((key: string, on: boolean) => { setOpen(last => { const next = new Set(last); if (on) next.add(key); else next.delete(key); return next; }); }, []);
  // A kustomization that cannot be read has entries, and nobody knows which.
  const listed = entries.value && (entries.value.items.length > 0 || !entries.value.problems.length) ? entries.value.items : undefined;
  // The result says what the build found, and else the folder what its files say.
  const problems = objects.value?.problems.length ? objects.value.problems : own, fault = objects.fault ?? entries.fault;
  // A component is a part of what uses it, and has no result of its own.
  if (role === 'component') return <section className={styles.detail} aria-label={path}><Head item={item} top={top} />
    {own.length > 0 && <div className={styles.problems}><Problems problems={own} label="" own={file} retry={refresh} show={() => undefined} /></div>}
    <Text tone="muted">{usersWord(item, whole)}</Text>
    <ul className={styles.folders}>{item.usedBy.map(user => <li key={user}><Link to={{ page: KUSTOMIZE_PAGE, params: { folder, path: user } }}>{user === '.' ? top : user}</Link></li>)}</ul>
  </section>;
  return <section className={styles.detail} aria-label={path}>
    <Head item={item} top={top}>{(entries.reading && entries.value || objects.reading && objects.value) && <Status role="progress">Reading</Status>}</Head>
    <div className={styles.strip}><Tabs id="kustomization" label={`Sections of ${path}`} selected={tab} onSelect={next => { change({ tab: next === 'entries' ? undefined : next, object: undefined }); }}
      tabs={[{ id: 'entries', label: 'Entries', count: listed?.length }, { id: 'objects', label: 'Objects', count: objects.value && !objects.value.problems.length ? objects.value.items.length : undefined }]} />
      {tab === 'entries' && explained.fault && <Status role="attention">{explained.fault}</Status>}{tab === 'entries' && listed && listed.length > 0 && (explained.all ? <Button size="compact" icon="square" onClick={explained.stop}>Stop</Button> : <Button size="compact" onClick={explained.explainAll}>Explain all</Button>)}</div>
    {(problems.length > 0 || fault) && <div className={styles.problems}>{problems.length ? <Problems problems={problems} label="Show entry" own={file} retry={refresh} show={({ file: at, field, index }) => { const key = field && at === file ? entryKey({ field, index }) : undefined; return key && listed?.some(entry => entryKey(entry) === key) ? () => { change({ tab: undefined, object: undefined }); toggle(key, true); } : undefined; }} /> : <Notice tone="warning" live="status" title={fault ?? ''} actions={<Button size="compact" icon="refresh" onClick={refresh}>Retry</Button>} />}</div>}
    <div className={styles.body}><TabPanel id="kustomization" selected={tab}>{tab === 'entries' ? !listed && !entries.reading ? null : <EntryList entries={listed} explained={explained} problems={problems} file={file} open={open} toggle={toggle} refresh={refresh} />
      : problems.length && !objects.reading ? null : <ObjectList plugin={plugin} folder={folder} path={path} turn={turn} items={objects.value?.items} chosen={params.object} choose={object => { change({ object }); }} />}</TabPanel></div>
  </section>;
}

function FolderView({ context, folder }: PageProps & { readonly folder: Folder }) {
  const { plugin, route: { params }, setParams } = context, [turn, setTurn] = useState(0), refresh = () => { setTurn(last => last + 1); };
  const { last: tree, fault, reading } = useAnswer(plugin, 'kustomize.read', useMemo(() => ({ folder: folder.id }), [folder.id]), treeIn, turn);
  const [words, find] = useState(''), [open, setOpen] = useState<ReadonlySet<string>>(() => new Set((['overlay', 'base', 'component'] as const).map(groupId))), [place, setPlace] = useState<string>();
  const items = tree?.items, item = params.path ? items?.find(({ path }) => path === params.path) : items?.find(({ role, broken }) => role === 'overlay' && !broken) ?? items?.[0];
  // Files that are read again can be mended, so what came of the former ones is forgotten.
  const [told, setTold] = useState<{ readonly turn: number; readonly of: Outcomes }>(), outcomes = told?.turn === turn ? told.of : undefined;
  const tell = useCallback((path: string, at: number, found: readonly Problem[]) => { setTold(last => ({ turn: at, of: new Map([...(last?.turn === at ? last.of : []), [path, found]]) })); }, []);
  const nodes = useMemo(() => nodesOf(items ?? [], words.trim() ? new Set() : open, folder.name, words, outcomes), [items, open, folder.name, words, outcomes]);
  // The same one can stand in more places. The one that was pressed is it for as long as it is there.
  const selected = item && (place?.endsWith(between + item.path) && !words.trim() ? place : placeOf(item));
  const change = (next: Params) => { setParams(written({ ...params, ...next })); }, choose = (path: string) => { change({ path, tab: params.tab, object: undefined }); };
  const problems = tree?.problems ?? [], whole = !tree?.cut && !problems.length, comparable = items?.filter(({ role }) => role !== 'component') ?? [];
  if (params.view === 'compare' && items?.length) return <Compare context={context} folder={folder} items={items} comparable={comparable} whole={whole} turn={turn} refresh={refresh} />;
  const facts = tree && factsOf(tree.items, tree.cut, problems.length, outcomes).map(text => ({ text }));
  return <ViewFrame label={folder.name} fill resetKey={folder.id} header={<PageHeader title={folder.name} tile={{ icon: 'layers', tone: 'blue' }} path={[{ label: 'Kustomize', onSelect: () => { context.openPage?.({ page: KUSTOMIZE_PAGE, params: {} }); } }, { label: folder.name }]} facts={facts}
    commands={{ secondary: [...(comparable.length > 1 ? [{ id: 'compare', label: 'Compare…', icon: 'git-compare' as const, onSelect: () => { setParams(written({ folder: folder.id, view: 'compare', path: item && item.role !== 'component' ? item.path : undefined }), { history: 'push' }); } }] : []), { id: 'refresh', label: 'Refresh', icon: 'refresh', busy: reading && items !== undefined, onSelect: refresh }] }} />}>
    {problems.length > 0 && !items?.length ? <EmptyState icon="triangle-alert" title={verdictOf(problems[0].code).word} action={{ label: 'Retry', icon: 'refresh', onSelect: refresh }} />
      : !items ? fault ? <EmptyState icon="triangle-alert" title={fault} action={{ label: 'Retry', icon: 'refresh', onSelect: refresh }} /> : <LoadingBody label="Kustomizations" columns={2} />
      : !items.length ? <EmptyState icon="layers" title="No kustomizations" action={{ label: 'Refresh', icon: 'refresh', onSelect: refresh }} />
      : <div className={styles.whole}><div className={styles.split}>
        <div className={styles.tree}>
          <div className={styles.find}><SearchField label="Find a kustomization" placeholder="Find" size="row" value={words} onValueChange={find} /></div>
          <Tree label="Kustomizations" nodes={nodes} open={words.trim() ? new Set(nodes.map(({ id }) => id)) : open} onOpenChange={setOpen} selected={selected} onSelect={(id, node) => { if (node.path !== undefined) { setPlace(id); choose(node.path); } }} />
          {(tree.cut || problems.length > 0 || fault) && <div className={styles.foot}>{fault && <Status role="attention">Not refreshed</Status>}{problems.slice(0, 3).map(({ code, file }) => <span key={file} className={styles.line}><Text>{file}</Text><Status role={verdictOf(code).role}>{verdictOf(code).word}</Status></span>)}{tree.cut && <Text tone="muted">{`First ${items.length.toLocaleString('en-US')}`}</Text>}</div>}
        </div>
        <div className={styles.pick}><Select label="Kustomization" value={item?.path ?? ''} onValueChange={choose} options={[...(item ? [] : [{ value: '', label: params.path ?? '', disabled: true }]), ...choicesOf(items, folder.name)]} /></div>
        {item ? <Detail key={item.path} context={context} folder={folder} item={item} whole={whole} turn={turn} refresh={refresh} change={change} tell={tell} /> : <EmptyState icon="layers" title={absentWord(whole)} />}
      </div></div>}
  </ViewFrame>;
}

function Kustomize({ context }: PageProps) {
  const [added, setAdded] = useState(0), adding = useAdding(context, () => { setAdded(last => last + 1); });
  const { plugin, route: { params: { folder: id } } } = context, { last: folders, fault, reading, from } = useAnswer(plugin, 'kustomize.folders', nowhere, foldersIn, `${useReturns()} ${added}`), folder = folders?.find(one => one.id === id);
  useEffect(() => { if (folders) tellFolders(folders, from); }, [folders, from]);
  if (!id) return <Folders adding={adding} folders={folders} fault={fault} />;
  if (folder && !folder.problem) return <FolderView key={id} context={context} folder={folder} />;
  return <ViewFrame label="Kustomize" header={<PageHeader title={folder?.name ?? 'Kustomize'} tile={{ icon: 'layers', tone: 'blue' }} path={[{ label: 'Kustomize', onSelect: () => { context.openPage?.({ page: KUSTOMIZE_PAGE, params: {} }); } }, { label: folder?.name ?? 'Folder' }]} />}>
    {!folders ? reading ? <LoadingBody label="Kustomizations" columns={2} /> : <EmptyState icon="triangle-alert" title={fault ?? 'Not read'} /> : <EmptyState icon="folder" title={folder?.problem ? verdictOf(folder.problem).word : 'Folder removed'} action={adding.action} />}
    {adding.note}
  </ViewFrame>;
}
const nowhere = {};

export const kustomizePages = { [KUSTOMIZE_PAGE]: { kind: 'custom', scope: 'plugin', title: 'Kustomize', icon: 'layers', layout: 'frame', Body: Kustomize } } as const satisfies Readonly<Record<string, CustomPageV1>>;
