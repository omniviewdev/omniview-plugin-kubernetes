import { Button, Notice, type DataViewState } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { typeVisualKey } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { CHARTS_PAGE } from '../charts/model';
import { PROVIDER } from '../host';
import { useNow } from '../source';
import { copy, written } from '../useRelease';
import type { Params } from '../views/facts';
import { DECLINED_FOR } from '../views/operations';
import styles from '../views/views.module.css';

import { ask, causeIn, change, done, idIn, keptIn, useClear, useList, useRefreshing } from './ask';
import { AddSource, EditSource, SignIn } from './dialogs';
import { causeText, causeWord, foundIn, suggestionsIn, takenIn, triedIn, type Source, type Suggestion } from './facts';
import { SourceList } from './list';

const VISUAL = typeVisualKey(PROVIDER, 'helm:repositories');
type Open = { readonly form: 'add' } | { readonly form: 'edit' | 'login'; readonly row: Source };
/** A question names a source as a person knows it. */
const named = ({ id, name }: Source) => ({ source: id, name });
const KEPT = 'Login kept', NOT_STORED = 'Login not stored', PAUSED = `${NOT_STORED}. Paused for ${DECLINED_FOR} s`;

/** Where charts come from on this machine: the repositories of the Helm client, and registries. */
export function Sources({ context }: { readonly context: CustomPageContextV1 }) {
  const { plugin, route: { params }, setParams, openPage } = context;
  const { progress, busy, fault, refresh, stop } = useRefreshing(plugin);
  const { rows: told, fault: unread, read } = useList(plugin, progress), rows = useClear(plugin, told);
  const [form, show] = useState<Open>(), [notice, tell] = useState<string>(), [testing, setTesting] = useState<ReadonlySet<string>>(new Set()), [suggestions, suggest] = useState<readonly Suggestion[]>([]);
  const newest = useMemo(() => rows?.flatMap(({ fetched, checked }) => [fetched, checked].filter(at => at !== undefined)).sort().at(-1), [rows]), now = useNow(newest);
  const adding = form?.form === 'add';
  useEffect(() => {
    if (!adding || suggestions.length) return;
    const controller = new AbortController();
    void ask(plugin, 'helm.source.suggestions', {}, suggestionsIn, controller.signal).then(({ value }) => { if (value) suggest(value); });
    return () => { controller.abort(); };
  }, [plugin, adding, suggestions]);

  const move = useCallback((next: Params) => { setParams(written({ ...params, ...next })); }, [params, setParams]);
  const close = () => { show(undefined); };
  /** Something was done with one source. What went wrong stands above the list. */
  const settle = (wrong: string | undefined, next?: Params) => { tell(wrong); if (next) move(next); void read(); };
  async function act(row: Source, action: string, input: Readonly<Record<string, string>> = {}) {
    const { fault: wrong, value } = await change(plugin, action, { ...named(row), ...input }, done);
    if (wrong || value) settle(wrong?.text);
  }
  async function remove(row: Source) {
    const { fault: wrong, value } = await change(plugin, 'helm.source.remove', named(row), keptIn);
    if (wrong) settle(wrong.text);
    else if (value) settle(value.kept ? KEPT : undefined, { source: undefined });
  }
  async function test(row: Source) {
    setTesting(last => new Set([...last, row.id]));
    const { fault: wrong } = await ask(plugin, 'helm.source.test', { source: row.id }, causeIn);
    settle(wrong?.text);
    setTesting(last => new Set([...last].filter(id => id !== row.id)));
  }
  /** Has the host ask whether the login that was tried is stored. Only the word that stands for it goes along. */
  async function keep(source: string, check: string, address: string, store: string, signal?: AbortSignal): Promise<string | undefined> {
    const { fault: wrong, value, declined } = signal?.aborted ? { declined: undefined } : await change(plugin, 'helm.source.login', { source, check, address, store }, causeIn, signal);
    if (value) return value.cause ? causeWord(value.cause) : undefined;
    void ask(plugin, 'helm.source.login.forget', { check }, done);
    // The host answers the next press by itself for a while, and asks nobody.
    return wrong?.text ?? (declined ? PAUSED : NOT_STORED);
  }

  const empty: DataViewState = !rows ? unread ? { kind: 'error', message: 'Helm configuration not read', onRetry: () => { void read(); } } : { kind: 'loading' }
    : { kind: 'empty', title: 'No sources', action: { label: 'Add source…', onSelect: () => { show({ form: 'add' }); } } };
  const shown = rows ?? [], error = fault ?? notice;
  return <div className={styles.page}>
    {error && <Notice tone={error === KEPT ? 'info' : 'warning'} live="status" title={error} dismiss={error === notice ? { label: 'Dismiss', onDismiss: () => { tell(undefined); } } : undefined} />}
    {unread && shown.length > 0 && <Notice tone="warning" live="status" title="Helm configuration not read" actions={<Button size="compact" icon="refresh" onClick={() => { void read(); }}>Retry</Button>} />}
    <SourceList rows={shown} complete={rows !== undefined && !unread} empty={empty} params={params} now={now} visual={VISUAL} place="This computer" progress={progress} busy={busy} testing={testing} act={{
      setParams: move, add: () => { show({ form: 'add' }); }, refresh: sources => { tell(undefined); void refresh(sources); }, stop,
      test: row => { void test(row); }, edit: row => { show({ form: 'edit', row }); }, login: row => { show({ form: 'login', row }); },
      logout: row => { void act(row, 'helm.source.logout'); }, remove: row => { void remove(row); },
      allow: row => { if (row.login.heldBack) void act(row, 'helm.source.login.allow', { address: row.login.heldBack }); },
      copy: text => { void copy(text).catch(() => { tell('Copy failed'); }); },
      charts: openPage ? row => { openPage({ page: CHARTS_PAGE, params: { source: row.id } }); } : undefined,
    }} />
    {adding && <AddSource suggestions={suggestions} close={close} open={source => { close(); move({ source }); }}
      look={async ({ address, name, options, username }, password, signal) => {
        const { value, fault: wrong } = await ask(plugin, 'helm.source.probe', { address, ...(name ? { name } : {}), ...options, ...(username && password ? { username, password } : {}) }, foundIn, signal);
        return { found: value, fault: wrong };
      }}
      add={async ({ name, options }, found) => {
        const { value: source, fault: wrong } = await change(plugin, 'helm.source.add', { address: found.address, ...(found.place ? { place: found.place } : {}), name: name.trim(), ...options, ...(found.cause || found.check ? { untested: true } : {}) }, idIn);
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
      // The host records a change, so a part of the address that can be a token goes along as a word.
      const taken = next.address === undefined ? undefined : await ask(plugin, 'helm.source.address', { address: next.address }, takenIn);
      if (taken?.fault) return taken.fault;
      const place = taken?.value && { address: taken.value.address, ...(taken.value.place ? { place: taken.value.place } : {}) };
      const { value: source, fault: wrong } = await change(plugin, 'helm.source.edit', { source: form.row.id, revision: form.row.revision, ...next, ...place }, idIn);
      if (!source) return wrong ?? { text: 'Not saved' };
      close();
      settle(undefined, { source });
      if (next.address !== undefined) void refresh([source]);
      return undefined;
    }} />}
    {form?.form === 'login' && <SignIn source={form.row} close={close} sign={async (username, password, signal) => {
      const { value: tried, fault: wrong } = await ask(plugin, 'helm.source.login.check', { source: form.row.id, username, password }, triedIn, signal);
      if (!tried?.check) return wrong ?? { text: causeText(tried?.cause ?? '', tried?.at), ...(tried?.cause === 'refused' ? { field: 'password' } : {}) };
      const left = await keep(form.row.id, tried.check, tried.address, tried.store, signal);
      if (left) return { text: left };
      close();
      settle(undefined);
      return undefined;
    }} />}
  </div>;
}
