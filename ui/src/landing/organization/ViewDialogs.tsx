import { useUnsaved } from '@omniviewdev/runtime/ui/v2';
import { ConfirmDialog, Field, FormActions, Notice, Sheet, Stack, TextInput } from '@omniviewdev/kit';
import { useState } from 'react';

import { newId } from './schema';
import { deleteView, renameView, replaceView, saveView, VIEW_LIMITS, type Operation, type Params, type View, type Views } from './views';

/** What the person is asked of a view. A save and a replace hold the page's parameters as they were when it was asked. */
export type ViewAsk = { readonly kind: 'save'; readonly params: Params } | { readonly kind: 'rename' | 'delete'; readonly view: View } | { readonly kind: 'replace'; readonly view: View; readonly params: Params };

const WORDS = {
  save: { title: 'Save view', verb: 'Save' },
  rename: { title: 'Rename view', verb: 'Rename' },
  replace: { title: 'Replace saved view', verb: 'Replace' },
  delete: { title: 'Delete view', verb: 'Delete' },
} as const;

/** `onLeave` is called as a delete is confirmed, so that the page never says it is the view it has just deleted; `onClose` is told the id of a view just saved, which the page is then tied to. */
export function ViewDialog({ views, ask, onLeave, onClose }: { readonly views: Views; readonly ask: ViewAsk; readonly onLeave: () => void; readonly onClose: (saved?: string) => void }) {
  const [text, setText] = useState(ask.kind === 'rename' ? ask.view.name : '');
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const named = ask.kind === 'save' || ask.kind === 'rename';
  const empty = named && text.trim() === '';
  useUnsaved(WORDS[ask.kind].title, named && !busy && !empty && text !== (ask.kind === 'rename' ? ask.view.name : ''));
  const submit = async (): Promise<void> => {
    if (busy || empty) {
      return;
    }

    setBusy(true);
    const id = newId();
    const operation: Operation = ask.kind === 'save' ? saveView(id, text, ask.params) : ask.kind === 'rename' ? renameView(ask.view.id, text) : ask.kind === 'replace' ? replaceView(ask.view.id, ask.params) : deleteView(ask.view.id);
    if (ask.kind === 'delete') {
      onLeave();
    }

    const sentence = await views.change(operation);
    setBusy(false);
    if (sentence === undefined) {
      onClose(ask.kind === 'save' ? id : undefined);
    } else {
      setFailure(sentence);
    }
  };
  const close = () => {
    onClose();
  };

  if (ask.kind === 'replace' || ask.kind === 'delete') {
    const { title, verb } = WORDS[ask.kind];
    return <ConfirmDialog title={title} icon={ask.kind === 'delete' ? 'trash' : 'repeat'} subject={{ name: ask.view.name, kind: 'View' }} message="" confirmLabel={verb} tone="danger" busy={busy} error={failure} onConfirm={() => void submit()} onCancel={close} />;
  }

  return (
    <Sheet
      title={WORDS[ask.kind].title}
      icon="bookmark"
      size="narrow"
      onClose={close}
      footer={<FormActions cancel={{ label: 'Cancel', onSelect: close }} primary={{ label: WORDS[ask.kind].verb, busy, disabledReason: empty ? 'Enter a name.' : undefined, onSelect: () => void submit() }} />}
    >
      <Stack gap={12}>
        <Field label="Name" layout="stacked">
          <TextInput
            // eslint-disable-next-line jsx-a11y-x/no-autofocus -- the first field of a dialog, as the kit says of `autoFocus`
            autoFocus
            value={text}
            maxLength={VIEW_LIMITS.name}
            onValueChange={(next) => { setFailure(undefined); setText(next); }}
            onCommit={() => void submit()}
          />
        </Field>
        {failure === undefined ? null : <Notice tone="error" live="alert">{failure}</Notice>}
      </Stack>
    </Sheet>
  );
}
