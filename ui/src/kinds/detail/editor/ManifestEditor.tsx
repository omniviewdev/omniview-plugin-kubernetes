import { CodeEditor, ConfirmDialog, DiffEditor, EditorWorkspace, ErrorBody, Icon, IconButton, tip, type EditorView, type IconName } from '@omniviewdev/kit';
import { extensionRootOf, type ExtensionRootV1, type HostRecord, type ResolvedResourceTarget, type ResourceRecord } from '@omniviewdev/runtime/ui/v1';
import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import type { ResourceChangeReviewResultV1, ReviewResourceChangeV1 } from '../../../contract/v1';

import type { DraftStore, ResourceDraft } from './draft';
import { useFieldOwnershipLens } from './fieldOwnershipLens';
import styles from './ManifestEditor.module.css';
import { canDraftSource, checkResourceSource, printSource, rebaseResourceSource, resourceSourceBody, type SourceIdentity } from './source';
import { sameResource, sameResourceRevision } from './sourceIdentity';
import { hasProtectedAnnotations } from './sourceProjection';
import { useResourceSchema } from './useResourceSchema';

const VIEWS = [{ value: 'source', label: 'YAML' }, { value: 'review', label: 'Review changes' }] as const;

type Feedback = { readonly icon: IconName; readonly label: string };
type Mode = Feedback & { readonly cue: string; readonly detail?: string };
type Notice = Feedback & { readonly detail: string };

const LIVE: Mode = { icon: 'activity', label: 'Live source', cue: 'Live' };
const DRAFT: Mode = { icon: 'pencil', label: 'Local draft', cue: 'Draft', detail: 'Closing this tab or reloading the plugin discards the draft.' };
const READ_ONLY: Mode = { icon: 'eye', label: 'Read-only source', cue: 'Read-only' };

const REVIEW_FEEDBACK = {
  applied: { icon: 'status-success', label: 'Earlier changes applied', detail: 'Your later edits are kept. Compare with the latest source before making a new preview.' },
  conflict: { icon: 'status-warning', label: 'Apply conflict', detail: 'Your draft is kept. Compare with the latest source before making a new preview.' },
  'outcome-unknown': { icon: 'status-warning', label: 'Apply outcome unknown', detail: 'The cluster may have applied the changes. Compare with the latest source before trying again.' },
  unavailable: { icon: 'status-warning', label: 'Review unavailable', detail: 'No change was submitted. Open a fresh preview when the resource is readable.' },
  forbidden: { icon: 'status-error', label: 'Cluster access denied', detail: 'The cluster did not authorize this change.' },
  invalid: { icon: 'status-error', label: 'Change not accepted', detail: 'The cluster could not apply this draft. Check the changes before opening a new preview.' },
  unsupported: { icon: 'status-info', label: 'Cluster preview not supported', detail: 'This resource cannot be applied from the editor.' },
  timeout: { icon: 'status-warning', label: 'Review timed out', detail: 'No change was submitted. Open a fresh preview to try again.' },
} as const satisfies Record<NonNullable<ResourceDraft['review']>, Notice>;
const APPLIED: Notice = { icon: 'status-success', label: 'Changes applied', detail: 'The editor reads the saved resource again.' };
const REVIEWING: Notice = { icon: 'loader-circle', label: 'Review pending', detail: 'Preview and confirmation take place in a native window.' };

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
  readonly reviewResourceChange?: ReviewResourceChangeV1 | undefined;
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

export default function ManifestEditor(props: Props) {
  // A plugin bundle reads the running host's kit, not the one it compiled against.
  if (typeof CodeEditor !== 'function' || typeof DiffEditor !== 'function' || typeof EditorWorkspace !== 'function') {
    return <ErrorBody title="Editor unavailable" message={`This version of Omniview does not support the ${props.identity.kind} editor.`} />;
  }
  return <ManifestEditorWorkspace {...props} />;
}

