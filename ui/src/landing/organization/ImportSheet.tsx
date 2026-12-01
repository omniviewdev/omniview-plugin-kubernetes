import { Button, Disclosure, FormActions, ListRows, Notice, Sheet, Stack, Text } from '@omniviewdev/kit';
import type { PluginData } from '@omniviewdev/runtime/ui/v1';
import { useState } from 'react';

import type { Answer } from '../hooks';

import type { Found, Importing } from './import';
import { REFUSED } from './schema';

// The offer to import from the previous version, a notice on Home, and the sheet that previews it (`import.ts`). The offer is never taken on the person's behalf: the sheet lists what WILL be added and what cannot be and why, and nothing is written until Import is pressed.

/** The windows that pressed "Not now": until the page is loaded again, as the record's store lives. */
const hidden = new WeakSet<PluginData>();

/** How many rows of a list the sheet draws: the count above it is always exact. */
const SHOWN = 100;

const named = (found: readonly Found[]) => found.map(({ key, name }) => ({ id: key, title: name }));
const plain = (ids: readonly string[]) => ids.map((id) => ({ id, title: id }));

export function ImportOffer({ importing, onReview, tell }: { readonly importing: Importing; readonly onReview: () => void; readonly tell: (answer: Answer) => void }) {
  const { plan, record, store } = importing;
  const [later, setLater] = useState(() => hidden.has(store));
  const count = plan.add.length;
  if (later || record.dismissed || record.done || count === 0) {
    return null;
  }

  const dismiss = (): void => {
    void importing.dismiss().then((sentence) => { if (sentence !== undefined) { tell({ tone: 'error', title: 'Your choice was not saved.', text: sentence }); } });
  };

  return (
    <Notice
      title="Import from the previous version."
      actions={
        <>
          <Button size="compact" onClick={onReview}>Review…</Button>
          <Button size="compact" onClick={() => { hidden.add(store); setLater(true); }}>Not now</Button>
          <Button size="compact" onClick={dismiss}>Do not ask again</Button>
        </>
      }
    >
      {`${String(count)} ${count === 1 ? 'pin' : 'pins'} can be brought here. Nothing in the previous version is changed.`}
    </Notice>
  );
}

function Group({ title, why, rows }: { readonly title: string; readonly why: string; readonly rows: ReadonlyArray<{ readonly id: string; readonly title: string }> }) {
  return rows.length === 0 ? null : (
    <Disclosure title={title} meta={String(rows.length)} defaultOpen>
      <Stack gap={8}>
        <Text as="p" tone="muted">{why}</Text>
        <ListRows label={title} rows={rows.slice(0, SHOWN)} />
        {rows.length > SHOWN ? <Text as="p" tone="muted">{`and ${String(rows.length - SHOWN)} more`}</Text> : null}
      </Stack>
    </Disclosure>
  );
}

export function ImportSheet({ importing, onClose }: { readonly importing: Importing; readonly onClose: () => void }) {
  const { plan, record } = importing;
  const [added, setAdded] = useState<number>();
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const importable = plan.add.length + plan.kept.length > 0;
  const go = async (): Promise<void> => {
    const count = plan.add.length;
    setBusy(true);
    const sentence = await importing.run();
    setBusy(false);
    setFailure(sentence);
    setAdded(sentence === undefined ? count : undefined);
  };

  return (
    <Sheet
      title="Import from the previous version"
      icon="arrow-down-to-line"
      onClose={onClose}
      footer={<FormActions cancel={{ label: importable ? 'Cancel' : 'Close', onSelect: onClose }} primary={importable ? { label: record.done ? 'Import again' : 'Import', busy, onSelect: () => void go() } : undefined} />}
    >
      <Stack gap={12}>
        <Text as="p" tone="muted">Nothing in the previous version is changed or deleted. What you already have here is kept as it is.</Text>
        {failure === undefined ? null : <Notice tone="error" live="alert">{failure}</Notice>}
        {added === undefined ? null : <Notice tone="success" live="status">{added === 0 ? 'Nothing new was added.' : `${String(added)} ${added === 1 ? 'pin was' : 'pins were'} added.`}</Notice>}
        <Group title="Will be added" why="Pinned after the connections you have pinned, in the order they were pinned before." rows={named(plan.add)} />
        <Group title="Already pinned here" why="Kept as they are, and recorded: if you unpin one, it is not pinned again." rows={named(plan.kept)} />
        <Group title="Not found now" why="No connection with this context name is listed now: a kubeconfig that is not loaded, or a context that was renamed or removed. Import again when it is back." rows={plain(plan.none)} />
        <Group title="Found in two kubeconfigs" why="It is not known which one was meant, so none is pinned." rows={plain(plan.many)} />
        <Group title="Left out" why={`${REFUSED.pins} These are left out.`} rows={named(plan.left)} />
        {importable || added !== undefined ? null : <Text as="p">{plan.read === 0 ? 'The previous version saved no pins here, or they cannot be read.' : 'Nothing to import.'}</Text>}
        <Text as="p" tone="muted">Tags, folders and saved views are not imported yet. Later versions of this import will bring them.</Text>
      </Stack>
    </Sheet>
  );
}
