import { Button, Chip, ConfirmDialog, Field, FormActions, Notice, RovingGroup, Select, Sheet, Stack, SwatchPicker, TextInput, type SelectOption } from '@omniviewdev/kit';
import { useState, type KeyboardEvent } from 'react';

import type { ConnectionVerbResultV1 } from '../../contract/v1';
import styles from '../landing.module.css';

import { ENVIRONMENTS, isEnvironment, UNAVAILABLE } from './environments';
import { edit, IDENTITY_LIMITS, sheetTitle, SWATCHES, withTag, type Color, type Identities, type Patch } from './identities';

// The editor of what the person says of one connection, in the kit's `Sheet`: tags, a note, the color of its avatar and the environment it is. It edits a draft that starts from what is stored when it opens and writes only the fields the person changed, in ONE change (`edit`), so that
// a field they did not touch, changed in another window meanwhile, survives their save. Enter adds a tag (text left in the field at Save is added too), Backspace in the empty field takes the last out, a chip's × any. Closing asks first when a change is not saved.
// Where the host can rename the connection it also edits its name, which is the host's and no part of what is saved here: a name that was changed goes to the host's `rename` first, and to nothing else, and Save sends it alone where the tags cannot be edited (the host
// keeps no saved data, what it keeps cannot be read, or this connection's entry cannot). The host's sentence, when it refuses the name, is shown once, on the field, and said once to assistive technology (the kit's lane is not a live region), and the focus goes back to the
// field with what was typed kept. An empty name gives the original name back: the button empties the field.

/** What the environment's select offers: none, which clears it, and the closed choices. */
const ENVIRONMENT_OPTIONS: readonly SelectOption[] = [{ value: '', label: 'None' }, ...ENVIRONMENTS.map(({ id, label }) => ({ value: id, label }))];

/**
 * How the sheet renames the connection where the host can (`ConnectionsHostV1.rename`): the name the host says of it now, and the call that gives it another (an empty name gives its original back). The answer is the host's own sentence when it refuses.
 * `source` is the original name, present only while the connection is renamed (LH8), and is the field's placeholder; `sends` is whether the host gives it at all, which Reset waits for: where it does, Reset is offered only for a renamed connection.
 */
export type Renaming = { readonly was: string; readonly source?: string | undefined; readonly sends?: boolean | undefined; readonly apply: (name: string) => Promise<ConnectionVerbResultV1> };

export type IdentitySheetProps = {
  /** The connection whose details are edited: its key, the name the page called it when the editor opened, where the host can rename it, how, and, when the host's saved data had not answered by then, why its tags cannot be edited. */
  readonly target: { readonly key: string; readonly name: string; readonly rename?: Renaming | undefined; readonly unread?: string | undefined };
  /** What the host keeps of the person's tags; none where it keeps no saved data, and then only the name can be edited. */
  readonly identities: Identities | undefined;
  /** The person is done: their change is saved, or they chose to leave without it. */
  readonly onClose: () => void;
};

