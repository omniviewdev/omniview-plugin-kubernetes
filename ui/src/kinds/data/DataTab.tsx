import { Button, Chip, EmptyState, ErrorBody, FileButton, Notice, SearchField } from '@omniviewdev/kit';
import { ErrorTypes, parseAppError, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { InspectedSheet } from '../../certs/InspectedSheet';
import { secretReader } from '../../podspec/reveal';
import { writeRule } from '../detail/editor/readOnly';
import { bytesText } from '../fields';

import { bytesOfBase64, readsAsText, textOf } from './bytes';
import { bytesContent, textContent, type Content } from './content';
import styles from './data.module.css';
import { detect, type PemBlock } from './detect';
import {
  addKey,
  beginDraft,
  changesOf,
  isChanged,
  isDirty,
  itemsOf,
  keepMine,
  markConflicts,
  openKey,
  problemsOf,
  removeKey,
  renameKey,
  restoreKey,
  revertKey,
  setLanguage,
  setValue,
  standingOf,
  type Draft,
  type Problem,
} from './draft';
import { storedContent } from './entries';
import { EntryCard, type Inspect, type Ops, type Row, type SecretLink } from './EntryCard';
import { readFiles, saveContent, savingFiles } from './files';
import { reviewOf } from './review';
import { ReviewSheet } from './ReviewSheet';
import { dataActions, failureOf, type Failure } from './save';
import type { DataSpec } from './spec';
import type { DraftStore } from './store';
import { useAccess } from './useAccess';

// The Data tab of one object: what it holds, key by key, and what a person can do about it. The record is live (the page follows the cluster), so what a draft was made from can change under it: the cards say it, and a
// save is refused by the cluster for a key that holds another value than the one the person saw. The draft lives above the tab (`useDataSource.ts`), so that it is not lost with the tab and the page says it is unsaved.

export type DataTabProps = {
  readonly pluginID: string;
  readonly spec: DataSpec;
  readonly record: HostRecord;
  readonly store: DraftStore;
};

const FILTER_FROM = 8;

type Outcome =
  | { readonly kind: 'saved' }
  | { readonly kind: 'conflict'; readonly keys: number }
  /** The call was stopped, perhaps after it had reached the cluster. */
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'failed'; readonly failure: Failure }
  | { readonly kind: 'unread'; readonly why: string };

/**
 * What a key that reads as PEM is opened as, in the words of the control that opens it, from what the page holds: the armour of the value when the record holds it (a ConfigMap's), else the name of the key (a Secret's record holds no value). The
 * viewer says what the key holds when it is opened; the control only offers it.
 */
function launchLabel(key: string, blocks: readonly PemBlock[]): string {
  const labels = blocks.map(({ label }) => label);
  if (labels.includes('CERTIFICATE')) {
    return 'View certificate';
  }

  if (labels.some((label) => label.endsWith('CERTIFICATE REQUEST'))) {
    return 'View certificate request';
  }

  if (labels.includes('PUBLIC KEY')) {
    return 'View public key';
  }

  return blocks.some(({ private: isPrivate }) => isPrivate) || /(?:^|[._-])key$/iu.test(key) ? 'View key details' : 'View certificate';
}

const withId = (set: ReadonlySet<string>, id: string): ReadonlySet<string> => new Set(set).add(id);

function withoutId(set: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(set);
  next.delete(id);
  return next;
}

/** The keys of the object and of the draft, as cards: the keys that were added first, then the cluster's in the order of their names, then keys the person changed that the cluster no longer has. */
function rowsOf(entries: readonly { readonly key: string }[], draft: Draft | undefined, entryOf: (key: string) => Row['entry']): readonly Row[] {
  const items = draft === undefined ? [] : [...draft.items.values()];
  const known = new Set(entries.map((entry) => entry.key));
  return [
    ...items.filter((item) => item.origin === undefined).map((item): Row => ({ id: item.id, entry: undefined, item })),
    ...entries.map((entry): Row => ({ id: entry.key, entry: entryOf(entry.key), item: draft?.items.get(entry.key) })),
    ...items.filter((item) => item.origin !== undefined && !known.has(item.origin)).map((item): Row => ({ id: item.id, entry: undefined, item })),
  ];
}

