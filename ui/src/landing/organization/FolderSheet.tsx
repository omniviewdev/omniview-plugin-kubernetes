import { Button, ConfirmDialog, Disclosure, Field, FormActions, IconButton, ListRows, Notice, SegmentedControl, Sheet, Stack, SwatchPicker, TextInput, ValuePicker, type SegmentedOption, type ValuePickerOption } from '@omniviewdev/kit';
import { useState } from 'react';

import type { ConnectionRow } from '../model';

import { editFolder, FOLDER_LIMITS, ICONS, type Folder, type Folders, type Icon, type Patch } from './folders';
import { cleaned, SWATCHES } from './identities';

// The editor of one folder, in the kit's `Sheet`: its name, color and icon, and which connections are in it. It edits a draft and saves ONE change (`editFolder`) of only what the person changed, the members as the ones put in and the ones taken out, so that a field
// they did not touch, or a member another window changed meanwhile, survives their save. A member that is none of the connections listed now is shown apart as unavailable, each with its own remove: the one place such a key is pruned.

const LABELS: Readonly<Record<Icon, string>> = { folder: 'Folder', boxes: 'Resources', server: 'Server', 'flask-conical': 'Lab', shield: 'Shield', globe: 'Globe', wrench: 'Tools', archive: 'Archive' };
const ICON_OPTIONS: ReadonlyArray<SegmentedOption<Icon>> = ICONS.map((icon) => ({ value: icon, icon, tip: LABELS[icon] }));

export type FolderSheetProps = {
  /** The folder as it was when the sheet opened: what the draft starts from and what it is compared with. */
  readonly folder: Folder;
  readonly folders: Folders;
  /** The connections the host lists now: the ones that can be ticked. */
  readonly rows: readonly ConnectionRow[];
  readonly onClose: () => void;
};

export function FolderSheet({ folder, folders, rows, onClose }: FolderSheetProps) {
  const [name, setName] = useState(folder.name);
  const [color, setColor] = useState(folder.color);
  const [icon, setIcon] = useState(folder.icon);
  const [members, setMembers] = useState(folder.members);
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const listed = new Set(rows.map((row) => row.key));
  const gone = [...members].filter((key) => !listed.has(key));
  const added = [...members].filter((key) => !folder.members.has(key));
  const removed = [...folder.members].filter((key) => !members.has(key));
  const patch: Patch = {
    ...(name === folder.name ? {} : { name }),
    ...(color === folder.color ? {} : { color: color ?? null }),
    ...(icon === folder.icon ? {} : { icon: icon ?? null }),
    ...(added.length === 0 ? {} : { add: added }),
    ...(removed.length === 0 ? {} : { remove: removed }),
  };
  const dirty = Object.keys(patch).length > 0;
  // Where what is stored turned unreadable while the sheet is open the draft stays, and nothing can be changed or saved.
  const reason = folders.sentence === undefined ? undefined : 'The saved folders cannot be changed.';
  const blocked = reason ?? (cleaned(name) === '' ? 'Enter a name.' : dirty ? undefined : 'Change a value before saving.');
  const options = rows.map((row): ValuePickerOption => ({ value: row.key, label: row.name, description: row.description }));

  const save = async (): Promise<void> => {
    if (busy) {
      return;
    }

    setBusy(true);
    setFailure(undefined);
    const sentence = await folders.change(editFolder(folder.id, patch));
    setBusy(false);
    if (sentence === undefined) {
      onClose();
    } else {
      setFailure(sentence);
    }
  };
  // A request to close leaves at once when nothing would be lost, asks first when something would, and is not answered while the save runs.
  const ask = (): void => {
    if (!busy) {
      if (dirty) {
        setAsking(true);
      } else {
        onClose();
      }
    }
  };

  return (
    <>
      <Sheet
        title="Edit folder"
        icon="folder"
        size="narrow"
        meta={folder.name}
        onClose={ask}
        footer={<FormActions cancel={{ label: reason === undefined ? 'Cancel' : 'Close', onSelect: ask }} primary={reason === undefined ? { label: 'Save', busy, disabledReason: blocked, onSelect: () => void save() } : undefined} />}
      >
        <Stack gap={12}>
          {folders.sentence === undefined ? null : <Notice tone="warning" live="status">{folders.sentence}</Notice>}
          {failure === undefined ? null : <Notice tone="error" live="alert">{failure}</Notice>}
          <Field label="Name" layout="stacked" required disabledReason={reason}>
            <TextInput
              // The first field of a dialog takes the focus when it opens, as the kit says of `autoFocus`.
              // eslint-disable-next-line jsx-a11y-x/no-autofocus
              autoFocus
              value={name}
              maxLength={FOLDER_LIMITS.name}
              onValueChange={(text) => { setFailure(undefined); setName(text); }}
              onCommit={() => { if (blocked === undefined) { void save(); } }}
            />
          </Field>
          <Field label="Connections" layout="stacked" disabledReason={reason}>
            <ValuePicker label="Connections in the folder" searchable options={options} value={[...members].filter((key) => listed.has(key))} onValueChange={(keys) => { setFailure(undefined); setMembers(new Set([...gone, ...keys])); }} />
          </Field>
          {gone.length === 0 ? null : (
            <Disclosure title="Unavailable connections" meta={String(gone.length)} defaultOpen>
              <ListRows
                label="Unavailable connections"
                rows={gone.map((key) => ({
                  id: key,
                  title: key,
                  detail: 'Not listed now',
                  aside: <IconButton icon="close" size="row" label={`Remove ${key}`} disabledReason={reason} onClick={() => { setFailure(undefined); setMembers(new Set([...members].filter((other) => other !== key))); }} />,
                }))}
              />
            </Disclosure>
          )}
          <Field label="Color" layout="stacked" disabledReason={reason}>
            <Stack direction="row" gap={8} align="center">
              <SwatchPicker options={SWATCHES} value={color ?? null} onValueChange={(next) => { setFailure(undefined); setColor(next); }} />
              {color === undefined || reason !== undefined ? null : <Button size="compact" variant="ghost" icon="rotate-ccw" onClick={() => { setFailure(undefined); setColor(undefined); }}>Use default color</Button>}
            </Stack>
          </Field>
          <Field label="Icon" layout="stacked" disabledReason={reason}>
            <SegmentedControl<Icon> label="Folder icon" options={ICON_OPTIONS} value={icon ?? 'folder'} onValueChange={(next) => { setFailure(undefined); setIcon(next === 'folder' ? undefined : next); }} />
          </Field>
        </Stack>
      </Sheet>
      {asking ? <ConfirmDialog title="Discard changes" message={`Your changes to ${folder.name} are lost, and it goes back to how it was saved.`} confirmLabel="Discard" tone="danger" onConfirm={onClose} onCancel={() => { setAsking(false); }} /> : null}
    </>
  );
}
