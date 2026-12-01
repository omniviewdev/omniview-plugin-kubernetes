import { Button, Disclosure, FormActions, ListRows, Notice, Sheet, Stack, Text } from '@omniviewdev/kit';
import { Fragment, useState } from 'react';

import type { Answer } from '../hooks';

import { MARKS, type Found, type Importing, type Plan } from './import';
import { said as ruled } from './rules';

// The offer to import from the previous version, a notice on Home, and the sheet that previews it (`import.ts`). The offer is never taken on the person's behalf: the sheet lists what WILL be added and what cannot be and why, and nothing is written until Import is pressed.

/** How many rows of a list the sheet draws: the count above it is always exact. */
const SHOWN = 100;

/** What the sheet says of each kind: its name, how it is counted, and how what is brought changes on the way. */
const KINDS = {
  pin: { title: 'Pins', one: 'pin', many: 'pins', how: 'Pinned after the connections you have pinned, in the order they were pinned before.' },
  tags: { title: 'Tags', one: 'set of tags', many: 'sets of tags', how: 'Tidied as they are here: spaces and invisible characters, and two tags that differ only in case are one.' },
  note: { title: 'Notes', one: 'note', many: 'notes', how: 'The description of a connection becomes its note, on one line.' },
  color: { title: 'Colours', one: 'colour', many: 'colours', how: 'The nearest colour of those here: where it is only the closest, the row says so.' },
  recent: { title: 'Recent connections', one: 'recent connection', many: 'recent connections', how: 'Mixed in by time with the connections you opened lately.' },
  folder: { title: 'Folders', one: 'folder', many: 'folders', how: 'After the folders you have, in the order they had before, in the colour and icon closest to their own. One named like a folder of yours is not added, and yours gets nothing.' },
} as const;

const named = (found: ReadonlyArray<Found & { readonly text?: string | undefined }>) => found.map(({ key, name, text }) => ({ id: key, title: name, detail: text }));
const plain = (ids: readonly string[]) => ids.map((id) => ({ id, title: id }));
/** What counts bring (one for each of `MARKS`), as one list: "3 pins, 2 sets of tags, and 1 note". Nothing: the empty text. */
const said = (counts: readonly number[]): string =>
  new Intl.ListFormat('en').format(MARKS.flatMap((mark, at) => (counts[at] === 0 ? [] : [`${String(counts[at])} ${KINDS[mark][counts[at] === 1 ? 'one' : 'many']}`])));

export function ImportOffer({ importing, onReview, tell }: { readonly importing: Importing; readonly onReview: () => void; readonly tell: (answer: Answer) => void }) {
  const { plan, record } = importing;
  const what = plan === undefined ? '' : said(MARKS.map((mark) => plan[mark].add.length));
  if (record.dismissed || record.done || what === '') {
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
          <Button size="compact" onClick={dismiss}>Do not ask again</Button>
        </>
      }
    >
      {`${what} can be brought here. Nothing in the previous version is changed.`}
    </Notice>
  );
}

function Group({ title, why, rows }: { readonly title: string; readonly why: string; readonly rows: ReadonlyArray<{ readonly id: string; readonly title: string; readonly detail?: string | undefined }> }) {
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
    setAdded(typeof done === 'string' ? undefined : wrote === '' ? 'Nothing new was added.' : `Added: ${wrote}.`);
  };
  const rules = plan.folder.add.flatMap(({ key, name, value: { rules: items, refused } }) => (refused !== undefined ? [{ id: key, title: name, detail: `Rules not imported: ${refused}` }] : items.length === 0 ? [] : [{ id: key, title: name, detail: `Rules: ${ruled(items)}.` }]));

  return (
    <Sheet
      title="Import from the previous version"
      icon="arrow-down-to-line"
      onClose={onClose}
      footer={<FormActions lead={failure === undefined ? (added === undefined ? undefined : <Notice tone="success" live="status">{added}</Notice>) : <Notice tone="error" live="alert">{failure}</Notice>} cancel={{ label: importable ? 'Cancel' : 'Close', onSelect: onClose }} primary={importable ? { label: record.done ? 'Import again' : 'Import', busy, onSelect: () => void go() } : undefined} />}
    >
      <Stack gap={12}>
        <Text as="p" tone="muted">Nothing in the previous version is changed or deleted. What you already have here is kept as it is.</Text>
        {plan.unread.map((what) => <Notice key={what} tone="warning">{`${what} of the previous version could not be read, so none of it is imported now.`}</Notice>)}
        {MARKS.map((mark) => (
          <Fragment key={mark}>
            <Group title={`${KINDS[mark].title} to add`} why={KINDS[mark].how} rows={named(plan[mark].add)} />
            <Group title={`${KINDS[mark].title} you have already`} why="Kept as they are, and recorded: none is added, and none comes back if you remove it." rows={named(plan[mark].kept)} />
            <Group title={`${KINDS[mark].title} left out`} why="Left out whole, never cut. They stay in the previous version." rows={named(plan[mark].left)} />
          </Fragment>
        ))}
        <Group title="Rules of the folders" why="A folder comes with all of its rules or none: a rule that cannot be brought exactly would widen or narrow it. Then it comes with the connections you added by hand, and no rules." rows={rules} />
        <Group title="Not found now" why="No connection with this context name is listed now: a kubeconfig that is not loaded, or a context that was renamed or removed. Import again when it is back." rows={plain(plan.none)} />
        <Group title="Found in two kubeconfigs" why="It is not known which one was meant, so nothing is imported for it." rows={plain(plan.many)} />
        {importable || added !== undefined ? null : <Text as="p">Nothing to import.</Text>}
        <Text as="p" tone="muted">Saved views and display names are not imported yet; later versions of this import will bring them. Avatar and folder images and the metric, node shell and debug settings cannot be imported.</Text>
      </Stack>
    </Sheet>
  );
}

/** The sheet: the preview of a plan, or, while a document it writes cannot be read, which one and that nothing is imported. Nothing while a previous key or the connections have not been read. */
export function ImportSheet({ importing, onClose }: { readonly importing: Importing; readonly onClose: () => void }) {
  const { plan, blocked } = importing;
  if (plan !== undefined) {
    return <Preview importing={importing} plan={plan} onClose={onClose} />;
  }

  return blocked.length === 0 ? null : (
    <Sheet title="Import from the previous version" icon="arrow-down-to-line" onClose={onClose} footer={<FormActions cancel={{ label: 'Close', onSelect: onClose }} />}>
      <Stack gap={12}>
        {blocked.map((what) => <Notice key={what} tone="warning">{`Your saved ${what} could not be read, so nothing can be imported now.`}</Notice>)}
      </Stack>
    </Sheet>
  );
}
