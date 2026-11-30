import { ConfirmDialog, Field, FormActions, Notice, Sheet, Stack, Text, TextInput } from '@omniviewdev/kit';
import { useState } from 'react';

import { copyText } from '../clipboard';

import { createFolder, deleteFolder, FOLDER_LIMITS, type Folder, type Folders } from './folders';
import type { Resettable } from './reset';
import { CHANGED, reset } from './store';

export type Dialog = { readonly kind: 'create'; readonly key?: string | undefined } | { readonly kind: 'reset'; readonly document: Resettable };

/** `randomUUID` needs a secure context, and the host serves a browser over plain http. */
const newId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** `onClose` is told why when the person has to know: the document changed since they were shown it, so nothing was reset and the same revision would conflict again. */
export function FolderDialog({ folders, dialog, onClose }: { readonly folders: Folders; readonly dialog: Dialog; readonly onClose: (told?: string) => void }) {
  const target = dialog.kind === 'reset' ? dialog.document : undefined;
  const key = dialog.kind === 'create' ? dialog.key : undefined;
  const [text, setText] = useState('');
  const [copied, setCopied] = useState<boolean>();
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const empty = target === undefined && text.trim() === '';
  const submit = async (): Promise<void> => {
    if (busy || empty) {
      return;
    }

    setBusy(true);
    const sentence = await (target === undefined ? folders.change(createFolder(newId(), text, key)) : reset(target.store, target.shown.revision, target.empty));
    setBusy(false);
    if (sentence === undefined || sentence === CHANGED) {
      onClose(sentence);
    } else {
      setFailure(sentence);
    }
  };

  return (
    <Sheet
      title={target === undefined ? 'Create folder' : `Reset ${target.name}`}
      icon={target === undefined ? 'folder-plus' : 'trash'}
      size="narrow"
      onClose={() => { onClose(); }}
      footer={
        <FormActions
          tone={target === undefined ? undefined : 'danger'}
          lead={copied === undefined ? undefined : copied ? 'Copied.' : 'Could not copy.'}
          cancel={{ label: 'Cancel', onSelect: () => { onClose(); } }}
          secondary={target === undefined ? undefined : [{ label: 'Copy saved data', onSelect: () => void copyText(JSON.stringify(target.shown.value, null, 2)).then(setCopied) }]}
          primary={{ label: target === undefined ? 'Create' : 'Reset', busy, disabledReason: empty ? 'Enter a name.' : undefined, onSelect: () => void submit() }}
        />
      }
    >
      <Stack gap={12}>
        {target === undefined ? (
          <Field label="Name" layout="stacked">
            <TextInput
              // eslint-disable-next-line jsx-a11y-x/no-autofocus -- the first field of a dialog, as the kit says of `autoFocus`
              autoFocus
              value={text}
              maxLength={FOLDER_LIMITS.name}
              onValueChange={(next) => { setFailure(undefined); setText(next); }}
              onCommit={() => void submit()}
            />
          </Field>
        ) : (
          <Text>{`What is saved for your ${target.name} cannot be read by this version, so it is shown empty and cannot be changed. Resetting replaces it with an empty one: your ${target.name} are lost. Copy it first to keep it.`}</Text>
        )}
        {failure === undefined ? null : <Notice tone="error" live="alert">{failure}</Notice>}
      </Stack>
    </Sheet>
  );
}

/** The question before a folder is deleted, which says its connections are kept. The page leaves the folder (`onLeave`) as the person confirms, so that it never says "Missing folder" of what it has just deleted; `onClose` when the person leaves without, and once it is gone. */
export function DeleteFolderDialog({ folders, folder, onLeave, onClose }: { readonly folders: Folders; readonly folder: Folder; readonly onLeave: () => void; readonly onClose: () => void }) {
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const confirm = async (): Promise<void> => {
    setBusy(true);
    onLeave();
    const sentence = await folders.change(deleteFolder(folder.id));
    setBusy(false);
    if (sentence === undefined) {
      onClose();
    } else {
      setFailure(sentence);
    }
  };

  return <ConfirmDialog title="Delete folder" icon="trash" subject={{ name: folder.name, kind: 'Folder' }} message="The folder is deleted. The connections in it are kept." confirmLabel="Delete" tone="danger" busy={busy} error={failure} onConfirm={() => void confirm()} onCancel={onClose} />;
}
