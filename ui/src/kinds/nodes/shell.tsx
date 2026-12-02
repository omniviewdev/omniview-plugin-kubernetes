import { extensionRootOf } from '@omniviewdev/runtime/ui/v1';
import { useRef, useState } from 'react';

import type { KindActionsInput, KindPageActions } from '../definition';

import { NodeShellConfirm } from './confirm';
import { nodeDetail, nodeOverview } from './detail';

// The Node's "Node shell": the host's resource shell for the Node, which the backend answers with a privileged Pod on it (`pkg/plugin/exec/node_handler.go`). It is the Pod shell's way, with the route and no parameters,
// and a confirmation comes first, every time.

/** The `node-shell` command of the header: unavailable with its reason, else a confirmation, and on Open the host's shell for this Node, from the verified, current record only. A host's refusal is said in the header. */
export function useNodeShell({ page, name, panel, settings, connection, record }: KindActionsInput): KindPageActions {
  'use no memo'; // The host can renew a record's witness without the record changing: read it on every render.
  const terminal = panel?.terminal;
  const witness = terminal && record ? extensionRootOf(record) : undefined;
  const os = record === undefined ? undefined : nodeDetail(record).metadata.labels['kubernetes.io/os'];
  // The page holds the dialog in a row of the Details card (`../detail/view.tsx`): a Node with none has no place to draw it, so the command is not offered.
  const placed = record !== undefined && nodeOverview(record).details.length > 0;
  const reason = terminal === undefined ? 'Not in this version' : witness === undefined ? 'Not connected' : os !== undefined && os !== 'linux' ? 'Linux nodes only' : placed ? undefined : 'No node info';
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState(false);
  const opener = useRef<Element | null>(null);
  const ask = () => {
    // The button that was pressed (a Mac browser does not focus it). The host's page moves the focus to its tab when the dialog goes, so the focus is given back after that.
    opener.current = ((window.event?.target ?? document.activeElement) as Element | null)?.closest('button') ?? null;
    setAsking(true);
  };
  const cancel = () => {
    setAsking(false);
    setTimeout(() => {
      (opener.current as HTMLElement | null)?.focus();
    }, 0);
  };
  const open = () => {
    setAsking(false);
    // A witness the host retired since the confirmation was drawn opens nothing.
    if (!terminal || !record || extensionRootOf(record) !== witness) {
      return;
    }

    setFailed(false);
    void terminal.open({ record, route: { page, params: { name } } }).catch(() => {
      setFailed(true);
    });
  };
  return {
    actions: { 'node-shell': { disabledReason: reason, onSelect: ask } },
    dialog: asking ? <NodeShellConfirm node={name} reason={reason} settings={settings} connection={connection} onOpen={open} onCancel={cancel} /> : undefined,
    operation: failed ? { state: 'failed', title: 'Open shell', text: 'Could not open shell', onDismiss: () => { setFailed(false); } } : undefined,
  };
}
