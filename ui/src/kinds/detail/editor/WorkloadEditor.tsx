import { Button, CodeEditor, ConfirmDialog, DiffEditor, EditorWorkspace, ErrorBody, Icon, IconButton, Notice as Warning, runChord, tip, type EditorView, type IconName } from '@omniviewdev/kit';
import { exactBody, extensionRootOf, type ExtensionRootV1, type HostRecord, type ResolvedResourceTarget, type ResourceRecord, type Value } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

import { VALUES_ELSEWHERE } from '../../data/manifest';
import { dataActions } from '../../data/save';
import { useAccess } from '../../data/useAccess';

import type { DraftStore, ResourceDraft } from './draft';
import { useFieldOwnershipLens } from './fieldOwnershipLens';
import { writeRule, type KindReadOnly, type WriteRule } from './readOnly';
import { keepMine, saveDraft, showStored } from './save';
import { canDraftSource, checkResourceSource, resourceSourceBody, printSource, type SourceIdentity } from './source';
import { sameResource, sameResourceRevision } from './sourceIdentity';
import { useResourceSchema } from './useResourceSchema';
import styles from './WorkloadEditor.module.css';

/** The longest line a notice draws of a reason: a longer one, or one of more lines, is behind More. */
const LINE = 100;

/** `text` in one short line. */
function line(text: string): string {
  const first = text.split('\n', 1)[0];
  return first.length > LINE ? `${first.slice(0, LINE - 1)}…` : first;
}

/** How many clean texts an Undo is recognised against. One that is put back stands on the Undo stack again, so Undo does not go further than the last one. */
const SHOWN_TEXTS = 8;

/** Under this width of the editor, in pixels, Check and Changes are icons. */
const NARROW = 720;

const VIEWS = [{ value: 'source', label: 'YAML' }, { value: 'review', label: 'Review changes' }] as const;

type Feedback = { readonly icon: IconName; readonly label: string };
type Mode = Feedback & { readonly cue: string; readonly detail?: string };
type Notice = Feedback & { readonly detail: string; readonly brief?: string | undefined };

const LIVE: Mode = { icon: 'activity', label: 'Live source', cue: 'Live' };
/** The source of a page that does not follow its object (`reread`). */
const LAST_READ: Mode = { icon: 'eye', label: 'Last read source', cue: 'Last read' };
const DRAFT: Mode = { icon: 'pencil', label: 'Local draft', cue: 'Draft', detail: 'Closing this tab or reloading the plugin discards the draft.' };
const READ_ONLY: Mode = { icon: 'eye', label: 'Read-only source', cue: 'Read-only' };
const SAVING: Notice = { icon: 'loader-circle', label: 'Saving', detail: 'Waiting for Omniview to confirm and save.' };
const NO_CHANGES = 'There are no draft changes.';

type ResetIntent = {
  readonly draft: ResourceDraft;
  readonly saved: { readonly host: HostRecord; readonly witness: ExtensionRootV1 | undefined } | undefined;
  readonly rejection?: string;
};

function resetProblem(intent: ResetIntent, draft: ResourceDraft | undefined, current: ResourceRecord | undefined, kind: string): string | undefined {
  if (intent.rejection !== undefined) return intent.rejection;
  if (draft !== intent.draft) return 'The draft changed. Open the confirmation again.';
  const { saved } = intent;
  if (saved === undefined) return undefined;
  const previous = saved.host.record;
  if (current === undefined || !sameResource(previous, current) || !sameResourceRevision(previous, current) ||
      extensionRootOf(saved.host) !== saved.witness) {
    return `The saved ${kind} changed. Nothing was discarded.`;
  }
  return undefined;
}

