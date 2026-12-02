import { Chip, FormActions, KeyValue, MissingValue, Sheet, Stack, Text, type KeyValueRow } from '@omniviewdev/kit';

import { notInEffect, useConnectionSettings } from '../../connectionSettings';
import type { ConnectionSettingsV1 } from '../../contract/v1';

type Props = { readonly node: string; readonly reason: string | undefined; readonly settings: ConnectionSettingsV1 | undefined; readonly connection: string | undefined; readonly onOpen: () => void; readonly onCancel: () => void };

/** What the shell runs: each row's label and the setting that holds it (`pkg/plugin/exec/node_settings.go`). */
const ROWS = [['Image', 'node_shell_image'], ['Namespace', 'node_shell_namespace']] as const;

// The confirmation before a privileged Pod runs on a Node, every time: it labels and does not explain. The Image and the Namespace are the connection's effective values, read from the host's accessor each time it opens (a dash while they are on their way); without the accessor, or when
// the read fails, there are no rows. A value that is not in effect yet says so.
export function NodeShellConfirm({ node, reason, settings, connection, onOpen, onCancel }: Props) {
  const [answer] = useConnectionSettings(settings, connection);
  const reading = settings !== undefined && connection !== undefined && answer === undefined;
  const rows = ROWS.flatMap(([label, id]): KeyValueRow[] => {
    const setting = answer?.ok ? answer.settings.find((candidate) => candidate.id === id) : undefined;
    // `wide`: the page holds this dialog in a row of its two-column Details list, and the kit's CSS gives a list nested in it those columns.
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