/** What a read of a Secret's key says when it is refused, in a few words. A refusal by the person is no failure. */
function unreadOf(error: unknown): string | undefined {
  const { type, code } = parseAppError(error);
  if (type === ErrorTypes.CANCELLED || code === 'DECLINED') {
    return undefined;
  }

  return code === 'CONFLICT' ? 'It changed. Try again' : 'Not read';
}

export function DataTab({ pluginID, spec, record, store }: DataTabProps) {
  const data = useMemo(() => spec.dataOf(record), [spec, record]);
  const draft = useSyncExternalStore(store.subscribe, store.read);
  const instance = useId();
  const { route } = record;
  const { reference } = record.record;
  const incarnation = reference.incarnation;
  const actions = dataActions(pluginID, route, reference);
  const identity = JSON.stringify([pluginID, route.connection, reference.address.type, reference.address.scope, reference.address.id, incarnation]);
  const access = useAccess(actions, identity);
  const rule = useMemo(() => writeRule(record.record.body), [record]);
  const [editing, setEditing] = useState<ReadonlySet<string>>(() => new Set());
  const [reading, setReading] = useState<ReadonlySet<string>>(() => new Set());
  const [refused, setRefused] = useState<ReadonlySet<string>>(() => new Set());
  const [reviewing, setReviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>();
  const [filter, setFilter] = useState('');
  // A key that reads as PEM, from its name or from the value the record holds, can be opened in the viewer. That is known here and asks the backend for nothing: the viewer reads what the keys hold (`InspectedSheet`) while a person has it open, and lets go
  // of the read when it closes. What a key holds is never read by this page: a Secret's record holds no value.
  const pemKeys = useMemo(
    () => new Map((data?.entries ?? []).flatMap((entry) => { const found = detect(entry.key, storedContent(entry.stored)); return found.type === 'pem' ? [[entry.key, launchLabel(entry.key, found.blocks)] as const] : []; })),
    [data],
  );
  const [viewing, setViewing] = useState<string>();
  // What is out when the tab goes: a read or a save that has not come back is cancelled, and delivers nothing to a tab that is gone.
  const lifetime = useRef(new AbortController());
  useEffect(() => {
    const controller = lifetime.current;
    return () => {
      controller.abort();
      lifetime.current = new AbortController();
    };
  }, []);

  const entries = data?.entries;
  const rows = useMemo(
    () => (data === undefined ? [] : rowsOf(data.entries, draft, (key) => data.entries.find((entry) => entry.key === key))),
    [data, draft],
  );
  const problems = useMemo(() => (draft === undefined || data === undefined ? [] : problemsOf(draft, data)), [draft, data]);
  const replaced = draft !== undefined && incarnation !== undefined && draft.incarnation !== incarnation;
  // What stops a save: the draft's own problems, and an object that was replaced under its name. A review sheet that was open when it happened would otherwise send the old edits to the new object.
  const stops = useMemo<readonly Problem[]>(() => {
    if (replaced) return [{ id: undefined, kind: 'replaced', message: 'Another object took this name. Your edits belong to the one before.' }, ...problems];
    return rule.locked === undefined ? problems : [{ id: undefined, kind: 'locked', message: rule.locked }, ...problems];
  }, [replaced, rule, problems]);
  const locked = data?.immutable === true ? 'Immutable' : rule.locked ?? (access === 'denied' ? 'No update access' : replaced ? 'Object replaced' : saving ? 'Saving' : undefined);
  const reasons = savingFiles();
  const dirty = isDirty(draft);
  const covered = spec.covered;
  const link: SecretLink | undefined = useMemo(
    () => (!covered || incarnation === undefined || data === undefined
      ? undefined
      : { route, reference, version: data.version ?? '', read: secretReader(pluginID), refused, onRefused: (secret: string) => { setRefused((now) => withId(now, secret)); } }),
    [covered, incarnation, data, route, reference, pluginID, refused],
  );

  if (data === undefined || entries === undefined) {
    return <ErrorBody title="Data unavailable" message={`This is not a ${spec.noun}.`} />;
  }

  const begin = (): Draft => draft ?? beginDraft(data.version ?? '', incarnation ?? '');
  const give = (next: Draft | undefined) => { store.write(next !== undefined && next.items.size === 0 ? undefined : next); };

  /** The value of a Secret's key, read for the person who asked: a press is a call, and the value is held by whoever asked and by nothing else. */
  const readKey = async (key: string): Promise<Content | undefined> => {
    if (link === undefined) {
      return undefined;
    }

    try {
      const base64 = await link.read({ kind: 'secret', route, reference, key, version: link.version }, lifetime.current.signal);
      const bytes = bytesOfBase64(base64);
      if (bytes === undefined) {
        throw new TypeError('The value is not base64.');
      }

      const text = readsAsText(bytes) ? textOf(bytes) : undefined;
      return text === undefined ? bytesContent(bytes) : textContent(text);
    } catch (error) {
      const { code, status } = parseAppError(error);
      if (code === 'FORBIDDEN' || status === 403) {
        link.onRefused(reference.address.id);
      }

      const why = unreadOf(error);
      if (why !== undefined) {
        setOutcome({ kind: 'unread', why });
      }

      return undefined;
    }
  };

  const reads = async (id: string, key: string): Promise<Content | undefined> => {
    setReading((now) => withId(now, id));
    try {
      return await readKey(key);
    } finally {
      setReading((now) => withoutId(now, id));
    }
  };

  const ops: Ops = {
    edit: (row) => {
      const { entry } = row;
      if (entry === undefined) {
        setEditing((now) => withId(now, row.id));
        return;
      }

      setOutcome(undefined);
      void (async () => {
        const held = row.item?.value ?? storedContent(entry.stored);
        const seen = held ?? (covered ? await reads(row.id, entry.key) : undefined);
        if (seen === undefined && covered) {
          return;
        }

        store.write(openKey(begin(), entry.key, seen));
        setEditing((now) => withId(now, row.id));
      })();
    },
    replace: (row) => {
      if (row.entry === undefined) {
        return;
      }

      setOutcome(undefined);
      store.write(openKey(begin(), row.entry.key, undefined));
      setEditing((now) => withId(now, row.id));
    },
    done: (id) => {
      setEditing((now) => withoutId(now, id));
      const item = draft?.items.get(id);
      if (draft !== undefined && item !== undefined && !isChanged(item) && item.origin !== undefined) {
        give(revertKey(draft, id));
      }
    },
    rename: (id, key) => { give(renameKey(begin(), id, key)); },
    change: (id, value, file) => { give(setValue(begin(), id, value, file)); },
    language: (id, type) => { give(setLanguage(begin(), id, type)); },
    remove: (row) => {
      setOutcome(undefined);
      const { entry } = row;
      if (entry === undefined) {
        give(revertKey(begin(), row.id));
        return;
      }

      give(removeKey(begin(), entry.key, covered ? row.item?.base : storedContent(entry.stored)));
      setEditing((now) => withoutId(now, row.id));
    },
    restore: (id) => { give(restoreKey(begin(), id)); },
    revert: (id) => {
      give(revertKey(begin(), id));
      setEditing((now) => withoutId(now, id));
    },
    keepMine: (id) => { give(keepMine(begin(), id)); },
    download: (row) => {
      void (async () => {
        const held = row.item?.value ?? (row.entry === undefined ? undefined : storedContent(row.entry.stored));
        const content = held ?? (row.entry === undefined ? undefined : await reads(row.id, row.entry.key));
        if (content !== undefined) {
          saveContent(row.item?.key ?? row.entry?.key ?? 'value', content);
        }
      })();
    },
    upload: (id, files) => {
      void readFiles(files.slice(0, 1)).then(([picked]) => {
        if (picked === undefined) {
          return;
        }

        if ('refused' in picked) {
          setOutcome({ kind: 'unread', why: picked.refused === 'large' ? 'Over 1 MiB' : 'Not read' });
          return;
        }

        give(setValue(begin(), id, picked.content, picked.file));
      });
    },
  };

  const adds = (files: readonly File[]) => {
    void readFiles(files).then((picked) => {
      let next = begin();
      const ids: string[] = [];
      for (const one of picked) {
        if ('refused' in one) {
          setOutcome({ kind: 'unread', why: one.refused === 'large' ? 'Over 1 MiB' : 'Not read' });
          continue;
        }

        const added = addKey(next, one.file, one.content, one.file);
        next = added.draft;
        ids.push(added.id);
      }

      if (ids.length > 0) {
        store.write(next);
        setEditing((now) => ids.reduce(withId, now));
      }
    });
  };

  const discard = () => {
    store.write(undefined);
    setEditing(new Set());
    setOutcome(undefined);
  };

  const save = () => {
    if (draft === undefined || stops.length > 0 || saving) {
      return;
    }

    setSaving(true);
    setOutcome(undefined);
    void actions
      .update(draft.version, changesOf(draft, data), lifetime.current.signal)
      .then(
        (result) => {
          // Unlock in the same update that exposes the conflict actions.
          setSaving(false);
          switch (result.status) {
            case 'saved':
              store.write(undefined);
              setEditing(new Set());
              setOutcome({ kind: 'saved' });
              break;
            case 'conflict':
              store.write(markConflicts(draft, result.keys, result.version));
              setOutcome({ kind: 'conflict', keys: result.keys.length });
              break;
            case 'failed':
              // Not approved, refused or failed: the draft is kept, and nothing here asks again.
              setOutcome({ kind: 'failed', failure: result.failure });
              break;
            case 'cancelled':
              // The draft is kept: a save over a write that did land is refused by the cluster.
              setOutcome({ kind: 'unconfirmed' });
              break;
          }
        },
        (error: unknown) => {
          setSaving(false);
          const failure = failureOf(error);
          setOutcome(failure.kind === 'cancelled' ? { kind: 'unconfirmed' } : { kind: 'failed', failure });
        },
      );
  };

  const total = entries.reduce((sum, entry) => sum + entry.size, 0);
  const changed = itemsOf(draft).length;
  // A key that is open for editing stays, whatever it is named while the name is typed.
  const shown = filter === '' ? rows : rows.filter((row) => editing.has(row.id) || (row.item?.key ?? row.entry?.key ?? '').toLowerCase().includes(filter.toLowerCase()));
  /** The control that opens a key in the viewer: for a key that reads as PEM and that the cluster holds as the person sees it (the sheet says what the cluster holds, never an unsaved edit). */
  const inspectOf = (row: Row): Inspect | undefined => {
    const key = row.entry?.key;
    const label = key === undefined || (row.item !== undefined && isChanged(row.item)) ? undefined : pemKeys.get(key);
    return key === undefined || label === undefined ? undefined : { label, open: () => { setViewing(key); } };
  };
  const target = { instance, object: { kind: spec.noun, namespace: reference.address.scope.find((entry) => entry.dimension === 'namespace')?.value ?? '', name: reference.address.id } };
  const saved = outcome?.kind === 'saved';

  return (
    <div className={styles.tab}>
      <div className={styles.bar}>
        <div className={styles.summary} data-ov-prose="data">
          <span>{`${String(entries.length)} ${entries.length === 1 ? 'key' : 'keys'} · ${bytesText(total)}`}</span>
          {data.type === undefined ? null : <Chip size="small" tone="muted" mono icon="key-round" tip="Secret type">{data.type}</Chip>}
          {data.immutable ? <Chip size="small" tone="info" icon="lock" tip="Cannot change">Immutable</Chip> : null}
        </div>
        <div className={styles.tools}>
          {entries.length >= FILTER_FROM ? <SearchField data-page-entry label="Filter keys" size="standard" value={filter} onValueChange={setFilter} /> : null}
          <Button icon="plus" variant="secondary" disabledReason={locked} onClick={() => {
            const added = addKey(begin());
            store.write(added.draft);
            setEditing((now) => withId(now, added.id));
          }}>
            Add key
          </Button>
          <FileButton icon="arrow-up-from-line" multiple disabledReason={locked} onFiles={adds}>Upload file</FileButton>
        </div>
      </div>
      <div className={styles.notices}>
        {data.immutable ? <Notice tone="info" icon="lock" title="Immutable" description="This object cannot be changed after it is made. Make another to change its data.">Read-only</Notice> : null}
        {!data.immutable && rule.locked !== undefined ? <Notice tone="warning" icon="lock" title="Read-only">{rule.locked}</Notice> : null}
        {rule.warning === undefined ? null : <Notice tone="warning">{rule.warning}</Notice>}
        {!data.immutable && rule.locked === undefined && access === 'denied' ? <Notice tone="warning" icon="shield-off" title="Read-only" description="The cluster does not let you update this object.">No update access</Notice> : null}
        {replaced ? (
          <Notice tone="warning" title="Object replaced" description="Another object took this name. Your edits belong to the one before." actions={<Button size="compact" variant="secondary" onClick={discard}>Discard edits</Button>}>
            Edits are for the old one
          </Notice>
        ) : null}
        {saved ? <Notice tone="success" live="status" title="Saved" dismiss={{ label: 'Dismiss', onDismiss: () => { setOutcome(undefined); } }} /> : null}
        {outcome?.kind === 'conflict' ? (
          <Notice tone="warning" live="alert" title="Changed in the cluster" description="Some keys hold other values than the ones you saw. They are marked. Keep yours or use the cluster's." dismiss={{ label: 'Dismiss', onDismiss: () => { setOutcome(undefined); } }}>
            {`${String(outcome.keys)} ${outcome.keys === 1 ? 'key' : 'keys'} marked`}
          </Notice>
        ) : null}
        {outcome?.kind === 'failed' ? <Notice tone="error" live="alert" title={outcome.failure.message} dismiss={{ label: 'Dismiss', onDismiss: () => { setOutcome(undefined); } }} /> : null}
        {outcome?.kind === 'unconfirmed' ? <Notice tone="warning" live="alert" title="It may have been saved." dismiss={{ label: 'Dismiss', onDismiss: () => { setOutcome(undefined); } }} /> : null}
        {outcome?.kind === 'unread' ? <Notice tone="warning" live="alert" title={outcome.why} dismiss={{ label: 'Dismiss', onDismiss: () => { setOutcome(undefined); } }} /> : null}
      </div>
      {shown.length === 0 ? (
        <EmptyState icon="database" title={filter === '' ? 'No keys' : 'No matching keys'} compact />
      ) : (
        <ul className={styles.list} aria-label="Keys" inert={saving}>
          {shown.map((row) => (
            <EntryCard
              key={row.id}
              row={row}
              standing={row.item === undefined || draft === undefined ? 'clean' : standingOf(row.item, draft, data, incarnation)}
              problems={problems}
              editing={editing.has(row.id)}
              busy={reading.has(row.id)}
              locked={locked}
              covered={covered}
              secret={link}
              target={target}
              ops={ops}
              download={reasons.ok ? undefined : reasons.reason}
              inspect={inspectOf(row)}
            />
          ))}
        </ul>
      )}
      {dirty ? (
        <div className={styles.changes} role="group" aria-label="Unsaved changes">
          <span data-ov-prose="data">{`${String(changed)} unsaved ${changed === 1 ? 'change' : 'changes'}`}</span>
          <Button variant="ghost" disabledReason={saving ? 'Saving' : undefined} onClick={discard}>Discard</Button>
          <Button variant="ghost" icon="git-compare" disabledReason={saving ? 'Saving' : undefined} onClick={() => { setReviewing(true); }}>Changes</Button>
          <Button variant="primary" icon="check" busy={saving} disabledReason={stops[0]?.message} onClick={save}>Save</Button>
        </div>
      ) : null}
      {viewing !== undefined ? <InspectedSheet pluginID={pluginID} record={record} sourceKey={viewing} object={reference.address.id} onClose={() => { setViewing(undefined); }} /> : null}
      {reviewing && draft !== undefined ? (
        <ReviewSheet noun={spec.noun} items={reviewOf(draft, data)} covered={covered} secret={link} onClose={() => { setReviewing(false); }} />
      ) : null}
    </div>
  );
}