/** What a person must read to go on, under the editor: why it is only read, a save that did not happen, a check that failed. */
function Reason({ notice: { icon, label, detail, brief }, actions }: { readonly notice: Notice; readonly actions: ReactNode }) {
  const [open, setOpen] = useState(false);
  const short = icon === 'lock' ? detail : line(brief ?? detail);
  return (
    <div className={styles.footer}>
      <Warning
        tone={icon === 'status-error' ? 'error' : icon === 'status-warning' ? 'warning' : 'info'}
        icon={icon}
        title={label}
        actions={actions}
        details={short === detail ? undefined : { label: 'More', text: detail, open, onOpenChange: setOpen }}
      >
        {short}
      </Warning>
    </div>
  );
}

type Props = {
  readonly pluginID: string;
  readonly identity: SourceIdentity;
  readonly draft: DraftStore;
  readonly displayed: ResourceRecord | undefined;
  readonly current: HostRecord | undefined;
  readonly target: ResolvedResourceTarget | undefined;
  /** What only the kind knows of which of its objects are only read. */
  readonly kindRule?: KindReadOnly | undefined;
  /** Makes the YAML another document than the object: it is only read. */
  readonly manifest?: ((body: Value) => Value) | undefined;
  /** The route of `displayed`. */
  readonly route?: HostRecord['route'] | undefined;
  /** Reads the object again, where the page does not follow it: nothing else brings what a Save stored. */
  readonly reread?: (() => Promise<void>) | undefined;
};

function documentKeys(record: ResourceRecord | undefined) {
  if (record === undefined) return { resource: 'unavailable', snapshot: 'unavailable' };
  const { address, incarnation } = record.reference;
  // The object's own, as `sameResource` takes it: a connection that is opened again keeps the document.
  const resource = encodeURIComponent(JSON.stringify([address.provider, address.type, address.id, address.scope[0]?.value, incarnation]));
  const snapshot = encodeURIComponent(JSON.stringify([record.sourceRevision, record.representation.id, record.representation.revision]));
  return { resource, snapshot: `${resource}/${snapshot}` };
}

export default function WorkloadEditor(props: Props) {
  // A plugin bundle reads the running host's kit, not the one it compiled against.
  if (typeof CodeEditor !== 'function' || typeof DiffEditor !== 'function' || typeof EditorWorkspace !== 'function') {
    return <ErrorBody title="Editor unavailable" message={`This version of Omniview does not support the ${props.identity.kind} editor.`} />;
  }
  return <GuardedEditor {...props} />;
}

/** The editor of an object, held to what may be written of it and to what the cluster lets the person update. The cluster stays the judge of a write. */
function GuardedEditor(props: Props) {
  const { pluginID, displayed, current, route, kindRule, manifest } = props;
  const record = current?.record ?? displayed;
  const rule = useMemo<WriteRule>(() => (manifest !== undefined ? { locked: VALUES_ELSEWHERE } : writeRule(record?.body, kindRule)), [record, kindRule, manifest]);
  const reference = displayed?.reference;
  // A document that is never saved asks for no access.
  const actions = manifest !== undefined || route === undefined || reference === undefined ? undefined : dataActions(pluginID, route, reference);
  const access = useAccess(actions, actions === undefined ? '' : JSON.stringify([pluginID, route, reference?.address, reference?.incarnation]));
  const locked = rule.locked ?? (access === 'denied' ? 'The cluster does not let you update this object.' : undefined);
  return <WorkloadEditorWorkspace {...props} locked={locked} warning={locked === undefined ? rule.warning : undefined} />;
}

type WorkspaceProps = Props & {
  /** Why the object is only read, in words. */
  readonly locked: string | undefined;
  /** What the person should know before a change, said above the editor and asked again before a save. */
  readonly warning: string | undefined;
};

