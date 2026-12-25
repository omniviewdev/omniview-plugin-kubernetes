import { Chip, FormActions, KeyValue, MissingValue, Sheet, Stack, Text, type KeyValueRow } from '@omniviewdev/kit';
import { extensionRootOf, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useRef, useState } from 'react';

import { notInEffect, useConnectionSettings } from '../../connectionSettings';
import { focusPressed } from '../../focusPressed';
import type { KindSessionInput, KindSessions } from '../definition';

import { nodeDetail, nodeOverview } from './detail';

type ConfirmationTarget = {
  readonly page: string;
  readonly name: string;
  readonly connection: string | undefined;
  readonly addressKey: string;
  readonly incarnation: string | undefined;
};

/** Why no shell opens on the Node the record holds, or nothing when one can. */
export function nodeShellReason(terminal: unknown, record: HostRecord | undefined): string | undefined {
  if (terminal === undefined) {
    return 'Not in this version';
  }

  if (record === undefined || extensionRootOf(record) === undefined) {
    return 'Not connected';
  }

  const os = nodeDetail(record).metadata.labels['kubernetes.io/os'];
  if (os !== undefined && os !== 'linux') {
    return 'Linux nodes only';
  }

  // A Node with no Details rows says too little to be asked about: the command is not offered.
  return nodeOverview(record).details.length > 0 ? undefined : 'No node info';
}

const targetOf = (page: string, name: string, connection: string | undefined, record: HostRecord): ConfirmationTarget =>
  ({ page, name, connection, addressKey: record.addressKey, incarnation: record.record.reference.incarnation });

/** A Node shell starts a privileged Pod. Confirm that exact Node before starting the host session. `asked` is the Node a row of the list was chosen for: the confirmation is then up from the first render. */
export function useNodeShell({ name, panel, settings, route: { page, connection }, record }: KindSessionInput, asked?: HostRecord): KindSessions {
  'use no memo'; // The host can renew a record's witness without the record changing: read it on every render.
  const terminal = panel?.terminal;
  const witness = terminal && record ? extensionRootOf(record) : undefined;
  const reason = nodeShellReason(terminal, record);
  const [asking, setAsking] = useState<ConfirmationTarget | undefined>(() => (asked === undefined ? undefined : targetOf(page, name, connection, asked)));
  const [failed, setFailed] = useState(false);
  // What "Open shell" runs once the dialog is gone. The dialog gives the focus back in a microtask of its closing, and the shell is asked for after that: the host drops the keyboard it holds for a new terminal when the
  // focus moves. It is taken out before it runs: the effects of a page run again when the page is shown again, and one press opens one shell.
  const pressed = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    const run = pressed.current;
    if (asking === undefined && run !== undefined) {
      pressed.current = undefined;
      queueMicrotask(run);
    }
  }, [asking]);
  const changed = asking !== undefined && (asking.page !== page || asking.name !== name || asking.connection !== connection ||
    (record !== undefined && (asking.addressKey !== record.addressKey || asking.incarnation !== record.record.reference.incarnation)));
  const confirmReason = changed ? 'The Node changed. Cancel and confirm again.' : reason;
  const ask = () => {
    if (reason !== undefined || record === undefined) return;

    focusPressed();
    setAsking(targetOf(page, name, connection, record));
  };
  const cancel = () => { setAsking(undefined); };
  const open = () => {
    setAsking(undefined);
    // A replaced Node or retired witness must not inherit consent.
    if (asking === undefined || confirmReason !== undefined || !terminal || !record || extensionRootOf(record) !== witness) {
      return;
    }

    setFailed(false);
    pressed.current = () => {
      void terminal.open({ record, route: { page: asking.page, params: { name: asking.name } } }).catch(() => {
        setFailed(true);
      });
    };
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