function ManifestEditorWorkspace({ pluginID, identity, draft: store, displayed, current: observed, target, reviewResourceChange }: Props) {
  const { name, namespace, kind } = identity;
  const instance = useId();
  const draft = useSyncExternalStore(store.subscribe, store.read);
  const [openingDraftText] = useState(() => draft?.text);
  const [view, setView] = useState<EditorView>('source');
  const [againstLatest, setAgainstLatest] = useState(false);
  const [resetting, setResetting] = useState<ResetIntent>();
  const [modelEpoch, setModelEpoch] = useState(0);
  const [reviewing, setReviewing] = useState(false);
  const [applied, setApplied] = useState(false);
  const [rebaseError, setRebaseError] = useState<string>();
  const approval = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => {
    approval.current?.abort();
  }, [store]);
  const live = useMemo(() => observed !== undefined && canDraftSource(observed.record, identity) ? observed : undefined, [observed, identity]);
  const current = live?.record;
  const editable = current !== undefined;
  const relation = draft === undefined ? 'clean' : !editable ? 'unavailable' :
    !sameResource(draft.baseline, current) ? 'replaced' : sameResourceRevision(draft.baseline, current) ? 'current' : 'changed';
  const priorReview = draft?.review;
  const needsFreshBaseline = priorReview === 'applied' || priorReview === 'conflict' || priorReview === 'outcome-unknown';
  const canCompareLatest = relation === 'changed' || (relation === 'current' && needsFreshBaseline);
  const compareLatest = view === 'review' && againstLatest && canCompareLatest;
  const editableReview = editable && !compareLatest && (relation === 'clean' || relation === 'current');
  const baseline = draft?.baseline ?? displayed;
  const baselineBody = useMemo(() => baseline === undefined ? undefined : resourceSourceBody(baseline, identity), [baseline, identity]);
  const baselineText = useMemo(() => draft?.original ?? (baselineBody === undefined ? '' : printSource(baselineBody)),
    [baselineBody, draft?.original]);
  const text = draft?.text ?? baselineText;
  const compared = compareLatest ? current : undefined;
  const original = useMemo(() => compared === undefined ? baselineText : printSource(resourceSourceBody(compared, identity)),
    [baselineText, compared, identity]);
  const editableSource = editable || draft !== undefined;
  const format = current?.representation;
  const schemaTarget = (view === 'source' || editableReview) && (draft === undefined ||
    (relation !== 'replaced' && draft.baseline.representation.id === format?.id &&
      draft.baseline.representation.revision === format.revision)) ? target : undefined;
  const assist = useResourceSchema(pluginID, schemaTarget, format);
  const schema = assist.kind === 'available' ? assist.schema : undefined;
  const uri = `file:///omniview/${encodeURIComponent(pluginID)}/manifest/${encodeURIComponent(instance)}/${String(modelEpoch)}`;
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
  const firstDraftText = modelEpoch === 0 && draft !== undefined ? openingDraftText : undefined;
  const foldText = presentationSupported && metadata?.kind === 'map' && Object.hasOwn(metadata.value, 'managedFields')
    ? firstDraftText ?? baselineText
    : undefined;
  const ownership = useFieldOwnershipLens({
    active: view === 'source',
    baseline: ownershipBaseline,
    documentKey: ownershipDocumentKey,
    value: text,
    foldText,
  });
  const subject = { name, kind, meta: namespace };
  const resetLabel = editable ? 'Reset from saved resource…' : 'Discard local draft…';
  const resetError = resetting === undefined ? undefined : resetProblem(resetting, draft, current, kind);
  const checkReason = relation === 'clean' ? 'There are no draft changes.' :
    relation === 'unavailable' ? `The live ${kind} is unavailable.` :
    relation === 'replaced' ? `This draft belongs to the previous ${kind}.` :
    relation === 'changed' ? `The live ${kind} changed. Review or reset the draft first.` : undefined;
  const checked = draft?.check;
  const reviewReason = checkReason ?? (needsFreshBaseline ? 'Compare with the latest source and rebase the draft first.' :
    checked?.kind !== 'valid' ? 'Check the draft locally first.' :
    priorReview === 'unsupported' ? 'The cluster does not support this review.' : undefined);

  const edit = (next: string) => {
    const existing = store.read();
    if (existing?.text === next) return;
    const opening = existing?.baseline ?? displayed;
    if (opening === undefined) return;
    const saved = existing?.original ?? baselineText;
    setApplied(false);
    setRebaseError(undefined);
    const review = existing?.review === 'applied' || existing?.review === 'conflict' || existing?.review === 'outcome-unknown'
      ? existing.review : undefined;
    store.write(next === saved ? undefined : { baseline: opening, original: saved, text: next, review });
  };
  const check = () => {
    const existing = store.read();
    if (existing !== undefined && checkReason === undefined) {
      store.write({ ...existing, check: checkResourceSource(existing.text, existing.baseline, identity) });
    }
  };
  const preview = async () => {
    const existing = store.read();
    if (approval.current !== undefined || existing !== draft || existing?.check?.kind !== 'valid' ||
        reviewReason !== undefined || live === undefined || extensionRootOf(live) === undefined || reviewResourceChange === undefined) return;
    const controller = new AbortController();
    approval.current = controller;
    const unwatch = store.subscribe(() => {
      if (store.read() !== existing) controller.abort();
    });
    setReviewing(true);
    let result: ResourceChangeReviewResultV1;
    try {
      result = await reviewResourceChange(live, existing.check.input, controller.signal);
    } catch {
      result = 'outcome-unknown';
    } finally {
      unwatch();
      approval.current = undefined;
      setReviewing(false);
    }

    const latest = store.read();
    if (latest !== existing) {
      if (latest?.baseline === existing.baseline && (result === 'applied' || result === 'conflict' || result === 'outcome-unknown')) {
        setAgainstLatest(false);
        store.write({ ...latest, review: result });
      }
      return;
    }

    if (result === 'applied') {
      setApplied(true);
      store.write(undefined);
      setModelEpoch(epoch => epoch + 1);
      setView('source');
    } else if (result !== 'cancelled') {
      setAgainstLatest(false);
      store.write({ ...existing, review: result });
    }
  };
  const rebase = () => {
    const existing = store.read();
    if (approval.current !== undefined || !compareLatest || existing === undefined || existing !== draft ||
        live === undefined || extensionRootOf(live) === undefined) return;
    const local = existing.check ?? checkResourceSource(existing.text, existing.baseline, identity);
    if (local.kind === 'invalid') {
      setRebaseError(local.message);
      return;
    }

    if (local.kind === 'unchanged') {
      store.write(undefined);
    } else {
      const { original, text } = rebaseResourceSource(local.input, existing.baseline, live.record, identity);
      store.write(text === original ? undefined : { baseline: live.record, original, text });
    }

    setAgainstLatest(false);
    setRebaseError(undefined);
    setModelEpoch(epoch => epoch + 1);
  };
  const reset = () => {
    if (resetting === undefined) return;
    // The source retires its witness before publishing the replacement to React.
    const rejection = resetProblem(resetting, store.read(), current, kind);
    if (rejection !== undefined) {
      if (resetting.rejection === undefined) setResetting({ ...resetting, rejection });
      return;
    }
    store.write(undefined);
    setModelEpoch(modelEpoch + 1);
    setView('source');
    setAgainstLatest(false);
    setResetting(undefined);
    setRebaseError(undefined);
  };

  const mode = draft !== undefined ? DRAFT : editable ? LIVE : READ_ONLY;
  const readOnlyDraftReview = draft !== undefined && view === 'review' && !editableReview;
  const stateLabel = readOnlyDraftReview ? `${mode.label} · Read-only comparison` : mode.label;
  const clusterNotice = reviewing ? REVIEWING : priorReview === undefined ? applied ? APPLIED : undefined : REVIEW_FEEDBACK[priorReview];
  const notice: Notice | undefined = rebaseError !== undefined
    ? { icon: 'status-error', label: 'Draft not rebased', detail: rebaseError }
    : clusterNotice ?? (
      relation === 'changed' ? { icon: 'status-warning', label: `Live ${kind} changed`, detail: 'Your draft is kept. Compare it with the latest source.' } :
      relation === 'replaced' ? { icon: 'status-warning', label: `${kind} replaced`, detail: `Your draft belongs to the previous ${kind}.` } :
      relation === 'unavailable' ? { icon: 'status-warning', label: 'Live source unavailable', detail: 'Your draft is kept.' } :
      checked?.kind === 'invalid' ? { icon: 'status-error', label: 'Check failed', detail: checked.message } :
      checked?.kind === 'valid' ? { icon: 'status-success', label: 'Local checks passed', detail: `YAML and ${kind} identity checked locally. Nothing was sent to the cluster.` } :
      checked?.kind === 'unchanged' ? { icon: 'status-info', label: `No ${kind} fields changed`, detail: 'Only comments or formatting changed.' } :
      displayed?.coverage.kind === 'partial' ? { icon: 'status-info', label: 'Projected source', detail: displayed.coverage.reason ?? 'This source does not expose every field.' } :
      displayed !== undefined && hasProtectedAnnotations(displayed.body) ? { icon: 'status-info', label: 'Projected source', detail: 'Protected annotations are hidden. This source cannot be edited.' } :
      assist.kind === 'unavailable' ? { icon: 'status-warning', label: 'Schema assistance unavailable', detail: 'Schema validation and completions are unavailable for this source.' } : undefined
    );
  const feedbackLabel = notice === undefined ? stateLabel : `${stateLabel} · ${notice.label}`;
  const feedbackDetail = notice?.detail === undefined || mode.detail === undefined ? notice?.detail ?? mode.detail : `${notice.detail}\n${mode.detail}`;
  // The badge is passive; keyboard focus on its related command reveals the same details.
  const actionLabel = canCompareLatest ? 'Compare with latest' : 'Check locally';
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
              disabledReason={draft === undefined ? 'There are no draft changes.' : undefined}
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
              onChange={editableReview ? edit : undefined}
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
          <span className={clusterNotice === undefined && rebaseError === undefined ? styles.announcement : styles.result}
            role="status" aria-label={`${kind} editor feedback`}>
            {notice === undefined ? stateLabel : `${feedbackLabel}. ${notice.detail}`}
          </span>
        </div>
        {canCompareLatest ? (
          <IconButton icon="split" label="Compare with latest" {...actionTip} variant="primary" onClick={() => {
            setView('review');
            setAgainstLatest(true);
          }} />
        ) : (
          <IconButton
            icon="check"
            label="Check locally"
            {...actionTip}
            variant={checkReason === undefined && checked?.kind !== 'valid' ? 'primary' : 'secondary'}
            disabledReason={checkReason}
            onClick={check}
          />
        )}
        {compareLatest ? (
          <IconButton icon="rotate-cw" label="Rebase draft" variant="secondary"
            {...tip('Rebase draft\nKeep your edits on the latest saved source. Check the result before previewing again.')}
            disabledReason={reviewing ? 'Close the native review first.' : undefined} onClick={rebase} />
        ) : reviewResourceChange !== undefined && (editable || draft !== undefined) ? (
          <IconButton icon="split" label="Preview on cluster" variant={reviewReason === undefined ? 'primary' : 'secondary'}
            busy={reviewing} disabledReason={reviewReason} onClick={() => { void preview(); }} />
        ) : null}
        {reviewing ? <IconButton icon="close" label="Cancel review" variant="secondary" onClick={() => { approval.current?.abort(); }} /> : null}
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
