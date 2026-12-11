import { Button, Field, FormActions, Notice, SectionCard, Stack, TextInput } from '@omniviewdev/kit';
import { useState } from 'react';

import { notInEffect, type OverrideCardProps } from '../connectionSettings';
import type { ConnectionSettingV1 } from '../contract/v1';

// Draw the plugin's declared Node shell fields. An empty override inherits; other connection settings belong to their own cards.

const TITLE = 'Node shell';
const text = (value: ConnectionSettingV1['value']) => (value === undefined ? '' : String(value));
/** The setting's label without the card's title, which says it already: `Node shell image` is `Image`. */
const labelOf = ({ label }: ConnectionSettingV1) => (label.startsWith(`${TITLE} `) ? label.charAt(TITLE.length + 1).toUpperCase() + label.slice(TITLE.length + 2) : label);

type Props = OverrideCardProps & { readonly openSettings: () => void };

export function NodeShellSettings({ accessor, connection, answer, reload, openSettings }: Props) {
  const [drafts, setDrafts] = useState<Partial<Record<string, string>>>({});
  const [refused, setRefused] = useState<Partial<Record<string, string>>>({});
  const stored = answer?.ok ? answer : undefined;
  const fields = stored?.settings.filter(({ id }) => id.startsWith('node_shell_'));
  if (answer === undefined || (!answer.ok && answer.reason === 'unsupported') || (fields?.length === 0 && stored?.withheld === 0)) {
    return null;
  }

  // What a save sends: the fields that changed, set where they hold text and cleared where they were emptied.
  const set: Record<string, string> = {};
  const clear: string[] = [];
  for (const { id, value } of fields ?? []) {
    const next = drafts[id]?.trim();
    if (next !== undefined && next !== text(value)) {
      if (next === '') {
        clear.push(id);
      } else {
        set[id] = next;
      }
    }
  }

  const dirty = clear.length > 0 || Object.keys(set).length > 0;
  const send = async (put: Record<string, string>, drop: readonly string[]) => {
    const sent = [...Object.keys(put), ...drop];
    const done = await accessor.write(connection, { set: put, clear: drop });
    if (done.ok) {
      await reload();
      setDrafts((now) => Object.fromEntries(Object.entries(now).filter(([id]) => !sent.includes(id))));
      setRefused({});
    } else {
      setRefused(done.reason === 'invalid' ? (done.fields ?? {}) : Object.fromEntries(sent.map((id) => [id, 'Not saved'])));
    }
  };

  return (
    <SectionCard title={TITLE} meta={notInEffect(answer)} actions={<Button size="compact" variant="ghost" onClick={openSettings}>All connections…</Button>} pad>
      <Stack gap={12}>
        {answer.ok || answer.reason !== 'corrupt' ? null : (
          <Notice tone="error">Saved plugin connection settings cannot be read.</Notice>
        )}
        {stored === undefined || stored.withheld === 0 ? null : (
          <Notice tone="warning">{`${String(stored.withheld)} not applied across plugin connections`}</Notice>
        )}
        {fields?.map((setting) => {
          const { id, value } = setting;
          const editable = stored?.running === true && setting.type === 'text';
          const message = refused[id];
          return (
            <Field key={id} label={labelOf(setting)} layout="row" message={message === undefined ? undefined : { kind: 'error', text: message }}>
              <Stack direction="row" gap={8} align="center">
                <TextInput mono width="wide" value={drafts[id] ?? text(value)} placeholder={text(setting.inherited)} readOnly={!editable} onValueChange={(next) => { setDrafts({ ...drafts, [id]: next }); setRefused({}); }} onCommit={() => { if (dirty) void send(set, clear); }} />
                {editable && value !== undefined ? <Button size="compact" variant="ghost" onClick={() => { void send({}, [id]); }}>Use default</Button> : null}
              </Stack>
            </Field>
          );
        })}
        {fields === undefined || fields.length === 0 ? null : <FormActions primary={{ label: 'Save', disabledReason: dirty ? undefined : 'No changes', onSelect: () => { void send(set, clear); } }} />}
      </Stack>
    </SectionCard>
  );
}
