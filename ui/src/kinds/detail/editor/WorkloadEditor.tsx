import { CodeEditor, ConfirmDialog, DiffEditor, EditorWorkspace, ErrorBody, Icon, IconButton, tip, type EditorView, type IconName } from '@omniviewdev/kit';
import { extensionRootOf, type ExtensionRootV1, type HostRecord, type ResolvedResourceTarget, type ResourceRecord } from '@omniviewdev/runtime/ui/v2';
import { useId, useMemo, useState, useSyncExternalStore } from 'react';

import type { DraftStore, ResourceDraft } from './draft';
import { useFieldOwnershipLens } from './fieldOwnershipLens';
import { saveDraft } from './save';
import { canDraftSource, checkResourceSource, resourceSourceBody, printSource, type SourceIdentity } from './source';
import { sameResource, sameResourceRevision } from './sourceIdentity';
import { useResourceSchema } from './useResourceSchema';
import styles from './WorkloadEditor.module.css';

const VIEWS = [{ value: 'source', label: 'YAML' }, { value: 'review', label: 'Review changes' }] as const;

type Feedback = { readonly icon: IconName; readonly label: string };
type Mode = Feedback & { readonly cue: string; readonly detail?: string };
type Notice = Feedback & { readonly detail: string };

const LIVE: Mode = { icon: 'activity', label: 'Live source', cue: 'Live' };
const DRAFT: Mode = { icon: 'pencil', label: 'Local draft', cue: 'Draft', detail: 'Closing this tab or reloading the plugin discards the draft.' };
const READ_ONLY: Mode = { icon: 'eye', label: 'Read-only source', cue: 'Read-only' };
const SAVING: Notice = { icon: 'loader-circle', label: 'Saving', detail: 'Waiting for Omniview to confirm and save.' };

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
      saved.witness === undefined || extensionRootOf(saved.host) !== saved.witness) {
    return `The saved ${kind} changed. Nothing was reset.`;
  }
  return undefined;
}

type Props = {
  readonly pluginID: string;
  readonly identity: SourceIdentity;
  readonly draft: DraftStore;
  readonly displayed: ResourceRecord | undefined;
  readonly current: HostRecord | undefined;
  readonly target: ResolvedResourceTarget | undefined;
};

function documentKeys(record: ResourceRecord | undefined) {
  if (record === undefined) return { resource: 'unavailable', snapshot: 'unavailable' };
  const { address, incarnation } = record.reference;
  const resource = encodeURIComponent(JSON.stringify([
    address.provider, address.authority, address.type, address.id, address.scope[0]?.value, incarnation,
  ]));
  const snapshot = encodeURIComponent(JSON.stringify([record.sourceRevision, record.representation.id, record.representation.revision]));
  return { resource, snapshot: `${resource}/${snapshot}` };
}

export default function WorkloadEditor(props: Props) {
  // A plugin bundle reads the running host's kit, not the one it compiled against.
  if (typeof CodeEditor !== 'function' || typeof DiffEditor !== 'function' || typeof EditorWorkspace !== 'function') {
    return <ErrorBody title="Editor unavailable" message={`This version of Omniview does not support the ${props.identity.kind} editor.`} />;
  }
  return <WorkloadEditorWorkspace {...props} />;
}

