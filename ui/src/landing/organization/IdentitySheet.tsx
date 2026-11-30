import { Button, Chip, ConfirmDialog, Field, FormActions, Notice, RovingGroup, Sheet, Stack, SwatchPicker, TextInput, type SwatchOption } from '@omniviewdev/kit';
import { useState, type KeyboardEvent } from 'react';

import { all, COLORS, IDENTITY_LIMITS, setColor, setNote, setTags, withTag, type Color, type Identities } from './identities';

// The editor of what the person says of one connection (the mock's `Name and tags` sheet, without its name field and its image: a later slice adds the name): its tags, a note and the color of its avatar, in the kit's `Sheet` and its form parts. It edits a DRAFT and writes
// only what the person changed, as the field-level operations of `identities.ts`, in ONE change (all of them or none): so a change made to a field they did not touch, in another window, survives their save, and the later save of one field wins that field. The
// draft is what was stored when the editor opened and does not follow the store while it is open. A tag is added with Enter (text still in the field when Save is pressed is added too: it was meant), the last one is taken out by Backspace in the empty field, and
// any is taken out by its chip. Closing it asks first when there is a change that is not saved (`ConfirmDialog`, as the kit does for a draft), and only Escape and the close control close it, never a press beside it (the `Sheet`'s rule). It says why a save did not come to
// be in a notice that stays until the person edits again, and where what is stored becomes unreadable while it is open (another window or tool wrote a later version) it keeps the draft, read-only, and says so: nothing can be written.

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
  // What the connection had when the editor opened, in what the store holds at that moment: the draft is compared to it, and what the person did not change is not written.
  const [was] = useState(() => {
    const identity = identities.read(key);
    return { tags: identity?.tags ?? [], note: identity?.note ?? '', color: identity?.color };
  });
  const [tags, setDraftTags] = useState<readonly string[]>(was.tags);
  const [note, setDraftNote] = useState(was.note);
  const [color, setDraftColor] = useState<Color | undefined>(was.color);
  const [typed, setTyped] = useState('');
  // The message of the tags' field (what a tag typed cannot be), and the sentence of why the last save did not come to be.
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);

  const locked = identities.locked;
  const frozen = locked ? 'The saved tags cannot be changed.' : busy ? 'Saving…' : undefined;
  // The operations that write what differs from what was there: each field on its own.
  const stepsOf = (draft: readonly string[]) => [
    ...(draft.length === was.tags.length && draft.every((tag, at) => tag === was.tags[at]) ? [] : [setTags(key, draft)]),
    ...(note === was.note ? [] : [setNote(key, note)]),
    ...(color === was.color ? [] : [setColor(key, color)]),
  ];
  const dirty = typed !== '' || stepsOf(tags).length > 0;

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
    const sentence = await identities.change(all(...stepsOf(added)));
    setBusy(false);
    if (sentence === undefined) {
      onClose();
    } else {
      setFailure(sentence);
    }
  };
  // A close that is asked for (Escape, the close control, Cancel) leaves at once when nothing would be lost, and asks first when something would.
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
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Backspace' && typed === '' && tags.length > 0 && frozen === undefined && !event.nativeEvent.isComposing && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      edited();
      setDraftTags(tags.slice(0, -1));
    }
  };

  return (
    <>
      <Sheet
        title="Edit tags"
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
          <Field label="Tags" layout="stacked" help="Press Enter to add a tag." message={problem === undefined ? undefined : { kind: 'error', text: problem }}>
            <Stack gap={8}>
              {/* The keys of the field reach this element as they bubble: the kit's field has no key of its own for Backspace. */}
              <div role="presentation" onKeyDown={onKeyDown}>
                <TextInput
                  // The first field of a dialog takes the focus when it opens, as the kit says of `TextInput`'s `autoFocus`: the rule is about a page that moves the focus on load.
                  // eslint-disable-next-line jsx-a11y-x/no-autofocus
                  autoFocus
                  value={typed}
                  placeholder="Add a tag"
                  maxLength={IDENTITY_LIMITS.tag}
                  readOnly={frozen !== undefined}
                  invalid={problem !== undefined}
                  dirty={typed !== ''}
                  onValueChange={(text) => {
                    edited();
                    setTyped(text);
                  }}
                  onCommit={add}
                  onRevert={() => {
                    edited();
                    setTyped('');
                  }}
                />
              </div>
              {tags.length === 0 ? null : (
                <RovingGroup label="Added tags" gap={4} wrap>
                  {tags.map((tag) =>
                    frozen === undefined ? (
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
                    ) : (
                      <Chip key={tag} data-ov-tip={tag}>
                        {tag}
                      </Chip>
                    ),
                  )}
                </RovingGroup>
              )}
            </Stack>
          </Field>
          <Field label="Note" layout="stacked" aside="optional">
            <TextInput
              value={note}
              maxLength={IDENTITY_LIMITS.note}
              readOnly={frozen !== undefined}
              onValueChange={(text) => {
                edited();
                setDraftNote(text);
              }}
            />
          </Field>
          <Field label="Avatar color" layout="stacked">
            <Stack direction="row" gap={8} align="center">
              <SwatchPicker
                options={frozen === undefined ? SWATCHES : SWATCHES.map((swatch) => ({ ...swatch, disabledReason: frozen }))}
                value={color ?? null}
                onValueChange={(next) => {
                  edited();
                  setDraftColor(next);
                }}
              />
              {color === undefined || frozen !== undefined ? null : (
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
          message={`Your changes to the tags of ${name} are lost, and it goes back to how it was saved.`}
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
