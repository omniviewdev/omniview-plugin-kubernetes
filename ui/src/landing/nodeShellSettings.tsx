import { Button, ConfirmDialog, Field, FormActions, Notice, SectionCard, Stack, TextInput, type IdentityRef } from '@omniviewdev/kit';
import type { ConnectionSettingsV1, ConnectionSettingV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useState } from 'react';

import { notInEffect, useConnectionSettings } from '../connectionSettings';

// The Node shell card of a connection's settings (LH5): one field for each setting the plugin lets a connection hold its own value of, drawn from what the host answers, so a setting added later appears with no code here. A field holds the connection's own value; empty, the
// connection uses the inherited one, which is the placeholder. A type other than text is drawn read-only. What a person types goes to the host's accessor and nowhere else.

const TITLE = 'Node shell';
const text = (value: ConnectionSettingV1['value']) => (value === undefined ? '' : String(value));
/** The setting's label without the card's title, which says it already: `Node shell image` is `Image`. */
const labelOf = ({ label }: ConnectionSettingV1) => (label.startsWith(`${TITLE} `) ? label.charAt(TITLE.length + 1).toUpperCase() + label.slice(TITLE.length + 2) : label);

type Props = { readonly accessor: ConnectionSettingsV1; readonly connection: string; readonly identity: IdentityRef | undefined; readonly name: string; readonly openSettings: () => void };

export function NodeShellSettings({ accessor, connection, identity, name, openSettings }: Props) {
  const [answer, reload] = useConnectionSettings(accessor, connection);
  const [drafts, setDrafts] = useState<Partial<Record<string, string>>>({});
  const [refused, setRefused] = useState<Partial<Record<string, string>>>({});
  const [asking, setAsking] = useState<'clear' | 'reset'>();
  const [failed, setFailed] = useState(false);
  const stored = answer?.ok ? answer : undefined;
  // Nothing to draw: the answer is not there yet, the plugin holds nothing a connection may override (the accessor says unsupported, or answers no setting and no value kept), as with a plugin built before it.
  if (answer === undefined || (!answer.ok && answer.reason === 'unsupported') || (stored?.settings.length === 0 && stored.withheld === 0)) {
    return null;
  }

  // What a save sends: the fields that changed, set where they hold text and cleared where they were emptied.
  const set: Record<string, string> = {};
  const clear: string[] = [];
  for (const { id, value } of stored?.settings ?? []) {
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
  const confirm = async () => {
    const done = await (asking === 'reset' ? accessor.resetAll() : accessor.write(connection, { clearAll: true }));
    setFailed(!done.ok);
    if (done.ok) {
      await reload();
      setAsking(undefined);
    }
  };

  return (
    <SectionCard title={TITLE} meta={notInEffect(answer)} actions={<Button size="compact" variant="ghost" onClick={openSettings}>All connections…</Button>} pad>
      <Stack gap={12}>
        {answer.ok || answer.reason !== 'corrupt' ? null : (
          <Notice tone="error" actions={<Button size="compact" onClick={() => { setAsking('reset'); }}>Reset…</Button>}>Saved Node shell settings cannot be read. Reset to continue.</Notice>
        )}
        {stored === undefined || stored.withheld === 0 ? null : (
          <Notice tone="warning" actions={<Button size="compact" onClick={() => { setAsking('clear'); }}>Clear</Button>}>{`${String(stored.withheld)} not applied`}</Notice>
        )}
        {stored?.settings.map((setting) => {
          const { id, value } = setting;
          const editable = stored.running && setting.type === 'text';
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
        {stored === undefined ? null : <FormActions primary={{ label: 'Save', disabledReason: dirty ? undefined : 'No changes', onSelect: () => { void send(set, clear); } }} />}
      </Stack>
      {asking === undefined ? null : (
        <ConfirmDialog
          title={asking === 'clear' ? 'Clear Node shell settings' : 'Reset Node shell settings for all connections?'}
          subject={asking === 'clear' ? { name, identity } : undefined}
          message=""
          confirmLabel={asking === 'clear' ? 'Clear' : 'Reset'}
          tone="danger"
          error={failed ? `Could not ${asking}` : undefined}
          onConfirm={() => { void confirm(); }}
          onCancel={() => { setAsking(undefined); setFailed(false); }}
        />
      )}
    </SectionCard>
  );
}
