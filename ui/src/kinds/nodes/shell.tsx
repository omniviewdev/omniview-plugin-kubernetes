import { extensionRootOf } from '@omniviewdev/runtime/ui/v1';
import { useState } from 'react';

import type { KindActionsInput, KindPageActions } from '../definition';

import { NodeShellConfirm } from './confirm';
import { nodeDetail } from './detail';

// The Node's "Node shell": the host's resource shell for the Node, which the backend answers with a privileged Pod on it (`pkg/plugin/exec/node_handler.go`). It is the Pod shell's way, with the route and no parameters,
// and a confirmation comes first, every time.

/** The `node-shell` command of the header: unavailable with its reason, else a confirmation, and on Open the host's shell for this Node, from the verified, current record only. A host's refusal is said in the header. */
export function useNodeShell({ page, name, panel, record }: KindActionsInput): KindPageActions {
  'use no memo'; // The host can renew a record's witness without the record changing: read it on every render.
  const terminal = panel?.terminal;
  const witness = terminal && record ? extensionRootOf(record) : undefined;
  const os = record === undefined ? undefined : nodeDetail(record).metadata.labels['kubernetes.io/os'];
  const reason = terminal === undefined ? 'Not in this version' : witness === undefined ? 'Not connected' : os !== undefined && os !== 'linux' ? 'Linux nodes only' : undefined;
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState(false);
  const cancel = () => {
    setAsking(false);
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
    actions: { 'node-shell': { disabledReason: reason, onSelect: () => { setAsking(true); } } },
    dialog: asking ? <NodeShellConfirm node={name} reason={reason} onOpen={open} onCancel={cancel} /> : undefined,
    operation: failed ? { state: 'failed', title: 'Open shell', text: 'Could not open shell', onDismiss: () => { setFailed(false); } } : undefined,
  };
}