function WorkloadEditorWorkspace({ pluginID, identity, draft: store, displayed, current: observed, target }: Props) {
  const { name, namespace, kind } = identity;
  const instance = useId();
  const draft = useSyncExternalStore(store.subscribe, store.read);
  const saveState = useSyncExternalStore(store.subscribe, store.readSave);
  const saving = saveState?.kind === 'pending';
  const [openingDraftText] = useState(() => draft?.text);
  const [view, setView] = useState<EditorView>('source');
  const [againstLatest, setAgainstLatest] = useState(false);
  const [resetting, setResetting] = useState<ResetIntent>();
  const [modelEpoch, setModelEpoch] = useState(0);
  const live = useMemo(() => observed !== undefined && canDraftSource(observed.record, identity) ? observed : undefined, [observed, identity]);
  const current = live?.record;
  const editable = current !== undefined;
  const relation = draft === undefined ? 'clean' : !editable ? 'unavailable' :
    !sameResource(draft.baseline, current) ? 'replaced' : sameResourceRevision(draft.baseline, current) ? 'current' : 'changed';
  const compareLatest = view === 'review' && againstLatest && relation === 'changed';
  const editableReview = editable && (relation === 'clean' || relation === 'current');
  const baseline = draft?.baseline ?? displayed;
  const baselineBody = useMemo(() => baseline === undefined ? undefined : resourceSourceBody(baseline, identity), [baseline, identity]);
  const baselineText = useMemo(() => draft?.original ?? (baselineBody === undefined ? '' : printSource(baselineBody)),
    [baselineBody, draft?.original]);
  const text = draft?.text ?? baselineText;
  const compared = compareLatest ? current : undefined;
  const original = useMemo(() => compared === undefined ? baselineText : printSource(resourceSourceBody(compared, identity)),
    [baselineText, compared, identity]);
  // The draft that was sent stays as it is until the host answers.
  const editableSource = !saving && (editable || draft !== undefined);
  const format = current?.representation;
  const schemaTarget = format !== undefined && (view === 'source' || editableReview) && (draft === undefined ||
    (relation !== 'replaced' && draft.baseline.representation.id === format.id &&
      draft.baseline.representation.revision === format.revision)) ? target : undefined;
  const assist = useResourceSchema(pluginID, schemaTarget);
  const schema = assist.kind === 'available' ? assist.schema : undefined;
  const uri = `file:///omniview/${encodeURIComponent(pluginID)}/workload/${encodeURIComponent(instance)}/${String(modelEpoch)}`;
  // A watch update replaces the clean model, not its undo history. An edited draft keeps its old observation.
  const { resource: ownershipDocumentKey, snapshot: baselineKey } = useMemo(() => documentKeys(baseline), [baseline]);
  const comparisonKey = useMemo(() => documentKeys(compared).snapshot, [compared]);
  const sourceUri = `${uri}/${baselineKey}/source.yaml`;
  const reviewUri = editableReview ? sourceUri :
    `${uri}/${baselineKey}/${compareLatest ? `latest/${comparisonKey}` : 'original'}/review.yaml`;
  const presentationSupported = CodeEditor.supportsPresentation === true;
  const ownershipBaseline = useMemo(() => presentationSupported && baseline !== undefined && (baseline === current || canDraftSource(baseline, identity))
    ? baselineBody : undefined, [baseline, baselineBody, current, identity, presentationSupported]);
  const metadata = baselineBody?.kind === 'map' ? baselineBody.value.metadata : undefined;
  const foldSource = !presentationSupported || metadata?.kind !== 'map' || !Object.hasOwn(metadata.value, 'managedFields')
    ? undefined : draft === undefined ? 'printed' : modelEpoch === 0 && draft.text === openingDraftText ? 'draft' : undefined;
  const ownership = useFieldOwnershipLens({
    active: view === 'source',
    baseline: ownershipBaseline,
    documentKey: ownershipDocumentKey,
    value: text,
    foldSource,
  });
  const subject = { name, kind, meta: namespace };
  const resetLabel = editable ? 'Reset from saved resource…' : 'Discard local draft…';
  const resetError = resetting === undefined ? undefined : resetProblem(resetting, draft, current, kind);
  const checkReason = saving ? 'The draft is being saved.' :
    relation === 'clean' ? 'There are no draft changes.' :
    relation === 'unavailable' ? `The live ${kind} is unavailable.` :
    relation === 'replaced' ? `This draft belongs to the previous ${kind}.` :
    relation === 'changed' ? `The live ${kind} changed. Review or reset the draft first.` : undefined;
  const checked = draft?.check;
  const checkLabel = checked?.kind === 'invalid' ? 'Retry check' : 'Check changes';

  const edit = (next: string) => {
    const existing = store.read();
    if (existing?.text === next) return;
    store.writeSave(undefined);
    const opening = existing?.baseline ?? displayed;
    if (opening === undefined) return;
    const saved = existing?.original ?? baselineText;
    store.write(next === saved ? undefined : { baseline: opening, original: saved, text: next });
  };
  const check = () => {
    const existing = store.read();
    if (existing !== undefined && checkReason === undefined) {
      store.writeSave(undefined);
      store.write({ ...existing, check: checkResourceSource(existing.text, existing.baseline, identity) });
    }
  };
  const save = () => {
    if (live !== undefined && checkReason === undefined) void saveDraft(pluginID, store, live, identity);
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
    store.write(undefined);
    setModelEpoch(modelEpoch + 1);
    setView('source');
    setAgainstLatest(false);
    setResetting(undefined);
  };

  const mode = draft !== undefined ? DRAFT : editable ? LIVE : READ_ONLY;
  const readOnlyDraftReview = draft !== undefined && view === 'review' && !editableReview;
  const stateLabel = readOnlyDraftReview ? `${mode.label} · Read-only comparison` : mode.label;
  const notice: Notice | undefined =
    saving ? SAVING :
    saveState?.kind === 'saved' ? { icon: 'status-success', label: 'Saved', detail: `The ${kind} was saved.` } :
    saveState?.kind === 'kept' ? saveState :
    displayed !== undefined && displayed.coverage.kind !== 'complete' ? { icon: 'status-info', label: 'Partial read', detail: `Only part of this ${kind} was read, so it cannot be saved.` } :
    relation === 'changed' ? { icon: 'status-warning', label: `Live ${kind} changed`, detail: 'Your draft is kept. Compare it with the latest source.' } :
    relation === 'replaced' ? { icon: 'status-warning', label: `${kind} replaced`, detail: `Your draft belongs to the previous ${kind}.` } :
    relation === 'unavailable' ? { icon: 'status-warning', label: 'Live source unavailable', detail: 'Your draft is kept.' } :
    checked?.kind === 'invalid' ? { icon: 'status-error', label: 'Check failed', detail: checked.message } :
    checked?.kind === 'valid' ? { icon: 'status-success', label: 'Local checks passed', detail: `YAML and ${kind} identity checked locally. Nothing was sent to the cluster.` } :
    checked?.kind === 'unchanged' ? { icon: 'status-info', label: `No ${kind} fields changed`, detail: 'Only comments or formatting changed.' } :
    assist.kind === 'unavailable' ? { icon: 'status-warning', label: 'Schema assistance unavailable', detail: 'Schema validation and completions are unavailable for this source.' } : undefined;
  const feedbackLabel = notice === undefined ? stateLabel : `${stateLabel} · ${notice.label}`;
  const feedbackDetail = notice?.detail === undefined || mode.detail === undefined ? notice?.detail ?? mode.detail : `${notice.detail}\n${mode.detail}`;
  // The badge is passive; keyboard focus on its related command reveals the same details.
  const actionLabel = relation === 'changed' ? 'Compare with latest' : checkLabel;
  const actionTip = tip(feedbackDetail === undefined ? actionLabel : `${actionLabel}\n${feedbackDetail}`);
  const descriptionId = `${instance}-editor-feedback`;

  return (
    <div className={styles.workspace}>
      <EditorWorkspace
        view={view}
        views={VIEWS}
        onViewChange={setView}
        actions={
          <>
            {ownership.picker}
            <IconButton
              icon="rotate-cw"
              variant="ghost"
              label={resetLabel}
              {...tip(resetLabel)}
              disabledReason={saving ? 'The draft is being saved.' : draft === undefined ? 'There are no draft changes.' : undefined}
              onClick={() => {
                const active = store.read();
                if (active !== undefined) {
                  const saved = live === undefined ? undefined : { host: live, witness: extensionRootOf(live) };
                  setResetting({ draft: active, saved });
                }
              }}
            />
          </>
        }
      >
        <div className={styles.pane} hidden={view !== 'source'}>
          <CodeEditor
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
              onChange={editableReview && !saving ? edit : undefined}
              schema={editableReview ? schema : undefined}
              accessibleLabel={`${compareLatest ? `Latest ${kind} YAML comparison` : `${kind} YAML diff`} · ${name}`}
            />
          </div>
        ) : null}
      </EditorWorkspace>
      <footer className={styles.footer} aria-label={`${kind} editor actions`}>
        <div className={styles.feedback}>
          <span
            className={styles.indicator}
            role="img"
            aria-label={feedbackLabel}
            aria-describedby={feedbackDetail === undefined ? undefined : descriptionId}
            {...tip(feedbackDetail === undefined ? feedbackLabel : `${feedbackLabel}\n${feedbackDetail}`)}
          >
            <Icon name={mode.icon} />
            {mode.cue}
            {readOnlyDraftReview ? <><Icon name={READ_ONLY.icon} /><span>{READ_ONLY.cue}</span></> : null}
            {notice === undefined ? null : <Icon name={notice.icon} />}
          </span>
          {feedbackDetail === undefined ? null : <span id={descriptionId} hidden>{feedbackDetail}</span>}
          <span className={styles.announcement} role="status" aria-label={`${kind} editor feedback`}>
            {notice === undefined ? stateLabel : `${feedbackLabel}. ${notice.detail}`}
          </span>
        </div>
        {relation === 'changed' ? (
          <IconButton icon="split" label="Compare with latest" {...actionTip} variant="primary" onClick={() => {
            setView('review');
            setAgainstLatest(true);
          }} />
        ) : (
          <IconButton
            icon="check"
            label={checkLabel}
            {...actionTip}
            variant="secondary"
            disabledReason={checkReason}
            onClick={check}
          />
        )}
        <IconButton
          icon="arrow-up-from-line"
          label="Save changes"
          {...tip(checkReason === undefined ? 'Save changes' : `Save changes\n${checkReason}`)}
          variant={checkReason === undefined ? 'primary' : 'secondary'}
          disabledReason={checkReason}
          onClick={save}
        />
      </footer>
      {resetting === undefined ? null : (
        <ConfirmDialog
          title={resetting.saved === undefined ? 'Discard draft' : 'Reset editor'}
          icon="rotate-cw"
          subject={subject}
          tier="plain"
          message={resetting.saved === undefined ? 'The local draft will be discarded.' : `The local draft will be replaced with the saved ${kind}.`}
          confirmLabel={resetting.saved === undefined ? 'Discard' : 'Reset'}
          tone="danger"
          error={resetError}
          onConfirm={reset}
          onCancel={() => { setResetting(undefined); }}
        />
      )}
    </div>
  );
}