function WorkloadEditorWorkspace({ pluginID, identity, draft: store, displayed, current: observed, target, manifest, locked, warning, reread }: WorkspaceProps) {
  const { name, namespace, kind } = identity;
  const instance = useId();
  const draft = useSyncExternalStore(store.subscribe, store.read);
  const storedSave = useSyncExternalStore(store.subscribe, store.readSave);
  // What a Save came to is of one object: one made again under the same name has none of it, and its predecessor's call is stopped.
  const saveOfAnother = storedSave !== undefined && displayed !== undefined && storedSave.uid !== displayed.reference.incarnation;
  useEffect(() => {
    if (saveOfAnother && storedSave.kind === 'pending') storedSave.cancel();
  }, [saveOfAnother, storedSave]);
  const saveState = saveOfAnother ? undefined : storedSave;
  const saving = saveState?.kind === 'pending';
  const waiting = saveState?.kind === 'saved' && saveState.revision !== undefined &&
    (displayed === undefined || displayed.sourceRevision === saveState.revision) ? saveState : undefined;
  const [openingDraftText] = useState(() => draft?.text);
  // The editor binds Command or Control by this rule (`runChord`), and Save's key is written by the same.
  const [mac] = useState(() => runChord().startsWith('⌘'));
  const [view, setView] = useState<EditorView>('source');
  const [againstLatest, setAgainstLatest] = useState(false);
  // The comparison with the latest is asked for one draft: it ends with that draft, saved or undone, and with a view that is chosen.
  if (againstLatest && draft === undefined) setAgainstLatest(false);
  const [resetting, setResetting] = useState<ResetIntent>();
  const [confirming, setConfirming] = useState(false);
  const live = useMemo(() => observed !== undefined && manifest === undefined && canDraftSource(observed.record, identity) ? observed : undefined, [observed, manifest, identity]);
  const witness = live === undefined ? undefined : extensionRootOf(live);
  const current = live?.record;
  const editable = current !== undefined;
  const relation = draft === undefined ? 'clean' : !editable ? 'unavailable' :
    !sameResource(draft.baseline, current) ? 'replaced' : sameResourceRevision(draft.baseline, current) ? 'current' : 'changed';
  const compareLatest = view === 'review' && againstLatest && relation === 'changed';
  const baseline = draft?.baseline ?? displayed;
  const baselineBody = useMemo(() => {
    if (baseline === undefined) return undefined;
    return manifest === undefined ? resourceSourceBody(baseline, identity) : manifest(exactBody(baseline));
  }, [baseline, manifest, identity]);
  const baselineText = useMemo(() => draft?.original ?? (baselineBody === undefined ? '' : printSource(baselineBody)),
    [baselineBody, draft?.original]);
  // The object keeps one document through a save and a discard, so that caret, scroll and folds stay. Undo begins at what is stored (`undoRestarts`). A host that does not take
  // that can give back from Undo an older revision's text, or a draft that was sent or discarded. That is no edit of the person's: the current text is put back, after `undone`
  // has shown the old one for one render, so that the editor sees its value change. `shown` holds the last clean and finished texts.
  const [undone, setUndone] = useState<string>();
  const [shown] = useState(() => new Set<string>());
  // The second render comes after the commit that showed the old text: the editor's own effect has seen it by then, and a microtask queued here follows that commit.
  useEffect(() => {
    if (undone !== undefined) queueMicrotask(() => { setUndone(undefined); });
  }, [undone]);
  const text = waiting?.text ?? draft?.text ?? undone ?? baselineText;
  useLayoutEffect(() => {
    if (draft !== undefined) return;
    shown.delete(text);
    shown.add(text);
    if (shown.size > SHOWN_TEXTS) shown.delete(shown.values().next().value!);
  }, [draft, text, shown]);
  const compared = compareLatest ? current : undefined;
  const original = useMemo(() => compared === undefined ? baselineText : printSource(resourceSourceBody(compared, identity)),
    [baselineText, compared, identity]);
  // What was sent stays as it is until the host answers and the stored object arrives.
  const held = saving || waiting !== undefined;
  const editableSource = locked === undefined && !held && (editable || draft !== undefined);
  const format = current?.representation;
  // Review is the same document of the draft as YAML, typed in the same way whatever becomes of the object underneath: another one would open at its top and lose what is being typed. Only a comparison with the latest is another, and is only read.
  const schemaTarget = format !== undefined && !compareLatest && (draft === undefined ||
    (relation !== 'replaced' && draft.baseline.representation.id === format.id &&
      draft.baseline.representation.revision === format.revision)) ? target : undefined;
  const assist = useResourceSchema(pluginID, schemaTarget);
  const schema = assist.kind === 'available' ? assist.schema : undefined;
  const uri = `file:///omniview/${encodeURIComponent(pluginID)}/workload/${encodeURIComponent(instance)}`;
  // One document for one object: a newer revision of a clean text, or what a save stored, goes into it, so that the focus, the caret, the scroll and the folds stay.
  const { resource: documentKey, snapshot: baselineKey } = useMemo(() => documentKeys(baseline), [baseline]);
  const sourceUri = `${uri}/${documentKey}/source.yaml`;
  // The comparison is one document too: the latest object changes in it, and it stays where it was scrolled to.
  const reviewUri = compareLatest ? `${uri}/${baselineKey}/latest/review.yaml` : sourceUri;
  const presentationSupported = CodeEditor.supportsPresentation === true;
  const ownershipBaseline = useMemo(() => presentationSupported && baseline !== undefined && (baseline === current || canDraftSource(baseline, identity))
    ? baselineBody : undefined, [baseline, baselineBody, current, identity, presentationSupported]);
  const metadata = baselineBody?.kind === 'map' ? baselineBody.value.metadata : undefined;
  const foldSource = !presentationSupported || waiting !== undefined || metadata?.kind !== 'map' || !Object.hasOwn(metadata.value, 'managedFields')
    ? undefined : draft === undefined ? 'printed' : draft.text === openingDraftText ? 'draft' : undefined;
  // While there is no draft, what is shown is stored: Undo does not go back past it, and a new one of it wipes no Redo. A host that predates this ignores it.
  const restarts = { undoRestarts: draft === undefined };
  const ownership = useFieldOwnershipLens({
    active: view === 'source',
    baseline: ownershipBaseline,
    documentKey,
    value: text,
    foldSource,
  });
  const subject = { name, kind, ...(namespace === undefined ? {} : { meta: namespace }) };
  const resetError = resetting === undefined ? undefined : resetProblem(resetting, draft, current, kind);
  const checkReason = locked ?? (saving ? 'The draft is being saved.' :
    relation === 'clean' ? NO_CHANGES :
    relation === 'unavailable' ? `The live ${kind} is unavailable.` :
    relation === 'replaced' ? `This draft belongs to the previous ${kind}.` :
    relation === 'changed' ? `The live ${kind} changed. Review or reset the draft first.` : undefined);
  // Save reaches a draft of an older revision: it sends the person's changes on the latest object, or says what stands in the way.
  const saveReason = locked ?? (saving ? 'The draft is being saved.' : draft === undefined ? NO_CHANGES :
    relation === 'changed' ? undefined : checkReason);
  const checked = draft?.check;

  // `change` says that an Undo or a Redo made the text. A kit that does not say it gives no text back: all it reports is the person's.
  const edit = (next: string, change?: { readonly history: boolean }) => {
    const existing = store.read();
    if (existing?.text === next) return;
    if (existing === undefined && change?.history === true && shown.has(next)) {
      setUndone(next);
      return;
    }
    store.writeSave(undefined);
    const opening = existing?.baseline ?? displayed;
    if (opening === undefined) return;
    const saved = existing?.original ?? baselineText;
    store.write(next === saved ? undefined : { baseline: opening, original: saved, text: next, accepted: existing?.accepted });
  };
  const root = useRef<HTMLDivElement>(null);
  // Where the focused command or document is gone (Cancel save once pressed, the comparison once saved), the focus goes back to the editor, where Save's key is heard.
  const refocus = useRef(false);
  const check = () => {
    const existing = store.read();
    if (existing !== undefined && checkReason === undefined) {
      store.writeSave(undefined);
      store.write({ ...existing, check: checkResourceSource(existing.text, existing.baseline, identity) });
    }
  };
  const send = () => {
    if (live === undefined || saveReason !== undefined) return;
    void saveDraft(pluginID, store, live, witness, identity).then(() => {
      const came = store.readSave();
      if (came?.kind !== 'saved') return undefined;
      shown.add(came.text);
      // What was saved has nothing left to compare: the person is back in the document, where they were in it, and Save's key is heard there.
      refocus.current = document.activeElement !== null && root.current?.contains(document.activeElement) === true;
      setView('source');
      setAgainstLatest(false);
      return reread?.();
    });
  };
  // The host's own question cannot say the warning, so it is asked here first.
  const save = () => {
    if (saveReason !== undefined) return;
    if (warning === undefined) send();
    else setConfirming(true);
  };
  const reset = () => {
    if (resetting === undefined) return;
    // The source retires its witness before publishing the replacement to React.
    const rejection = resetProblem(resetting, store.read(), current, kind);
    if (rejection !== undefined) {
      if (resetting.rejection === undefined) setResetting({ ...resetting, rejection });
      return;
    }
    store.writeSave(undefined);
    shown.add(resetting.draft.text);
    store.write(undefined);
    setView('source');
    setResetting(undefined);
  };

  const mode = locked !== undefined ? READ_ONLY : draft !== undefined ? DRAFT : editable && waiting === undefined ? reread === undefined ? LIVE : LAST_READ : READ_ONLY;
  const readOnlyDraftReview = compareLatest;
  const stateLabel = readOnlyDraftReview ? `${mode.label} · Read-only comparison` : mode.label;
  // What a Save came to is printed in the footer, not only told to a screen reader.
  const outcome: Notice | undefined =
    saving ? SAVING :
    saveState?.kind === 'saved' ? { icon: 'status-success', label: 'Saved', detail: waiting === undefined ? `The ${kind} was saved.` : 'Waiting for the stored object.' } :
    saveState?.kind === 'kept' ? saveState : undefined;
  const lockedNotice: Notice | undefined = locked === undefined ? undefined : { icon: 'lock', label: 'Read-only', detail: locked };
  // What a press of "Check changes" found wrong is printed too: the badge alone is a red dot.
  const failedCheck: Notice | undefined = checked?.kind === 'invalid' ? { icon: 'status-error', label: 'Check failed', detail: checked.message } : undefined;
  const printed = (saveState?.kind === 'kept' ? outcome : undefined) ?? lockedNotice ?? failedCheck;
  const notice: Notice | undefined = outcome ?? printed ?? (
    displayed !== undefined && displayed.coverage.kind !== 'complete' ? { icon: 'status-info', label: 'Partial read', detail: `Only part of this ${kind} was read, so it cannot be saved.` } :
    relation === 'changed' ? { icon: 'status-warning', label: reread === undefined ? `Live ${kind} changed` : `${kind} changed`, detail: 'Your draft is kept. Save applies your edits to the latest object, or open Changes first.' } :
    relation === 'replaced' ? { icon: 'status-warning', label: `${kind} replaced`, detail: `Your draft belongs to the previous ${kind}.` } :
    relation === 'unavailable' ? { icon: 'status-warning', label: reread === undefined ? 'Live source unavailable' : 'Source unavailable', detail: 'Your draft is kept.' } :
    checked?.kind === 'valid' ? { icon: 'status-success', label: 'Local checks passed', detail: `YAML and ${kind} identity checked locally. Nothing was sent to the cluster.` } :
    checked?.kind === 'unchanged' ? { icon: 'status-info', label: `No ${kind} fields changed`, detail: 'Only comments or formatting changed.' } :
    assist.kind === 'unavailable' ? { icon: 'status-warning', label: 'Schema assistance unavailable', detail: 'Schema validation and completions are unavailable for this source.' } : undefined);
  const feedbackLabel = notice === undefined ? stateLabel : `${stateLabel} · ${notice.label}`;
  const feedbackDetail = notice?.detail === undefined || mode.detail === undefined ? notice?.detail ?? mode.detail : `${notice.detail}\n${mode.detail}`;
  const came = saveState?.kind === 'saved' ? 'Saved' : undefined;
  // A draft of an older revision is compared with the latest first, from wherever the person is.
  const comparing = view === 'review' && (relation !== 'changed' || againstLatest);
  const descriptionId = `${instance}-editor-feedback`;
  const changesReason = view === 'source' && draft === undefined ? NO_CHANGES : undefined;
  const showChanges = () => {
    setView(comparing ? 'source' : 'review');
    setAgainstLatest(!comparing && relation === 'changed');
  };
  useLayoutEffect(() => {
    if (!refocus.current || saving) return;
    refocus.current = false;
    [...root.current!.querySelectorAll<HTMLElement>('[data-ov-editor-input]')].find((node) => node.closest('[hidden]') === null)?.focus();
  }, [saving, view]);
  // A narrow editor has no room for every label.
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const node = root.current!;
    const measure = () => { if (node.clientWidth > 0) setNarrow(node.clientWidth < NARROW); };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => { observer.disconnect(); };
  }, []);
  // A dialog is drawn outside the editor's own element, so a key pressed in one does not arrive here.
  const saveByKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.key.toLowerCase() !== 's' || !(mac ? event.metaKey : event.ctrlKey) || event.altKey || event.shiftKey || manifest !== undefined) return;
    event.preventDefault();
    if (!event.isComposing) save();
  });
  useEffect(() => {
    const node = root.current!;
    node.addEventListener('keydown', saveByKey);
    return () => { node.removeEventListener('keydown', saveByKey); };
  }, []);
  // In the lane of the editor's commands. The state grows toward the start, so that no command moves when it changes.
  const commands = manifest !== undefined ? ownership.picker : (
    <>
      <div className={styles.feedback}>
        <span
          className={styles.indicator}
          role="img"
          aria-label={feedbackLabel}
          aria-describedby={feedbackDetail === undefined ? undefined : descriptionId}
          {...tip(feedbackDetail === undefined ? feedbackLabel : `${feedbackLabel}\n${feedbackDetail}`)}
        >
          <Icon name={mode.icon} />
          <span className={styles.cue}>{came ?? mode.cue}</span>
          {readOnlyDraftReview ? <><Icon name={READ_ONLY.icon} /><span>{READ_ONLY.cue}</span></> : null}
          {notice === undefined ? null : <Icon name={notice.icon} />}
        </span>
        {feedbackDetail === undefined ? null : <span id={descriptionId} hidden>{feedbackDetail}</span>}
        <span className={styles.announcement} role="status" aria-label={`${kind} editor feedback`}>
          {notice === undefined ? stateLabel : `${feedbackLabel}. ${notice.detail}`}
        </span>
      </div>
      {waiting === undefined ? null : (
        <IconButton variant="ghost" icon="eye" label="Show stored object" {...tip('Show stored object')} onClick={() => { store.writeSave({ ...waiting, revision: undefined }); }} />
      )}
      {saveState?.kind === 'pending' ? <IconButton variant="ghost" icon="close" label="Cancel save" {...tip('Cancel save')} onClick={() => {
        refocus.current = true;
        saveState.cancel();
      }} /> : null}
      {ownership.picker}
      {narrow ? (
        <>
          <IconButton icon="circle-check" label="Check" {...tip('Check')} disabledReason={checkReason} onClick={check} />
          <IconButton icon="git-compare" label="Changes" {...tip('Changes')} pressed={comparing} disabledReason={changesReason} onClick={showChanges} />
        </>
      ) : (
        <>
          <Button icon="circle-check" disabledReason={checkReason} {...(checked?.kind === 'invalid' ? tip('Retry check') : {})} onClick={check}>Check</Button>
          <Button icon="git-compare" pressed={comparing} disabledReason={changesReason} onClick={showChanges}>Changes</Button>
        </>
      )}
      <Button
        icon="rotate-ccw"
        disabledReason={saving ? 'The draft is being saved.' : draft === undefined ? NO_CHANGES : undefined}
        onClick={() => {
          const active = store.read();
          if (active !== undefined) {
            const saved = live === undefined ? undefined : { host: live, witness: extensionRootOf(live) };
            setResetting({ draft: active, saved });
          }
        }}
      >
        Discard
      </Button>
      <Button
        variant={saveReason === undefined ? 'primary' : 'secondary'}
        icon="arrow-up-from-line"
        busy={saving}
        disabledReason={saveReason}
        {...tip(saveReason === undefined ? 'Save' : `Save\n${saveReason}`, { shortcut: mac ? '⌘S' : 'Ctrl+S' })}
        onClick={save}
      >
        Save
      </Button>
    </>
  );

  return (
    <div
      className={styles.workspace}
      data-warned={warning === undefined ? undefined : ''}
      ref={root}
    >
      {warning === undefined ? null : <Warning tone="warning">{warning}</Warning>}
      <EditorWorkspace
        view={view}
        views={VIEWS}
        onViewChange={(next) => {
          setView(next);
          setAgainstLatest(false);
        }}
        actions={commands}
      >
        <div className={styles.pane} hidden={view !== 'source'}>
          <CodeEditor
            {...restarts}
            uri={sourceUri}
            language="yaml"
            value={text}
            onChange={editableSource ? edit : undefined}
            readOnly={!editableSource}
            accessibleLabel={`${kind} YAML · ${name}`}
            schema={schema}
            presentation={ownership.presentation}
            diagnostics
          />
        </div>
        {view === 'review' ? (
          <div className={styles.pane}>
            <DiffEditor
              uri={reviewUri}
              original={original}
              modified={text}
              language="yaml"
              // The comparison does not say which change was an Undo. An older text of the object, its resourceVersion with it, is not one that a person types.
              onChange={!compareLatest && editableSource ? (next) => { edit(next, { history: true }); } : undefined}
              schema={compareLatest ? undefined : schema}
              accessibleLabel={`${compareLatest ? `Latest ${kind} YAML comparison` : `${kind} YAML diff`} · ${name}`}
            />
          </div>
        ) : null}
      </EditorWorkspace>
      {printed === undefined ? null : <Reason notice={printed} actions={saveState?.kind !== 'kept' ? undefined : <>
        {saveState.conflicts?.map((conflict) => (
          <Button key={conflict.pointer} size="compact" onClick={() => { keepMine(store, conflict); }}>{`Keep my value: ${conflict.pointer}`}</Button>
        ))}
        {saveState.offersStored !== true || live === undefined ? null : (
          <Button size="compact" onClick={() => {
            const dropped = store.read()?.text;
            showStored(store, live, identity);
            if (dropped !== undefined && !store.dirty()) shown.add(dropped);
          }}>Show stored object</Button>
        )}
      </>} />}
      {!confirming || warning === undefined ? null : (
        <ConfirmDialog
          title="Save changes"
          icon="arrow-up-from-line"
          subject={subject}
          tier="plain"
          message={warning}
          confirmLabel="Save"
          onConfirm={() => {
            setConfirming(false);
            send();
          }}
          onCancel={() => { setConfirming(false); }}
        />
      )}
      {resetting === undefined ? null : (
        <ConfirmDialog
          title="Discard draft"
          icon="rotate-cw"
          subject={subject}
          tier="plain"
          message={resetting.saved === undefined ? 'The local draft will be discarded.' : `The local draft will be replaced with the saved ${kind}.`}
          confirmLabel="Discard"
          tone="danger"
          error={resetError}
          onConfirm={reset}
          onCancel={() => { setResetting(undefined); }}
        />
      )}
    </div>
  );
}
