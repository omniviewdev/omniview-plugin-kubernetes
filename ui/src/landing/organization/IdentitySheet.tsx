import { useUnsaved } from '@omniviewdev/runtime/ui/v2';
import { Avatar, Chip, ConfirmDialog, Field, FormActions, Notice, RovingGroup, Select, Sheet, Stack, Text, TextInput, type IdentityRef, type SelectOption } from '@omniviewdev/kit';
import { useState, type KeyboardEvent } from 'react';

import { ENVIRONMENTS, isEnvironment, UNAVAILABLE } from './environments';
import { edit, IDENTITY_LIMITS, SHEET_TITLE, withTag, type Identities, type Patch } from './identities';

// The editor of what the person says of one connection, in the kit's `Sheet`: tags, a note and the environment it is. Its name, color and tile are the host's (`editIdentity`). It edits a draft that starts from what is stored when it opens and writes only the fields the person changed, in ONE change (`edit`), so that
// a field they did not touch, changed in another window meanwhile, survives their save. Enter adds a tag (text left in the field at Save is added too), Backspace in the empty field takes the last out, a chip's × any. Closing asks first when a change is not saved.

/** What the environment's select offers: none, which clears it, and the closed choices. */
const ENVIRONMENT_OPTIONS: readonly SelectOption[] = [{ value: '', label: 'None' }, ...ENVIRONMENTS.map(({ id, label }) => ({ value: id, label }))];

export type IdentitySheetProps = {
  /** The connection whose details are edited: its key, and the name and the tile the page gave it when the editor opened. */
  readonly target: { readonly key: string; readonly name: string; readonly identity: IdentityRef | undefined };
  readonly identities: Identities;
  /** The person is done: their change is saved, or they chose to leave without it. */
  readonly onClose: () => void;
};

export function IdentitySheet({ target, identities, onClose }: IdentitySheetProps) {
  const { key, name } = target;
  const [was] = useState(() => {
    const identity = identities.entries.get(key);
    return { tags: identity?.tags ?? [], note: identity?.note ?? '', environment: identity?.environment };
  });
  const [tags, setDraftTags] = useState<readonly string[]>(was.tags);
  const [note, setDraftNote] = useState(was.note);
  const [environment, setDraftEnvironment] = useState(was.environment);
  const [typed, setTyped] = useState('');
  // What a tag typed cannot be, and why the last save did not come to be.
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);

  // A draft that was kept while what is stored turned unreadable is told as not saved.
  const why = identities.unavailable(key);
  const locked = why !== undefined;
  const reason = locked ? 'Cannot be changed' : undefined;
  // An environment that this version does not know (a later one wrote it) is listed, unavailable, so that the select says what is stored: it stays unless the person chooses another or none.
  const known = was.environment === undefined || isEnvironment(was.environment);
  const environments = known ? ENVIRONMENT_OPTIONS : [...ENVIRONMENT_OPTIONS, { value: was.environment ?? '', label: UNAVAILABLE, disabled: true }];
  const patchOf = (draft: readonly string[]): Patch => ({
    ...(draft.length === was.tags.length && draft.every((tag, at) => tag === was.tags[at]) ? {} : { tags: draft }),
    ...(note === was.note ? {} : { note }),
    ...(environment === was.environment ? {} : { environment: isEnvironment(environment) ? environment : null }),
  });
  const dirty = typed !== '' || Object.keys(patchOf(tags)).length > 0;
  useUnsaved(SHEET_TITLE, dirty && !busy);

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
        title={SHEET_TITLE}
        icon="tags"
        size="narrow"
        onClose={ask}
        footer={
          <FormActions
            cancel={{ label: locked ? 'Close' : 'Cancel', onSelect: ask }}
            primary={locked ? undefined : { label: 'Save', busy, disabledReason: dirty ? undefined : 'No changes', onSelect: () => void save() }}
          />
        }
      >
        <Stack gap={12}>
          <Stack direction="row" gap={8} align="center">
            {target.identity === undefined ? null : <Avatar identity={target.identity} size={20} />}
            <Text>{name}</Text>
          </Stack>
          {why === undefined ? null : (
            <Notice tone="warning" live="status">
              {why}
            </Notice>
          )}
          {failure === undefined ? null : (
            <Notice tone="error" live="alert">
              {failure}
            </Notice>
          )}
          <Field label="Tags" layout="stacked" disabledReason={reason} message={problem === undefined ? undefined : { kind: 'error', text: problem }}>
            <Stack gap={8}>
              {/* The kit's field has no key of its own for Backspace: the keys of the field reach this element as they bubble. */}
              <div role="presentation" onKeyDown={onKeyDown}>
                <TextInput
                  // The first field of a dialog takes the focus when it opens, as the kit says of `autoFocus`.
                  // oxlint-disable-next-line jsx-a11y/no-autofocus -- the first field of a dialog, as said above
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
          <Field label="Environment" layout="stacked" disabledReason={reason}>
            <Select
              value={environment ?? ''}
              options={environments}
              onValueChange={(next) => {
                edited();
                setDraftEnvironment(next === '' ? undefined : next);
              }}
            />
          </Field>
          <Field label="Note" layout="stacked" aside="optional" help="Plain text. No passwords or tokens." disabledReason={reason}>
            <TextInput
              value={note}
              maxLength={IDENTITY_LIMITS.note}
              onValueChange={(text) => {
                edited();
                setDraftNote(text);
              }}
            />
          </Field>
        </Stack>
      </Sheet>
      {asking ? (
        <ConfirmDialog
          title="Discard changes"
          message=""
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
