import { Icon, menuTrigger, tip, useMenu, type CodeEditorInitialFold, type CodeEditorPresentation, type CodeEditorPresentationMark } from '@omniviewdev/kit';
import type { Value } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { findManagedFieldsFold, hasFieldManagerEvidence, indexFieldOwnership, mapFieldOwnership, type FieldOwnershipIndex, type FieldOwnershipMapping, type ManagedFieldsFold } from './ownership';
import styles from './WorkloadEditor.module.css';

const LABEL = 'Field managers';
const OFF = 'off';
const MANAGER = 'manager:';
const REANCHOR_DELAY_MS = 120;

type Input = {
  readonly active: boolean;
  readonly baseline: Value | undefined;
  readonly documentKey: string;
  readonly value: string;
  readonly foldText: string | undefined;
};

type Snapshot = {
  readonly baseline: Value;
  readonly value: string;
  readonly index: FieldOwnershipIndex;
  readonly mapping: FieldOwnershipMapping;
};

type Cache = { readonly baseline: Value; readonly index: FieldOwnershipIndex; snapshot?: Snapshot };

function marksFor({ marks }: Snapshot['mapping'], manager: string): readonly CodeEditorPresentationMark[] {
  const result: CodeEditorPresentationMark[] = [];
  for (const { range, claims, changed } of marks) {
    if (!claims.some((claim) => claim.manager === manager)) continue;
    result.push({
      startLineNumber: range.startLineNumber,
      endLineNumber: range.endLineNumber,
      variant: claims.length > 1 ? 'shared' : 'exclusive',
      label: claims.map((claim) => `${claim.manager} — ${claim.operation} · ${claim.subresource || 'main resource'} (${claim.apiVersion})`).join('\n'),
      localChange: changed,
    });
  }
  return result;
}

/** Index only when the lens is opened. A manager switch projects an existing range map. */
export function useFieldOwnershipLens({ active, baseline, documentKey, value, foldText }: Input) {
  const cache = useRef<Cache | undefined>(undefined);
  const [resolved, setResolved] = useState<Snapshot>();
  const [choice, setChoice] = useState<{ documentKey: string; manager: string }>();
  const [foldLookup, setFoldLookup] = useState<{ value: string; fold: ManagedFieldsFold | undefined }>();
  const hasEvidence = useMemo(() => baseline !== undefined && hasFieldManagerEvidence(baseline), [baseline]);
  const atBaseline = resolved?.baseline === baseline ? resolved : undefined;
  const exact = atBaseline?.value === value ? atBaseline : undefined;
  const requested = choice?.documentKey === documentKey ? choice.manager : undefined;
  const selected = requested !== undefined && (atBaseline === undefined || atBaseline.index.managers.includes(requested))
    ? requested : undefined;
  const enabled = hasEvidence && selected !== undefined;
  const atOpeningText = foldText === value;
  if (resolved !== undefined && (resolved.baseline !== baseline || ((!active || !enabled) && resolved.value !== value))) {
    setResolved(undefined);
  }

  const readSnapshot = useCallback((body: Value, text: string): Snapshot => {
    let cached = cache.current;
    if (cached?.baseline !== body) {
      cached = { baseline: body, index: indexFieldOwnership(body) };
      cache.current = cached;
    }
    if (cached.snapshot?.value !== text) {
      cached.snapshot = { baseline: body, value: text, index: cached.index, mapping: mapFieldOwnership(text, cached.index) };
    }
    return cached.snapshot;
  }, []);

  useEffect(() => {
    const cached = cache.current;
    if (cached !== undefined) {
      if (cached.baseline !== baseline) cache.current = undefined;
      else if ((!active || !enabled) && cached.snapshot?.value !== value) cached.snapshot = undefined;
    }
    if (!active || !enabled || baseline === undefined || exact !== undefined) return;
    // Drop old ranges immediately. Coalesce typing, but refresh clean snapshots without that delay.
    const timer = window.setTimeout(() => { setResolved(readSnapshot(baseline, value)); }, atOpeningText ? 0 : REANCHOR_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [active, atOpeningText, baseline, enabled, exact, readSnapshot, value]);

  const revision = useMemo(() => active && hasEvidence ? { baseline, value } : undefined, [active, baseline, hasEvidence, value]);
  const menu = useMenu(() => {
    if (revision === undefined || baseline === undefined) return null;
    const snapshot = readSnapshot(baseline, value);
    const { index, mapping } = snapshot;
    return [{
      kind: 'radio',
      id: 'field-managers',
      label: index.partial || mapping.partial ? 'Partial field ownership' : undefined,
      value: selected !== undefined && index.managers.includes(selected) ? `${MANAGER}${selected}` : OFF,
      options: [{ id: OFF, label: 'Off' }, ...index.managers.map((manager) => ({ id: `${MANAGER}${manager}`, label: manager }))],
      onChange(id) {
        if (id === OFF) {
          setChoice(undefined);
          return;
        }
        setResolved(snapshot);
        setChoice({ documentKey, manager: id.slice(MANAGER.length) });
      },
    }];
  }, revision);

  // Reuse the mark parse on clean refresh, or look up only the fold when Source is visible.
  if (foldLookup?.value !== foldText) {
    if (active && atOpeningText && foldText !== undefined && exact === undefined && !enabled) {
      setFoldLookup({ value: foldText, fold: findManagedFieldsFold(foldText) });
    } else if (foldLookup !== undefined) {
      setFoldLookup(undefined);
    }
  }
  const fold = active && atOpeningText ? exact?.mapping.fold ?? (foldLookup?.value === foldText ? foldLookup?.fold : undefined) : undefined;
  const folds = useMemo((): readonly CodeEditorInitialFold[] | undefined => fold === undefined
    ? undefined : [{ id: 'metadata.managedFields', ...fold }], [fold]);
  const marks = useMemo(() => active && selected !== undefined && exact !== undefined ? marksFor(exact.mapping, selected) : undefined,
    [active, exact, selected]);
  const presentation = useMemo((): CodeEditorPresentation | undefined => folds === undefined && marks === undefined
    ? undefined : { documentKey, value, initialFolds: folds, marks }, [documentKey, folds, marks, value]);

  const pickerLabel = selected === undefined ? LABEL : `${LABEL}: ${selected}`;
  return {
    presentation,
    picker: revision === undefined ? null : (
      <button
        type="button"
        className={styles.lens}
        aria-label={pickerLabel}
        data-selected={selected !== undefined || undefined}
        {...menuTrigger(menu)}
        {...tip(pickerLabel)}
        data-ov-menu-label={LABEL}
      >
        <Icon name="layers" />
        {selected === undefined ? null : <span className={styles.lensName}>{selected}</span>}
        <span className={styles.lensChevron}><Icon name="chevron-down" size={12} /></span>
      </button>
    ),
  };
}
