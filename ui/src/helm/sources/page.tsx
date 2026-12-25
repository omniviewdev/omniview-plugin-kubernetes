import { Button, EmptyState, Notice, type DataViewState } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { typeVisualKey } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { PROVIDER, useRecordOpen } from '../host';
import type { Subject } from '../operate';
import { useNow, useReach } from '../source';
import { copy, usePageConnection, written } from '../useRelease';
import type { Params } from '../views/facts';
import styles from '../views/views.module.css';

import { ask, causeIn, change, done, idIn, keptIn, useAll, useClear, useList, useRefreshing, type About, type Fault, type Row } from './ask';
import { AddSource, EditSource, SignIn } from './dialogs';
import { causeWord, DOMAIN, foundIn, suggestionsIn, takenIn, triedIn, type Suggestion } from './facts';
import { SourceList } from './list';

const VISUAL = typeVisualKey(PROVIDER, 'helm:repositories'), CATALOG_PAGE = 'helm-charts';
type Open = { readonly form: 'add' } | { readonly form: 'edit' | 'login'; readonly row: Row };
const KEPT = 'Login kept', DECLINED = 'Login not stored', GONE: Fault = { text: 'Connection unavailable' };

/** A source that was just stored, before the list has it. */
const made = ({ route, typeTarget: { provider, authority, type } }: Extract<Subject, { readonly typeTarget: unknown }>, id: string): About =>
  ({ route, reference: { address: { provider, authority, type, id, scope: [{ dimension: 'domain', value: DOMAIN }] } } });

