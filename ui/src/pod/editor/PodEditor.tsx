import { CodeEditor, ConfirmDialog, DiffEditor, EditorWorkspace, ErrorBody, IconButton, Status, tip, type EditorView } from '@omniviewdev/kit';
import type { ResolvedResourceTarget, ResourceRecord } from '@omniviewdev/runtime/ui/v1';
import { useId, useMemo, useState, useSyncExternalStore } from 'react';

import type { DraftStore, PodDraft } from './draft';
import styles from './PodEditor.module.css';
import { canDraftPod, checkPodSource, podSourceBody, printSource, samePod, samePodRevision } from './source';
import { usePodSchema } from './usePodSchema';

const VIEWS = [{ value: 'source', label: 'YAML' }, { value: 'review', label: 'Review changes' }] as const;

type Props = {
  readonly pluginID: string;
  readonly name: string;
  readonly namespace: string;
  readonly draft: DraftStore;
  readonly displayed: ResourceRecord | undefined;
  readonly current: ResourceRecord | undefined;
  readonly target: ResolvedResourceTarget | undefined;
};

function documentKey(record: ResourceRecord | undefined): string {
  if (record === undefined) return 'unavailable';
  const { address, incarnation } = record.reference;
  return encodeURIComponent(JSON.stringify([
    address.provider, address.authority, address.type, address.id, address.scope[0]?.value, incarnation,
    record.sourceRevision, record.representation.id, record.representation.revision,
  ]));
}

export default function PodEditor(props: Props) {
  // A plugin bundle reads the running host's kit, not the one it compiled against.
  if (typeof CodeEditor !== 'function' || typeof DiffEditor !== 'function' || typeof EditorWorkspace !== 'function') {
    return <ErrorBody title="Editor unavailable" message="This version of Omniview does not support the Pod editor." />;
  }
  return <PodEditorWorkspace {...props} />;
}

