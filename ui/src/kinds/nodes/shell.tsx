import { Chip, FormActions, KeyValue, MissingValue, Sheet, Stack, Text, type KeyValueRow } from '@omniviewdev/kit';
import { extensionRootOf } from '@omniviewdev/runtime/ui/v2';
import { useRef, useState } from 'react';

import { notInEffect, useConnectionSettings } from '../../connectionSettings';
import type { KindSessionInput, KindSessions } from '../definition';

import { nodeDetail, nodeOverview } from './detail';

type ConfirmationTarget = {
  readonly page: string;
  readonly name: string;
  readonly connection: string | undefined;
  readonly addressKey: string;
  readonly incarnation: string | undefined;
};

/** A Node shell starts a privileged Pod. Confirm that exact Node before starting the host session. */
export function useNodeShell({ name, panel, settings, route: { page, connection }, record }: KindSessionInput): KindSessions {
  'use no memo'; // The host can renew a record's witness without the record changing: read it on every render.
  const terminal = panel?.terminal;
  const witness = terminal && record ? extensionRootOf(record) : undefined;
  const os = record === undefined ? undefined : nodeDetail(record).metadata.labels['kubernetes.io/os'];
  // The page holds the dialog in a row of the Details card (`../detail/view.tsx`): a Node with none has no place to draw it, so the command is not offered.
  const placed = record !== undefined && nodeOverview(record).details.length > 0;
  const reason = terminal === undefined ? 'Not in this version' : witness === undefined ? 'Not connected' : os !== undefined && os !== 'linux' ? 'Linux nodes only' : placed ? undefined : 'No node info';
  const [asking, setAsking] = useState<ConfirmationTarget>();
  const [failed, setFailed] = useState(false);
  const changed = asking !== undefined && (asking.page !== page || asking.name !== name || asking.connection !== connection ||
    (record !== undefined && (asking.addressKey !== record.addressKey || asking.incarnation !== record.record.reference.incarnation)));
  const confirmReason = changed ? 'The Node changed. Cancel and confirm again.' : reason;
  const opener = useRef<Element | null>(null);
  const ask = () => {
    if (reason !== undefined || record === undefined) return;

    // The button that was pressed (a Mac browser does not focus it). The host's page moves the focus to its tab when the dialog goes, so the focus is given back after that.
    opener.current = ((window.event?.target ?? document.activeElement) as Element | null)?.closest('button') ?? null;
    setAsking({ page, name, connection, addressKey: record.addressKey, incarnation: record.record.reference.incarnation });
  };
  const cancel = () => {
    setAsking(undefined);
    setTimeout(() => {
      (opener.current as HTMLElement | null)?.focus();
    }, 0);
  };
  const open = () => {
    setAsking(undefined);
    // A replaced Node or retired witness must not inherit consent.
    if (asking === undefined || confirmReason !== undefined || !terminal || !record || extensionRootOf(record) !== witness) {
      return;
    }

    setFailed(false);
    void terminal.open({ record, route: { page: asking.page, params: { name: asking.name } } }).catch(() => {
      setFailed(true);
    });
  };
  return {
    commands: { secondary: [{ id: 'node-shell', label: 'Node shell', disabledReason: reason, onSelect: ask }] },
    dialog: asking === undefined ? undefined : <NodeShellConfirm node={asking.name} reason={confirmReason} settings={settings} connection={asking.connection} onOpen={open} onCancel={cancel} />,
    operation: failed ? { state: 'failed', title: 'Open shell', text: 'Could not open shell', onDismiss: () => { setFailed(false); } } : undefined,
  };
}

type ConfirmProps = {
  readonly node: string;
  readonly reason: string | undefined;
  readonly settings: KindSessionInput['settings'];
  readonly connection: string | undefined;
  readonly onOpen: () => void;
  readonly onCancel: () => void;
};

/** Effective connection settings for the privileged Pod (`pkg/plugin/exec/node_settings.go`). */
const ROWS = [['Image', 'node_shell_image'], ['Namespace', 'node_shell_namespace']] as const;

// Read these settings for each confirmation, never from an earlier launch.
function NodeShellConfirm({ node, reason, settings, connection, onOpen, onCancel }: ConfirmProps) {
  const [answer] = useConnectionSettings(settings, connection);
  const reading = settings !== undefined && connection !== undefined && answer === undefined;
  const rows = ROWS.flatMap(([label, id]): KeyValueRow[] => {
    const setting = answer?.ok ? answer.settings.find((candidate) => candidate.id === id) : undefined;
    // `wide`: the page holds this dialog in a row of its two-column Details list.
    return setting === undefined ? (reading ? [{ label, wide: true, value: <MissingValue name="Reading" /> }] : []) : [{ label, wide: true, mono: true, value: String(setting.value ?? setting.inherited) }];
  });
  const word = answer?.ok ? notInEffect(answer) : undefined;
  const actions = (
    <FormActions
      // eslint-disable-next-line jsx-a11y-x/no-autofocus -- the safe answer of a dialog takes the focus, as the kit says of `autoFocus`
      autoFocus="cancel"
      cancel={{ label: 'Cancel', onSelect: onCancel }}
      primary={{ label: 'Open shell', onSelect: onOpen, disabledReason: reason }}
    />
  );
  return (
    <Sheet size="narrow" icon="square-terminal" title={`Open a shell on ${node}?`} onClose={onCancel} footer={actions}>
      <Stack gap={12}>
        <Stack direction="row" gap={8} align="center">
          <Chip tone="warning">Privileged</Chip>
          <Text tone="muted">Host PID · Host network</Text>
        </Stack>
        {rows.length === 0 ? null : <KeyValue rows={rows} labelWidth={96} />}
        {word === undefined ? null : <Text tone="muted">{word}</Text>}
      </Stack>
    </Sheet>
  );
}
