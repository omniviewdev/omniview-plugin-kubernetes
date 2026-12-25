import { Button, Disclosure, FormActions, ListRows, Notice, Sheet, Stack, Text } from '@omniviewdev/kit';
import { useState } from 'react';

import type { Answer } from '../hooks';

import { MARKS, type Importing, type Plan } from './import';

// The offer to import from the previous version, a notice on Home, and the sheet that previews it (`import.ts`). Nothing is written until Import is pressed. The sheet is labels, counts and names, and no explanatory prose.

/** How many rows of a list the sheet draws: the count above it is always exact. */
const SHOWN = 100;

/** Each kind: its heading, and its name in a count. */
const KINDS = {
  name: { title: 'Names', one: 'name', many: 'names' },
  pin: { title: 'Pins', one: 'pin', many: 'pins' },
  tags: { title: 'Tags', one: 'set of tags', many: 'sets of tags' },
  note: { title: 'Notes', one: 'note', many: 'notes' },
  color: { title: 'Colours', one: 'colour', many: 'colours' },
  recent: { title: 'Recent', one: 'recent connection', many: 'recent connections' },
  folder: { title: 'Folders', one: 'folder', many: 'folders' },
} as const;

type Row = { readonly id: string; readonly title: string; readonly detail?: string | undefined };

/** What counts bring (one for each of `MARKS`), as one list: "3 pins, 2 sets of tags, and 1 note". Nothing: the empty text. */
const said = (counts: readonly number[]): string =>
  new Intl.ListFormat('en').format(MARKS.flatMap((mark, at) => (counts[at] === 0 ? [] : [`${String(counts[at])} ${KINDS[mark][counts[at] === 1 ? 'one' : 'many']}`])));

/** Every row that is not imported, with its reason: what is set already, what is left out, a folder's rules that cannot come, the ids that match none or two connections, and the keys that could not be read. */
const notImported = (plan: Plan): Row[] => [
  ...MARKS.flatMap((mark) => [
    ...plan[mark].kept.map(({ key, name }) => ({ id: `${mark}:${key}`, title: name, detail: `${KINDS[mark].title} · Already set` })),
    ...plan[mark].left.map(({ key, name, text }) => ({ id: `${mark}:${key}`, title: name, detail: `${KINDS[mark].title} · ${text}` })),
  ]),
  ...plan.folder.add.flatMap(({ key, name, value: { refused } }) => (refused === undefined ? [] : [{ id: `rules:${key}`, title: name, detail: `Rules not imported: ${refused}` }])),
  ...plan.none.map((id) => ({ id: `none:${id}`, title: id, detail: 'Not found' })),
  ...plan.many.map(([id, marks]) => ({ id: `many:${id}`, title: id, detail: `${marks.map((mark) => KINDS[mark].title).join(', ')} · In two kubeconfigs` })),
  ...plan.unread.map((what) => ({ id: `unread:${what}`, title: what, detail: 'Could not be read' })),
  ...plan.lost,
];

export function ImportOffer({ importing, onReview, tell }: { readonly importing: Importing; readonly onReview: () => void; readonly tell: (answer: Answer) => void }) {
  const { plan, record } = importing;
  if (record.dismissed || record.done || plan === undefined || MARKS.every((mark) => plan[mark].add.length === 0)) {
    return null;
  }

  const dismiss = (): void => {
    void importing.dismiss().then((sentence) => { if (sentence !== undefined) { tell({ tone: 'error', title: sentence, text: '' }); } });
  };

  return (
    <Notice
      actions={
        <>
          <Button size="compact" onClick={onReview}>Review…</Button>
          <Button size="compact" onClick={dismiss}>Do not ask again</Button>
        </>
      }
    >
      Import from the previous version
    </Notice>
  );
}

function Group({ title, rows }: { readonly title: string; readonly rows: readonly Row[] }) {
  return rows.length === 0 ? null : (
    <Disclosure title={title} count={rows.length} defaultOpen>
      <Stack gap={8}>
        <ListRows label={title} rows={rows.slice(0, SHOWN)} />
        {rows.length > SHOWN ? <Text as="p" tone="muted">{`+${String(rows.length - SHOWN)}`}</Text> : null}
      </Stack>
    </Disclosure>
  );
}

function Preview({ importing, plan, onClose }: { readonly importing: Importing; readonly plan: Plan; readonly onClose: () => void }) {
  const { record } = importing;
  const [added, setAdded] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const importable = MARKS.some((mark) => plan[mark].add.length + plan[mark].kept.length > 0);
  const go = async (): Promise<void> => {
    setBusy(true);
    const done = await importing.run(plan);
    setBusy(false);
    const wrote = typeof done === 'string' ? '' : said(done);
    setFailure(typeof done === 'string' ? done : undefined);
    setAdded(typeof done === 'string' ? undefined : wrote === '' ? 'Nothing imported' : `Imported: ${wrote}`);
  };

  return (
    <Sheet
      title="Import from the previous version"
      icon="arrow-down-to-line"
      onClose={onClose}
      footer={<FormActions lead={failure === undefined ? (added === undefined ? undefined : <Notice tone="success" live="status">{added}</Notice>) : <Notice tone="error" live="alert">{failure}</Notice>} cancel={{ label: importable ? 'Cancel' : 'Close', onSelect: onClose }} primary={importable ? { label: record.done ? 'Import again' : 'Import', busy, onSelect: () => void go() } : undefined} />}
    >
      <Stack gap={12}>
        {MARKS.map((mark) => <Group key={mark} title={KINDS[mark].title} rows={plan[mark].add.map(({ key, name, text }) => ({ id: key, title: name, detail: text }))} />)}
        <Group title="Not imported" rows={notImported(plan)} />
        {importable || added !== undefined ? null : <Text as="p">Nothing to import</Text>}
      </Stack>
    </Sheet>
  );
}

/** The sheet: the preview of a plan, or, while a document it writes cannot be read, which one. Nothing while a previous key or the connections have not been read. */
export function ImportSheet({ importing, onClose }: { readonly importing: Importing; readonly onClose: () => void }) {
  const { plan, blocked } = importing;
  if (plan !== undefined) {
    return <Preview importing={importing} plan={plan} onClose={onClose} />;
  }

  return blocked.length === 0 ? null : (
    <Sheet title="Import from the previous version" icon="arrow-down-to-line" onClose={onClose} footer={<FormActions cancel={{ label: 'Close', onSelect: onClose }} />}>
      <Stack gap={12}>
        {blocked.map((sentence) => <Notice key={sentence} tone="warning">{sentence}</Notice>)}
      </Stack>
    </Sheet>
  );
}