function PodEditorWorkspace({ pluginID, name, namespace, draft: store, displayed, current, target }: Props) {
  const instance = useId();
  const draft = useSyncExternalStore(store.subscribe, store.read);
  const [view, setView] = useState<EditorView>('source');
  const [againstLatest, setAgainstLatest] = useState(false);
  const [resetting, setResetting] = useState<{ draft: PodDraft; saved: ResourceRecord | undefined }>();
  const [modelEpoch, setModelEpoch] = useState(0);
  const editable = current !== undefined && canDraftPod(current);
  const relation = draft === undefined ? 'clean' : !editable ? 'unavailable' :
    !samePod(draft.baseline, current) ? 'replaced' : samePodRevision(draft.baseline, current) ? 'current' : 'changed';
  const compareLatest = view === 'review' && againstLatest && relation === 'changed';
  const editableReview = editable && (relation === 'clean' || relation === 'current');
  const source = draft === undefined ? displayed : compareLatest ? current : undefined;
  const savedText = useMemo(() => source === undefined ? undefined : printSource(podSourceBody(source)), [source]);
  const text = draft?.text ?? savedText ?? '';
  const original = (compareLatest ? savedText : draft?.original) ?? text;
  const editableSource = editable || draft !== undefined;
  const format = current?.representation;
  const schemaTarget = (view === 'source' || editableReview) && (draft === undefined ||
    (relation !== 'replaced' && draft.baseline.representation.id === format?.id &&
      draft.baseline.representation.revision === format.revision)) ? target : undefined;
  const assist = usePodSchema(pluginID, schemaTarget, format);
  const schema = assist.kind === 'available' ? assist.schema : undefined;
  const uri = `file:///omniview/${encodeURIComponent(pluginID)}/pod/${encodeURIComponent(instance)}/${String(modelEpoch)}`;
  // A watch update replaces the clean model, not its undo history. An edited draft keeps its old observation.
  const baseline = draft?.baseline ?? displayed;
  const baselineKey = useMemo(() => documentKey(baseline), [baseline]);
  const compared = compareLatest ? current : undefined;
  const comparisonKey = useMemo(() => documentKey(compared), [compared]);
  const sourceUri = `${uri}/${baselineKey}/source.yaml`;
  const reviewUri = editableReview ? sourceUri :
    `${uri}/${baselineKey}/${compareLatest ? `latest/${comparisonKey}` : 'original'}/review.yaml`;
  const subject = { name, kind: 'Pod', meta: namespace };
  const resetLabel = editable ? 'Reset from saved resource…' : 'Discard local draft…';
  const resetError = resetting !== undefined && draft !== resetting.draft ? 'The draft changed. Open the confirmation again.' :
    resetting?.saved !== undefined && (!editable || !samePod(resetting.saved, current)) ? 'The saved Pod changed. Nothing was reset.' : undefined;
  const checkReason = relation === 'clean' ? 'There are no draft changes.' :
    relation === 'unavailable' ? 'The live Pod is unavailable.' :
    relation === 'replaced' ? 'This draft belongs to the previous Pod.' :
    relation === 'changed' ? 'The live Pod changed. Review or reset the draft first.' : undefined;
  const checked = draft?.check;
  const checkLabel = checked?.kind === 'invalid' ? 'Retry check' : 'Check changes';

  const edit = (next: string) => {
    const existing = store.read();
    if (existing?.text === next) return;
    const baseline = existing?.baseline ?? current;
    const saved = existing?.original ?? savedText;
    if (baseline === undefined || saved === undefined || (existing === undefined && !editable)) return;
    store.write(next === saved ? undefined : { baseline, original: saved, text: next });
  };
  const check = () => {
    const existing = store.read();
    if (existing !== undefined && checkReason === undefined) {
      store.write({ ...existing, check: checkPodSource(existing.text, existing.baseline) });
    }
  };
  const reset = () => {
    if (resetError !== undefined) return;
    store.write(undefined);
    setModelEpoch(modelEpoch + 1);
    setView('source');
    setAgainstLatest(false);
    setResetting(undefined);
  };

  const notice = relation === 'changed' ? { role: 'attention', text: 'The live Pod changed. Your draft is kept.' } as const :
    relation === 'replaced' ? { role: 'attention', text: 'This Pod was replaced. Your draft belongs to the previous Pod.' } as const :
    relation === 'unavailable' ? { role: 'attention', text: 'Live source unavailable. Your draft is kept.' } as const :
    checked?.kind === 'invalid' ? { role: 'error', text: checked.message } as const :
    checked?.kind === 'valid' ? { role: 'healthy', text: 'YAML and Pod identity checked locally. Nothing was sent.' } as const :
    checked?.kind === 'unchanged' ? { role: 'info', text: 'No Pod fields changed.' } as const :
    assist.kind === 'unavailable' ? { role: 'attention', text: 'Schema assistance is unavailable.' } as const : undefined;

  return (
    <div className={styles.workspace} data-pod-editor="">
      <EditorWorkspace
        view={view}
        views={VIEWS}
        onViewChange={setView}
        actions={
          <IconButton
            icon="rotate-cw"
            variant="ghost"
            label={resetLabel}
            {...tip(resetLabel)}
            disabledReason={draft === undefined ? 'There are no draft changes.' : undefined}
            onClick={() => {
              const active = store.read();
              if (active !== undefined) setResetting({ draft: active, saved: editable ? current : undefined });
            }}
          />
        }
      >
        <div className={styles.pane} hidden={view !== 'source'}>
          <CodeEditor
            uri={sourceUri}
            language="yaml"
            value={text}
            onChange={editableSource ? edit : undefined}
            readOnly={!editableSource}
            accessibleLabel={`Pod YAML · ${name}`}
            schema={schema}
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
              accessibleLabel={`${compareLatest ? 'Latest Pod YAML comparison' : 'Pod YAML diff'} · ${name}`}
            />
          </div>
        ) : null}
      </EditorWorkspace>
      <footer className={styles.footer} aria-label="Pod editor actions">
        <Status role="info" {...tip('Edits are not sent to the cluster. Closing this window, quitting Omniview, or reloading the plugin discards the draft.')}>
          {draft !== undefined ? 'Local draft' : editable ? 'Live source' : 'Read-only source'}
        </Status>
        <div className={styles.feedback} role="status">
          {notice === undefined ? null : <Status role={notice.role}>{notice.text}</Status>}
        </div>
        {relation === 'changed' ? (
          <IconButton icon="split" label="Compare with latest" {...tip('Compare with latest')} variant="primary" onClick={() => {
            setView('review');
            setAgainstLatest(true);
          }} />
        ) : (
          <IconButton
            icon="check"
            label={checkLabel}
            {...tip(checkLabel)}
            variant={checkReason === undefined && checked?.kind !== 'valid' ? 'primary' : 'secondary'}
            disabledReason={checkReason}
            onClick={check}
          />
        )}
      </footer>
      {resetting === undefined ? null : (
        <ConfirmDialog
          title={resetting.saved === undefined ? 'Discard draft' : 'Reset editor'}
          icon="rotate-cw"
          subject={subject}
          tier="plain"
          message={resetting.saved === undefined ? 'The local draft will be discarded.' : 'The local draft will be replaced with the saved Pod.'}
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