/** Where charts come from on this machine: the repositories of the Helm client, and registries. `catalog`: the window has a page that shows the charts of one. */
export function Sources({ context, catalog }: { readonly context: CustomPageContextV1; readonly catalog: boolean }) {
  useRecordOpen(context);
  const { plugin, route: { params }, setParams, openPage } = context;
  const { id: connection, pending } = usePageConnection(context), { reach } = useReach(plugin, connection, connection !== undefined);
  const all = useAll(plugin, reach === 'there' ? connection : undefined), { rows: told, state, read } = useList(plugin, connection), rows = useClear(plugin, all, told);
  const { progress, busy, fault, refresh, stop } = useRefreshing(plugin, all);
  const [form, show] = useState<Open>(), [notice, tell] = useState<string>(), [testing, setTesting] = useState<ReadonlySet<string>>(new Set()), [suggestions, suggest] = useState<readonly Suggestion[]>([]);
  const newest = useMemo(() => rows?.flatMap(({ fetched, checked }) => [fetched, checked].filter(at => at !== undefined)).sort().at(-1), [rows]), now = useNow(newest);
  const adding = form?.form === 'add';
  useEffect(() => {
    if (!adding || !all || suggestions.length) return;
    const controller = new AbortController();
    void ask(plugin, all, 'helm.source.suggestions', {}, suggestionsIn, controller.signal).then(({ value }) => { if (value) suggest(value); });
    return () => { controller.abort(); };
  }, [plugin, all, adding, suggestions]);

  const move = useCallback((next: Params) => { setParams(written({ ...params, ...next })); }, [params, setParams]);
  const close = () => { show(undefined); };
  /** Something was done with one source. What went wrong stands above the list. */
  const settle = (wrong: string | undefined, next?: Params) => { tell(wrong); if (next) move(next); };
  async function act(row: Row, action: string, input: Readonly<Record<string, string>> = {}) {
    const { fault: wrong, value } = await change(plugin, row.record, action, input, done);
    if (wrong || value) settle(wrong?.text);
  }
  async function remove(row: Row) {
    const { fault: wrong, value } = await change(plugin, row.record, 'helm.source.remove', {}, keptIn);
    if (wrong) settle(wrong.text);
    else if (value) settle(value.kept ? KEPT : undefined, { source: undefined });
  }
  async function test(row: Row) {
    setTesting(last => new Set([...last, row.id]));
    const { fault: wrong } = await ask(plugin, row.record, 'helm.source.test', {}, causeIn);
    settle(wrong?.text);
    setTesting(last => new Set([...last].filter(id => id !== row.id)));
  }
  /** Has the host ask whether the login that was tried is stored. Only the word that stands for it goes along. */
  async function keep(subject: About, check: string, address: string, store: string): Promise<string | undefined> {
    const { fault: wrong, value } = await change(plugin, subject, 'helm.source.login', { check, address, store }, causeIn);
    if (value) return value.cause ? causeWord(value.cause) : undefined;
    if (all) void ask(plugin, all, 'helm.source.login.forget', { check }, done);
    return wrong?.text ?? DECLINED;
  }

  const problem = !connection ? (pending ? undefined : 'No cluster connected') : reach !== 'there' ? 'Connection unavailable' : undefined;
  const empty: DataViewState = state.phase === 'failed' || state.phase === 'unavailable' || state.phase === 'denied' ? { kind: 'error', message: 'Helm configuration not read', onRetry: () => { void read(); } }
    : state.phase === 'ready' ? { kind: 'empty', title: 'No sources', action: { label: 'Add source…', onSelect: () => { show({ form: 'add' }); } } } : { kind: 'loading' };
  if (problem && !rows) return <div className={styles.message}><EmptyState icon="plug" title={problem} /></div>;
  const shown = rows ?? [], error = fault ?? notice ?? problem;
  return <div className={styles.page}>
    {error && <Notice tone={error === KEPT ? 'info' : 'warning'} live="status" title={error} dismiss={error === notice ? { label: 'Dismiss', onDismiss: () => { tell(undefined); } } : undefined} />}
    {(state.phase === 'failed' || state.phase === 'unavailable') && shown.length > 0 && <Notice tone="warning" live="status" title="Helm configuration not read" actions={<Button size="compact" icon="refresh" onClick={() => { void read(); }}>Retry</Button>} />}
    <SourceList rows={shown} complete={state.coverage === 'complete' && !state.truncated} empty={empty} params={params} now={now} visual={VISUAL} place="This computer" progress={progress} busy={busy} testing={testing} act={{
      setParams: move, add: () => { show({ form: 'add' }); }, refresh: sources => { tell(undefined); void refresh(sources); }, stop,
      test: row => { void test(row); }, edit: row => { show({ form: 'edit', row }); }, login: row => { show({ form: 'login', row }); },
      logout: row => { void act(row, 'helm.source.logout'); }, remove: row => { void remove(row); },
      allow: row => { if (row.login.heldBack) void act(row, 'helm.source.login.allow', { address: row.login.heldBack }); },
      copy: text => { void copy(text).catch(() => { tell('Copy failed'); }); },
      charts: catalog && openPage ? row => { openPage({ page: CATALOG_PAGE, params: { source: row.id } }); } : undefined,
    }} />
    {adding && <AddSource suggestions={suggestions} close={close} open={source => { close(); move({ source }); }}
      look={async ({ address, name, options, username }, password) => {
        if (!all) return { fault: GONE };
        const { value, fault: wrong } = await ask(plugin, all, 'helm.source.probe', { address, ...(name ? { name } : {}), ...options, ...(username && password ? { username, password } : {}) }, foundIn);
        return { found: value, fault: wrong };
      }}
      add={async ({ name, options }, found) => {
        if (!all) return GONE;
        const { value: source, fault: wrong } = await change(plugin, all, 'helm.source.add', { address: found.address, ...(found.place ? { place: found.place } : {}), name: name.trim(), ...options, ...(found.cause || found.check ? { untested: true } : {}) }, idIn);
        if (!source) return wrong ?? { text: 'Source not added' };
        // The source is there from here on, whatever comes of its login.
        const left = found.check && 'typeTarget' in all ? await keep(made(all, source), found.check, found.address, found.store) : undefined;
        close();
        settle(left, { source });
        // Nobody asked it with what is stored now.
        if (left ?? found.cause) void refresh([source]);
        return undefined;
      }} />}
    {form?.form === 'edit' && <EditSource source={form.row} close={close} save={async next => {
      if (!all) return GONE;
      // The host records a change, so a part of the address that can be a token goes along as a word.
      const taken = next.address === undefined ? undefined : await ask(plugin, all, 'helm.source.address', { address: next.address }, takenIn);
      if (taken?.fault) return taken.fault;
      const place = taken?.value && { address: taken.value.address, ...(taken.value.place ? { place: taken.value.place } : {}) };
      const { value: source, fault: wrong } = await change(plugin, form.row.record, 'helm.source.edit', { revision: form.row.revision, ...next, ...place }, idIn);
      if (!source) return wrong ?? { text: 'Not saved' };
      close();
      settle(undefined, { source });
      if (next.address !== undefined) void refresh([source]);
      return undefined;
    }} />}
    {form?.form === 'login' && <SignIn source={form.row} close={close} sign={async (username, password) => {
      const { value: tried, fault: wrong } = await ask(plugin, form.row.record, 'helm.source.login.check', { username, password }, triedIn);
      if (!tried?.check) return wrong ?? { text: causeWord(tried?.cause ?? ''), ...(tried?.cause === 'refused' ? { field: 'password' } : {}) };
      const left = await keep(form.row.record, tried.check, tried.address, tried.store);
      if (left) return { text: left };
      close();
      settle(undefined);
      return undefined;
    }} />}
  </div>;
}
