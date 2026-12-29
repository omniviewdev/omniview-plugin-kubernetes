import { useUnsaved } from '@omniviewdev/runtime/ui/v2';
import { Button, ConfirmDialog, Disclosure, Field, FormActions, IconButton, ListRows, Notice, SegmentedControl, Select, Sheet, Stack, SwatchPicker, Text, TextInput, ValuePicker, type IdentityRef, type SegmentedOption, type SelectOption, type ValuePickerOption } from '@omniviewdev/kit';
import { useState } from 'react';

import { isObject } from '../../kinds/object';
import type { ConnectionRow } from '../model';

import { editFolder, FOLDER_LIMITS, ICONS, REFUSED, type Folder, type Folders, type Icon, type Patch } from './folders';
import { cleaned, SWATCHES } from './identities';
import { evaluate, factsOf, FIELDS, isField, keyOf, OPS, ruleOf, type RuleField } from './rules';

// The editor of one folder, in the kit's `Sheet`: its name, color and icon, which connections are in it by hand, and the rules that add more, with a preview of who is in. It edits a draft and saves ONE change (`editFolder`) of only what the person changed, the members and the rules as the ones put in and the ones taken out, so that a field
// they did not touch, or a member another window changed meanwhile, survives their save. A member that is none of the connections listed now is shown apart as unavailable, each with its own remove: the one place such a key is pruned.

const LABELS: Readonly<Record<Icon, string>> = { folder: 'Folder', boxes: 'Resources', server: 'Server', 'flask-conical': 'Lab', shield: 'Shield', globe: 'Globe', wrench: 'Tools', archive: 'Archive' };
const ICON_OPTIONS: ReadonlyArray<SegmentedOption<Icon>> = ICONS.map((icon) => ({ value: icon, icon, tip: LABELS[icon] }));
const FIELD_OPTIONS: readonly SelectOption[] = Object.entries(FIELDS).map(([value, { label }]) => ({ value, label }));
const opOptions = (field: RuleField): readonly SelectOption[] => FIELDS[field].ops.map((op) => ({ value: op, label: OPS[op].label }));
/** How many connections a list of the preview draws: the mock's preview covers its first 256. */
const SHOWN = 256;
/** Why a locked sheet cannot be changed: the sentence of the store is in the notice at the top, once. */
const LOCKED = 'Cannot be changed';

type Listed = { readonly id: string; readonly title: string; readonly identity: IdentityRef | undefined; readonly meta?: string };

