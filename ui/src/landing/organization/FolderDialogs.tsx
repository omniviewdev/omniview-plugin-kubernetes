import { Field, FormActions, Notice, Sheet, Stack, Text, TextInput } from '@omniviewdev/kit';
import { useState } from 'react';

import { copyText } from '../clipboard';

import { createFolder, LIMITS } from './schema';
import type { Organization } from './store';

// "Create folder…" (from a connection's menu, `key` is the connection it holds) and "Reset organization…": copy the saved document if you like, then an empty one is swapped over the revision you were shown.

export type Dialog = { readonly kind: 'create'; readonly key?: string | undefined } | { readonly kind: 'reset' };

/** `randomUUID` needs a secure context, and the host serves a browser over plain http. */
const newId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('');

export function FolderDialog({ organization, dialog, onClose }: { readonly organization: Organization; readonly dialog: Dialog; readonly onClose: () => void }) {
  const resetting = dialog.kind === 'reset';
  const [name, setName] = useState('');
  // What the reset asks about: the document as it was when the question opened.
  const [shown] = useState(() => organization.snapshot);
  const [copied, setCopied] = useState<boolean>();
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const empty = !resetting && name.trim() === '';
  const submit = async (): Promise<void> => {
    if (busy || empty) {
      return;
    }

    setBusy(true);
    const sentence = await (resetting ? organization.reset(shown.revision) : organization.change(createFolder(newId(), name, dialog.key)));
    setBusy(false);
    if (sentence === undefined) {
      onClose();
    } else {
      setFailure(sentence);
    }
  };

  return (
    <Sheet
      title={resetting ? 'Reset organization' : 'Create folder'}
      icon={resetting ? 'trash' : 'folder-plus'}
      size="narrow"
      onClose={onClose}
      footer={
        <FormActions
          tone={resetting ? 'danger' : undefined}
          lead={copied === undefined ? undefined : copied ? 'Copied.' : 'Could not copy.'}
          cancel={{ label: 'Cancel', onSelect: onClose }}
          secondary={resetting ? [{ label: 'Copy saved data', onSelect: () => void copyText(JSON.stringify(shown.value, null, 2)).then(setCopied) }] : undefined}
          primary={{ label: resetting ? 'Reset' : 'Create', busy, disabledReason: empty ? 'Enter a name.' : undefined, onSelect: () => void submit() }}
        />
      }
    >
      <Stack gap={12}>
        {resetting ? (
          <>
            <Text>{organization.sentence}</Text>
            <Text>Resetting replaces what is saved with an empty organization: your pins and folders are lost. Copy it first to keep it.</Text>
          </>
        ) : (
          <Field label="Name" layout="stacked">
            <TextInput
              // eslint-disable-next-line jsx-a11y-x/no-autofocus -- the first field of a dialog, as the kit says of `autoFocus`
              autoFocus
              value={name}
              maxLength={LIMITS.name}
              onValueChange={(text) => { setFailure(undefined); setName(text); }}
              onCommit={() => void submit()}
            />
          </Field>
        )}
        {failure === undefined ? null : <Notice tone="error" live="alert">{failure}</Notice>}
      </Stack>
    </Sheet>
  );
}
