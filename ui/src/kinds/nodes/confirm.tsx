import { Chip, FormActions, Sheet, Stack, Text } from '@omniviewdev/kit';

type Props = { readonly node: string; readonly reason: string | undefined; readonly onOpen: () => void; readonly onCancel: () => void };

// The confirmation before a privileged Pod runs on a Node, every time: it labels and does not explain. K5 adds the Image and Namespace rows, read as the backend will use them (the H5 reader).
export function NodeShellConfirm({ node, reason, onOpen, onCancel }: Props) {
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
      <Stack direction="row" gap={8} align="center">
        <Chip tone="warning">Privileged</Chip>
        <Text tone="muted">Host PID · Host network</Text>
      </Stack>
    </Sheet>
  );
}