/** A group of the preview: its name with the count of everything in it, and the first of its rows. */
function Group({ title, label, rows }: { readonly title: string; readonly label: string; readonly rows: readonly Listed[] }) {
  return (
    <Disclosure title={title} count={rows.length} level={4} defaultOpen>
      <Stack gap={8}>
        <ListRows label={label} rows={rows.slice(0, SHOWN)} />
        {rows.length > SHOWN ? <Text as="p" tone="muted">{`+${String(rows.length - SHOWN)}`}</Text> : null}
      </Stack>
    </Disclosure>
  );
}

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
  const [rules, setRules] = useState<readonly unknown[]>(folder.rules ?? []);
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const listed = new Set(rows.map((row) => row.key));
  const gone = [...members].filter((key) => !listed.has(key));
  const added = [...members].filter((key) => !folder.members.has(key));
  const removed = [...folder.members].filter((key) => !members.has(key));
  const stored = new Set((folder.rules ?? []).map(keyOf));
  const drafted = new Set(rules.map(keyOf));
  const ruled = { add: rules.filter((item) => !stored.has(keyOf(item))), remove: (folder.rules ?? []).filter((item) => !drafted.has(keyOf(item))) };
  // Who is in the folder as the draft says: by hand, by the rules, or both. A connection the rules say nothing of (a fact they read is not known, or a rule is unavailable) and that nothing else puts in is apart, as not known: one that is in by hand is listed once, with those that are in.
  const items = folder.rules === undefined ? undefined : rules;
  const seen = rows.map((row) => ({ row, by: members.has(row.key), rule: evaluate(factsOf(row), items) }));
  const matching = seen.filter(({ by, rule }) => by || rule === true);
  const unknown = seen.filter(({ by, rule }) => !by && rule === undefined);
  const patch: Patch = {
    ...(name === folder.name ? {} : { name }),
    ...(color === folder.color ? {} : { color: color ?? null }),
    ...(icon === folder.icon ? {} : { icon: icon ?? null }),
    ...(added.length === 0 ? {} : { add: added }),
    ...(removed.length === 0 ? {} : { remove: removed }),
    ...(ruled.add.length + ruled.remove.length === 0 ? {} : { rules: ruled }),
  };
  const dirty = Object.keys(patch).length > 0;
  useUnsaved('Edit folder', dirty && !busy);
  // Where what is stored turned unreadable while the sheet is open the draft stays, and nothing can be changed or saved.
  const reason = folders.sentence === undefined ? undefined : LOCKED;
  const blocked = reason ?? (cleaned(name) === '' ? 'Enter a name.' : rules.some((item) => ruleOf(item, true)?.value === '') ? 'Give every rule a value.' : dirty ? undefined : 'No changes');
  const options = rows.map((row): ValuePickerOption => ({ value: row.key, label: row.name, description: row.description, identity: row.identity }));
  const edit = (next: readonly unknown[]): void => { setFailure(undefined); setRules(next); };
  const change = (at: number, next: Readonly<Record<string, string>>): void => { edit(rules.map((item, other) => (other === at && isObject(item) ? { ...item, ...next } : item))); };
  // The values a rule can be given: the closed ones of its fact, or the ones the connections state now; and the one it has already, so that it can always be seen.
  const choices = (field: RuleField, value: string): readonly SelectOption[] => {
    const known = FIELDS[field].values ?? [...new Set(rows.flatMap((row) => factsOf(row)[field] ?? []))].sort((a, b) => a.localeCompare(b));
    return (value === '' || known.includes(value) ? known : [value, ...known]).map((text) => ({ value: text, label: text }));
  };
  const first = (field: RuleField): string => choices(field, '')[0]?.value ?? '';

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
              // oxlint-disable-next-line jsx-a11y/no-autofocus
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
            <Disclosure title="Unavailable connections" count={gone.length} defaultOpen>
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
          <Disclosure title="Automatic rules" count={rules.length} defaultOpen>
            <Stack gap={8}>
              {folder.rules === undefined ? <Notice tone="warning">{REFUSED.locked}</Notice> : null}
              {rules.map((item, at) => {
                const rule = ruleOf(item, true);
                const label = `Rule ${String(at + 1)}`;
                return (
                  // oxlint-disable-next-line react/no-array-index-key -- a rule has no id and its row keeps no state of its own: its place is its key
                  <Stack key={at} direction="row" gap={8} align="center">
                    {rule === undefined ? (
                      <Text tone="muted">Unavailable</Text>
                    ) : (
                      <>
                        <Select label={`${label} field`} width="fill" value={rule.field} options={FIELD_OPTIONS} disabledReason={reason} onValueChange={(field) => { if (isField(field)) { change(at, { field, op: 'equals', value: first(field) }); } }} />
                        <Select label={`${label} operator`} width="fill" value={rule.op} options={opOptions(rule.field)} disabledReason={reason} onValueChange={(op) => { change(at, { op }); }} />
                        {rule.op === 'equals' || rule.op === 'not-equals' ? (
                          <Select label={`${label} value`} width="fill" placeholder="Choose a value" value={rule.value} options={choices(rule.field, rule.value)} disabledReason={reason} onValueChange={(value) => { change(at, { value }); }} />
                        ) : (
                          <TextInput label={`${label} value`} width="normal" maxLength={FOLDER_LIMITS.value} value={rule.value} disabledReason={reason} onValueChange={(value) => { change(at, { value }); }} />
                        )}
                      </>
                    )}
                    <IconButton icon="close" size="row" label={`Remove rule ${String(at + 1)}`} disabledReason={reason} onClick={() => { edit(rules.filter((_, other) => other !== at)); }} />
                  </Stack>
                );
              })}
              <Stack direction="row"><Button size="compact" variant="ghost" icon="plus" disabledReason={reason ?? (folder.rules === undefined ? LOCKED : rules.length >= FOLDER_LIMITS.rules ? `Use at most ${String(FOLDER_LIMITS.rules)} rules.` : undefined)} onClick={() => { edit([...rules, { field: 'platform', op: 'equals', value: first('platform') }]); }}>Add rule</Button></Stack>
            </Stack>
          </Disclosure>
          <Disclosure title="Matching preview" defaultOpen>
            <Stack gap={8}>
              {matching.length === 0 && unknown.length === 0 ? <Text tone="muted">No matches</Text> : null}
              {matching.length === 0 ? null : <Group title="Matches" label="Matching connections" rows={matching.map(({ row, by, rule }) => ({ id: row.key, title: row.name, identity: row.identity, meta: by ? (rule === true ? 'Manual + automatic' : 'Manual') : 'Automatic' }))} />}
              {unknown.length === 0 ? null : <Group title="Not known" label="Connections not known" rows={unknown.map(({ row }) => ({ id: row.key, title: row.name, identity: row.identity }))} />}
            </Stack>
          </Disclosure>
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
      {asking ? <ConfirmDialog title="Discard changes" message="" confirmLabel="Discard" tone="danger" onConfirm={onClose} onCancel={() => { setAsking(false); }} /> : null}
    </>
  );
}
