import { Button, Chip, ConfirmDialog, Field, FormActions, Notice, RovingGroup, Sheet, Stack, SwatchPicker, TextInput } from '@omniviewdev/kit';
import { useState, type KeyboardEvent } from 'react';

import type { ConnectionVerbResultV1 } from '../../contract/v1';

import { edit, IDENTITY_LIMITS, SWATCHES, withTag, type Color, type Identities, type Patch } from './identities';

// The editor of what the person says of one connection, in the kit's `Sheet`: tags, a note and the color of its avatar. It edits a draft that starts from what is stored when it opens and writes only the fields the person changed, in ONE change (`edit`), so that
// a field they did not touch, changed in another window meanwhile, survives their save. Enter adds a tag (text left in the field at Save is added too), Backspace in the empty field takes the last out, a chip's × any. Closing asks first when a change is not saved.
// Where the host can rename the connection it also edits its name: a name that was changed goes to the host's `rename` first, and to nothing else, and the host's sentence, when it refuses, is shown on the field with what was typed kept. An empty name gives the
// original name back: the button empties the field.

/** How the sheet renames the connection where the host can (`ConnectionsHostV1.rename`): the name the host says of it now, and the call that gives it another (an empty name gives its original back). The answer is the host's own sentence when it refuses. */
export type Renaming = { readonly was: string; readonly apply: (name: string) => Promise<ConnectionVerbResultV1> };

export type IdentitySheetProps = {
  /** The connection whose details are edited: its key, the name the page called it when the editor opened and, where the host can rename it, how. */
  readonly target: { readonly key: string; readonly name: string; readonly rename?: Renaming | undefined };
  readonly identities: Identities;
  /** The person is done: their change is saved, or they chose to leave without it. */
  readonly onClose: () => void;
};

