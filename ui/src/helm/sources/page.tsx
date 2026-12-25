import { Button, Notice, type DataViewState } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { typeVisualKey } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { CHARTS_PAGE } from '../charts/model';
import { useCarried } from '../connected';
import { PROVIDER, useRecordOpen } from '../host';
import { useNow } from '../source';
import { copy, written } from '../useRelease';
import type { Params } from '../views/facts';
import { DECLINED_FOR } from '../views/operations';
import styles from '../views/views.module.css';

import { ask, causeIn, change, done, idIn, keptIn, useAll, useClear, useList, useRefreshing, type Fault, type Row } from './ask';
import { AddSource, EditSource, SignIn } from './dialogs';
import { causeText, causeWord, foundIn, suggestionsIn, takenIn, triedIn, type Suggestion } from './facts';
import { SourceList } from './list';

const VISUAL = typeVisualKey(PROVIDER, 'helm:repositories');
type Open = { readonly form: 'add' } | { readonly form: 'edit' | 'login'; readonly row: Row };
/** A question names a source as a person knows it. */
const named = ({ id, name }: Row) => ({ source: id, name });
const KEPT = 'Login kept', NOT_STORED = 'Login not stored', PAUSED = `${NOT_STORED}. Paused for ${DECLINED_FOR} s`, GONE: Fault = { text: 'Connection unavailable' };

/** Where charts come from on this machine: the repositories of the Helm client, and registries. */
export function Sources({ context }: { readonly context: CustomPageContextV1 }) {
  useRecordOpen(context);
  const { plugin, route: { params }, setParams, openPage } = context;
  const { id: connection, reach, missing } = useCarried(context);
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
    if (!all) { settle(GONE.text); return; }
    const { fault: wrong, value } = await change(plugin, all, action, { ...named(row), ...input }, done);
    if (wrong || value) settle(wrong?.text);
  }
  async function remove(row: Row) {
    if (!all) { settle(GONE.text); return; }
    const { fault: wrong, value } = await change(plugin, all, 'helm.source.remove', named(row), keptIn);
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
  async function keep(source: string, check: string, address: string, store: string, signal?: AbortSignal): Promise<string | undefined> {
    if (!all) return GONE.text;
    const { fault: wrong, value, declined } = signal?.aborted ? { declined: undefined } : await change(plugin, all, 'helm.source.login', { source, check, address, store }, causeIn, signal);
    if (value) return value.cause ? causeWord(value.cause) : undefined;
    void ask(plugin, all, 'helm.source.login.forget', { check }, done);
    // The host answers the next press by itself for a while, and asks nobody.
    return wrong?.text ?? (declined ? PAUSED : NOT_STORED);
  }

  const problem = missing ? GONE.text : undefined;
  const empty: DataViewState = state.phase === 'failed' || state.phase === 'unavailable' || state.phase === 'denied' ? { kind: 'error', message: 'Helm configuration not read', onRetry: () => { void read(); } }
    : state.phase === 'ready' ? { kind: 'empty', title: 'No sources', action: { label: 'Add source…', onSelect: () => { show({ form: 'add' }); } } } : { kind: 'loading' };
  if (missing && !rows) return missing;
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
      charts: openPage ? row => { openPage({ page: CHARTS_PAGE, params: { source: row.id } }); } : undefined,
    }} />
    {adding && <AddSource suggestions={suggestions} close={close} open={source => { close(); move({ source }); }}
      look={async ({ address, name, options, username }, password, signal) => {
        if (!all) return { fault: GONE };
        const { value, fault: wrong } = await ask(plugin, all, 'helm.source.probe', { address, ...(name ? { name } : {}), ...options, ...(username && password ? { username, password } : {}) }, foundIn, signal);
        return { found: value, fault: wrong };
      }}
      add={async ({ name, options }, found) => {
        if (!all) return GONE;
        const { value: source, fault: wrong } = await change(plugin, all, 'helm.source.add', { address: found.address, ...(found.place ? { place: found.place } : {}), name: name.trim(), ...options, ...(found.cause || found.check ? { untested: true } : {}) }, idIn);
        if (!source) return wrong ?? { text: 'Source not added' };
        // The source is there from here on, whatever comes of its login.
        const left = found.check ? await keep(source, found.check, found.address, found.store) : undefined;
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
    {form?.form === 'login' && <SignIn source={form.row} close={close} sign={async (username, password, signal) => {
      const { value: tried, fault: wrong } = await ask(plugin, form.row.record, 'helm.source.login.check', { username, password }, triedIn, signal);
      if (!tried?.check) return wrong ?? { text: causeText(tried?.cause ?? '', tried?.at), ...(tried?.cause === 'refused' ? { field: 'password' } : {}) };
      const left = await keep(form.row.id, tried.check, tried.address, tried.store, signal);
      if (left) return { text: left };
      close();
      settle(undefined);
      return undefined;
    }} />}
  </div>;
}
