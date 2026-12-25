import { terminalActions } from '@omniviewdev/kubernetes-extension-points';
import { menuOutlet } from '@omniviewdev/runtime/ui/extensions/v2';
import type { TerminalMenuOriginV1, TerminalMenuOutletV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { extensionRootOf } from '@omniviewdev/runtime/ui/v2';

import { useCapabilities } from '../../extensions/capabilities';
import { managerOf } from '../../extensions/facts';
import { locateObject, ownLabels } from '../../extensions/object';
import { podMenu } from '../../extensions/pod';
import { useKindObject } from '../../kinds/detail/useKindObject';
import { podDefinition } from '../../kinds/pods/definition';
import { PLUGIN_ID } from '../../kinds/useKindRows';
import { podDetail } from '../data/object';

import { runningContainers } from './containers';

const terminalFields = [
  'namespace',
  'name',
  'container',
  'containerID',
  'containerRestart',
] as const;

/**
 * Called by the host for the hit terminal, not the active document. Invalid origins initiate no Pod read. The same verification serves both surfaces of a verified Pod shell, and each surface has its own point: the screen
 * (`terminal-body`) the terminal's own menu, `terminal-actions` with the session's `kind` and `managedBy`, and the session's tab (`session-tab`) the menu of the Pod, `pod-actions`, with the facts of the Pod the session is in.
 */
export function usePodTerminalMenu(origin: TerminalMenuOriginV1): TerminalMenuOutletV1 | undefined {
  'use no memo'; // A reset can retire provenance before a new record arrives. Never reuse the last eligibility answer.
  const { surface, route, connection, extensionScopeKey } = origin;
  const { namespace, name, container, containerID, containerRestart } = route.params;
  const supported =
    (surface === 'terminal-body' || surface === 'session-tab') &&
    route.page === podDefinition.detail.page &&
    connection &&
    extensionScopeKey &&
    extensionScopeKey.length <= 256 &&
    namespace &&
    name &&
    container &&
    containerID &&
    containerID.length <= 256 &&
    /^(?:0|[1-9]\d{0,9})$/.test(containerRestart ?? '') &&
    Object.keys(route.params).length === terminalFields.length &&
    terminalFields.every((key) => Object.hasOwn(route.params, key));
  const { currentRecord } = useKindObject(podDefinition, {
    connectionID: supported ? connection : undefined,
    namespace,
    name: name ?? '',
  });
  // What the connection serves is a fact of the session's TAB (`pod-actions`) and of no other surface: the screen's own point has `kind` and `managedBy` and nothing of the connection, so the screen reads none of its facts. Read once the
  // session's Pod is current, as the Pod page does; not known is no fact. Hooks run before any return.
  const forTab = !!supported && surface === 'session-tab';
  const capabilities = useCapabilities(PLUGIN_ID, forTab ? connection : undefined, forTab && !!currentRecord);
  if (!supported || !currentRecord) return;
  const extensionRoot = extensionRootOf?.(currentRecord);
  if (!extensionRoot) return;
  const object = locateObject(
    currentRecord,
    connection,
    namespace,
    name,
    podDefinition.type,
    podDefinition.kind,
  );
  if (!object || object.uid !== extensionScopeKey) return;
  const pod = podDetail(currentRecord);
  const debugging = runningContainers(pod, 'ephemeral');
  // A debug session opened before its container ran names no instance (`pod/debug`): the running debug container of its name is the one it is in, which never restarts.
  const known = containerID === 'pending'
    ? debugging.some((target) => target.container === container)
    : [...runningContainers(pod), ...debugging].some(
      (target) =>
        target.container === container &&
        target.containerID === containerID &&
        target.containerRestart === containerRestart,
    );
  if (!known) return;
  if (surface === 'session-tab') {
    const outlet = podMenu(object, capabilities);
    return outlet === undefined ? undefined : { extensionScopeKey: object.uid, extensionRoot, outlet };
  }
  const manager = managerOf(ownLabels(object.metadata));
  return {
    extensionScopeKey: object.uid,
    extensionRoot,
    outlet: menuOutlet(terminalActions, {
      kind: object.kind,
      ...(manager === undefined ? {} : { managedBy: manager }),
    }),
  };
}