export function IdentitySheet({ target, identities, onClose }: IdentitySheetProps) {
  const { key, name, rename } = target;
  const [was] = useState(() => {
    const identity = identities.entries.get(key);
    return { tags: identity?.tags ?? [], note: identity?.note ?? '', color: identity?.color };
  });
  const [tags, setDraftTags] = useState<readonly string[]>(was.tags);
  const [note, setDraftNote] = useState(was.note);
  const [color, setDraftColor] = useState<Color | undefined>(was.color);
  const [typed, setTyped] = useState('');
  // What a tag typed cannot be, and why the last save did not come to be.
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  // The name typed, which only the host's `rename` is given, and the host's sentence while it refuses it.
  const [named, setNamed] = useState(rename?.was ?? '');
  const [refused, setRefused] = useState<string | undefined>(undefined);

  // Where what is stored turned unreadable while the sheet is open the draft stays, and nothing can be changed or saved.
  const locked = identities.sentence !== undefined;
  const reason = locked ? 'The saved tags and notes cannot be changed.' : undefined;
  const patchOf = (draft: readonly string[]): Patch => ({
    ...(draft.length === was.tags.length && draft.every((tag, at) => tag === was.tags[at]) ? {} : { tags: draft }),
    ...(note === was.note ? {} : { note }),
    ...(color === was.color ? {} : { color: color ?? null }),
  });
  const renaming = rename !== undefined && named !== rename.was ? rename : undefined;
  const dirty = typed !== '' || renaming !== undefined || Object.keys(patchOf(tags)).length > 0;

  const edited = (): void => {
    setProblem(undefined);
    setFailure(undefined);
    setRefused(undefined);
  };
  const add = (): void => {
    const added = withTag(tags, typed);
    if (typeof added === 'string') {
      setProblem(added);
      return;
    }

    edited();
    setDraftTags(added);
    setTyped('');
  };
  const save = async (): Promise<void> => {
    if (busy || !dirty) {
      return;
    }

    const added = typed === '' ? tags : withTag(tags, typed);
    if (typeof added === 'string') {
      setProblem(added);
      return;
    }

    setBusy(true);
    setFailure(undefined);
    // The name goes first, to the host that keeps it: one it refuses is told on its field, and nothing else is saved.
    const answer = await renaming?.apply(named);
    if (answer?.ok === false) {
      setBusy(false);
      setRefused(answer.reason);
      setFailure(answer.reason);
      return;
    }

    const patch = patchOf(added);
    const sentence = Object.keys(patch).length === 0 ? undefined : await identities.change(edit(key, patch));
    setBusy(false);
    if (sentence === undefined) {
      onClose();
    } else {
      setFailure(sentence);
    }
  };
  // A request to close (Escape, the close control, Cancel) leaves at once when nothing would be lost, asks first when something would, and is not answered while the save runs.
  const ask = (): void => {
    if (busy) {
      return;
    }

    if (dirty) {
      setAsking(true);
    } else {
      onClose();
    }
  };
  // A key held down repeats: it must not eat a chip a tag at a time.
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Backspace' && !event.repeat && typed === '' && tags.length > 0 && !locked && !event.nativeEvent.isComposing && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      edited();
      setDraftTags(tags.slice(0, -1));
    }
  };

  return (
    <>
      <Sheet
        title={rename === undefined ? 'Tags and note' : 'Name and tags'}
        icon="pencil"
        size="narrow"
        meta={name}
        onClose={ask}
        footer={
          <FormActions
            cancel={{ label: locked ? 'Close' : 'Cancel', onSelect: ask }}
            primary={locked ? undefined : { label: 'Save', busy, disabledReason: dirty ? undefined : 'Change a value before saving.', onSelect: () => void save() }}
          />
        }
      >
        <Stack gap={12}>
          {identities.sentence === undefined ? null : (
            <Notice tone="warning" live="status">
              {identities.sentence}
            </Notice>
          )}
          {failure === undefined ? null : (
            <Notice tone="error" live="alert">
              {failure}
            </Notice>
          )}
          {rename === undefined ? null : (
            <>
              <Field label="Display name" layout="stacked" help="Shown in place of the original name. Your kubeconfig is not changed." disabledReason={reason} message={refused === undefined ? undefined : { kind: 'error', text: refused }}>
                <TextInput
                  // The first field of a dialog takes the focus when it opens, as the kit says of `autoFocus`.
                  // eslint-disable-next-line jsx-a11y-x/no-autofocus
                  autoFocus
                  value={named}
                  placeholder="Original name"
                  onValueChange={(text) => {
                    edited();
                    setNamed(text);
                  }}
                  onCommit={() => void save()}
                />
              </Field>
              {named === '' || locked ? null : (
                <Stack direction="row">
                  <Button
                    size="compact"
                    variant="ghost"
                    icon="rotate-ccw"
                    onClick={() => {
                      edited();
                      setNamed('');
                    }}
                  >
                    Reset to original name
                  </Button>
                </Stack>
              )}
            </>
          )}
          <Field label="Tags" layout="stacked" help="Press Enter to add a tag." disabledReason={reason} message={problem === undefined ? undefined : { kind: 'error', text: problem }}>
            <Stack gap={8}>
              {/* The kit's field has no key of its own for Backspace: the keys of the field reach this element as they bubble. */}
              <div role="presentation" onKeyDown={onKeyDown}>
                <TextInput
                  // The first field of a dialog takes the focus when it opens, as the kit says of `autoFocus`: the display name where there is one, else this.
                  autoFocus={rename === undefined}
                  value={typed}
                  placeholder="Add a tag"
                  maxLength={IDENTITY_LIMITS.tag}
                  onValueChange={(text) => {
                    edited();
                    setTyped(text);
                  }}
                  onCommit={add}
                />
              </div>
              {tags.length === 0 ? null : (
                <RovingGroup label="Added tags" gap={4} wrap>
                  {tags.map((tag) =>
                    locked ? (
                      <Chip key={tag} data-ov-tip={tag}>
                        {tag}
                      </Chip>
                    ) : (
                      <Chip
                        key={tag}
                        data-ov-tip={tag}
                        onRemove={() => {
                          edited();
                          setDraftTags(tags.filter((other) => other !== tag));
                        }}
                      >
                        {tag}
                      </Chip>
                    ),
                  )}
                </RovingGroup>
              )}
            </Stack>
          </Field>
          <Field label="Note" layout="stacked" aside="optional" help="Saved as plain text on this computer. Do not put passwords or tokens here." disabledReason={reason}>
            <TextInput
              value={note}
              maxLength={IDENTITY_LIMITS.note}
              onValueChange={(text) => {
                edited();
                setDraftNote(text);
              }}
            />
          </Field>
          <Field label="Avatar color" layout="stacked" disabledReason={reason}>
            <Stack direction="row" gap={8} align="center">
              <SwatchPicker
                options={SWATCHES}
                value={color ?? null}
                onValueChange={(next) => {
                  edited();
                  setDraftColor(next);
                }}
              />
              {color === undefined || locked ? null : (
                <Button
                  size="compact"
                  variant="ghost"
                  icon="rotate-ccw"
                  onClick={() => {
                    edited();
                    setDraftColor(undefined);
                  }}
                >
                  Use default color
                </Button>
              )}
            </Stack>
          </Field>
        </Stack>
      </Sheet>
      {asking ? (
        <ConfirmDialog
          title="Discard changes"
          message={`Your changes to ${name} are lost, and it goes back to how it was saved.`}
          confirmLabel="Discard"
          tone="danger"
          onConfirm={onClose}
          onCancel={() => {
            setAsking(false);
          }}
        />
      ) : null}
    </>
  );
}
