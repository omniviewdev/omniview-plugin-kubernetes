import { Button, Chip, ConfirmDialog, Field, FormActions, Notice, RovingGroup, Sheet, Stack, SwatchPicker, TextInput, type SwatchOption } from '@omniviewdev/kit';
import { useState, type KeyboardEvent } from 'react';

import { COLORS, edit, IDENTITY_LIMITS, withTag, type Color, type Identities, type Patch } from './identities';

// The editor of what the person says of one connection, in the kit's `Sheet`: tags, a note and the color of its avatar. It edits a draft that starts from what is stored when it opens and writes only the fields the person changed, in ONE change (`edit`), so that
// a field they did not touch, changed in another window meanwhile, survives their save. Enter adds a tag (text left in the field at Save is added too), Backspace in the empty field takes the last out, a chip's × any. Closing asks first when a change is not saved.

const SWATCHES: readonly SwatchOption[] = COLORS.map((color) => ({ color, label: `${color.charAt(0).toUpperCase()}${color.slice(1)}` }));

export type IdentitySheetProps = {
  /** The connection whose details are edited: its key, and the name the page called it when the editor opened. */
  readonly target: { readonly key: string; readonly name: string };
  readonly identities: Identities;
  /** The person is done: their change is saved, or they chose to leave without it. */
  readonly onClose: () => void;
};

export function IdentitySheet({ target, identities, onClose }: IdentitySheetProps) {
  const { key, name } = target;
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

  // Where what is stored turned unreadable while the sheet is open the draft stays, and nothing can be changed or saved.
  const locked = identities.sentence !== undefined;
  const reason = locked ? 'The saved tags and notes cannot be changed.' : undefined;
  const patchOf = (draft: readonly string[]): Patch => ({
    ...(draft.length === was.tags.length && draft.every((tag, at) => tag === was.tags[at]) ? {} : { tags: draft }),
    ...(note === was.note ? {} : { note }),
    ...(color === was.color ? {} : { color: color ?? null }),
  });
  const dirty = typed !== '' || Object.keys(patchOf(tags)).length > 0;

  const edited = (): void => {
    setProblem(undefined);
    setFailure(undefined);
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
    const added = typed === '' ? tags : withTag(tags, typed);
    if (typeof added === 'string') {
      setProblem(added);
      return;
    }

    setBusy(true);
    setFailure(undefined);
    const sentence = await identities.change(edit(key, patchOf(added)));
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
        title="Tags and note"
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
          <Field label="Tags" layout="stacked" help="Press Enter to add a tag." disabledReason={reason} message={problem === undefined ? undefined : { kind: 'error', text: problem }}>
            <Stack gap={8}>
              {/* The kit's field has no key of its own for Backspace: the keys of the field reach this element as they bubble. */}
              <div role="presentation" onKeyDown={onKeyDown}>
                <TextInput
                  // The first field of a dialog takes the focus when it opens, as the kit says of `autoFocus`: the lint rule is about a page that moves the focus on load.
                  // eslint-disable-next-line jsx-a11y-x/no-autofocus
                  autoFocus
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