export function IdentitySheet({ target, identities, onClose }: IdentitySheetProps) {
  const { key, name, rename } = target;
  const [was] = useState(() => {
    const identity = identities?.entries.get(key);
    return { tags: identity?.tags ?? [], note: identity?.note ?? '', color: identity?.color, environment: identity?.environment };
  });
  const [tags, setDraftTags] = useState<readonly string[]>(was.tags);
  const [note, setDraftNote] = useState(was.note);
  const [color, setDraftColor] = useState<Color | undefined>(was.color);
  const [environment, setDraftEnvironment] = useState(was.environment);
  const [typed, setTyped] = useState('');
  // What a tag typed cannot be, and why the last save did not come to be.
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  // The name typed, which only the host's `rename` is given, and the name the host has now (what it said when the editor opened, then what the last Save sent it).
  const [named, setNamed] = useState(rename?.was ?? '');
  const [current, setCurrent] = useState(rename?.was ?? '');
  // The host's sentence while it refuses the name, and how many times it has: a new count makes a new field, which takes the focus back.
  const [refused, setRefused] = useState<string | undefined>(undefined);
  const [refusals, setRefusals] = useState(0);

  // Where the tags cannot be edited (no saved data, or it cannot be read now or for this connection) the name still can: Save sends it alone, and a draft of the tags that was kept while what is stored turned unreadable is told as not saved.
  const why = identities?.unavailable(key) ?? target.unread;
  const locked = identities === undefined || why !== undefined;
  const saves = !locked || rename !== undefined;
  const reason = locked ? 'The saved tags and notes cannot be changed.' : undefined;
  // An environment that this version does not know (a later one wrote it) is listed, unavailable, so that the select says what is stored: it stays unless the person chooses another or none.
  const known = was.environment === undefined || isEnvironment(was.environment);
  const environments = known ? ENVIRONMENT_OPTIONS : [...ENVIRONMENT_OPTIONS, { value: was.environment ?? '', label: UNAVAILABLE, disabled: true }];
  const patchOf = (draft: readonly string[]): Patch => ({
    ...(draft.length === was.tags.length && draft.every((tag, at) => tag === was.tags[at]) ? {} : { tags: draft }),
    ...(note === was.note ? {} : { note }),
    ...(color === was.color ? {} : { color: color ?? null }),
    ...(environment === was.environment ? {} : { environment: isEnvironment(environment) ? environment : null }),
  });
  const renaming = rename !== undefined && named !== current ? rename : undefined;
  const dirty = typed !== '' || renaming !== undefined || Object.keys(patchOf(tags)).length > 0;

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
    setRefused(undefined);
    // The name goes first, to the host that keeps it: one it refuses is told on its field, and nothing else is saved.
    const answer = await renaming?.apply(named);
    if (answer?.ok === false) {
      setBusy(false);
      setRefused(answer.reason);
      setRefusals((count) => count + 1);
      return;
    }

    if (renaming !== undefined) {
      setCurrent(named);
    }

    const patch = patchOf(added);
    const sentence = Object.keys(patch).length === 0 ? undefined : await identities?.change(edit(key, patch));
    setBusy(false);
    if (sentence === undefined) {
      onClose();
    } else {
      setFailure(renaming === undefined ? sentence : `The name was saved, but not the tags and note. ${sentence}`);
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
        title={sheetTitle(rename !== undefined)}
        icon="pencil"
        size="narrow"
        meta={name}
        onClose={ask}
        footer={
          <FormActions
            cancel={{ label: saves ? 'Cancel' : 'Close', onSelect: ask }}
            primary={saves ? { label: 'Save', busy, disabledReason: dirty ? undefined : 'Change a value before saving.', onSelect: () => void save() } : undefined}
          />
        }
      >
        <Stack gap={12}>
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
          {rename === undefined ? null : (
            <>
              {refused === undefined ? null : (
                <div role="alert" className={styles.said}>
                  {refused}
                </div>
              )}
              <Field label="Display name" layout="stacked" help="Shown in place of the original name. Your kubeconfig is not changed." message={refused === undefined ? undefined : { kind: 'error', text: refused }}>
                <TextInput
                  key={refusals}
                  // The first field of a dialog takes the focus when it opens, as the kit says of `autoFocus`, and takes it back each time the host refuses the name (a new key makes a new field, which takes it).
                  // eslint-disable-next-line jsx-a11y-x/no-autofocus
                  autoFocus
                  value={named}
                  placeholder={rename.source ?? 'Original name'}
                  onValueChange={(text) => {
                    setRefused(undefined);
                    edited();
                    setNamed(text);
                  }}
                  onCommit={() => void save()}
                />
              </Field>
              {named === '' || (rename.sends === true && rename.source === undefined) ? null : (
                <Stack direction="row">
                  <Button
                    size="compact"
                    variant="ghost"
                    icon="rotate-ccw"
                    onClick={() => {
                      setRefused(undefined);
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
          <Field label="Environment" layout="stacked" help={known ? 'Chosen by you, never read from the kubeconfig. Folder rules and search (env:) use it.' : 'A newer version of this plugin saved an environment this version does not know. It stays until you choose another.'} disabledReason={reason}>
            <Select
              value={environment ?? ''}
              options={environments}
              onValueChange={(next) => {
                edited();
                setDraftEnvironment(next === '' ? undefined : next);
              }}
            />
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
