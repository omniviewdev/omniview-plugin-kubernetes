import type { Cell, LinkTarget } from '@omniviewdev/kit';
import type { DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import { useBinding, type DataState, type GraphAnswers, type HostRecord, type PluginGraphBinding } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { useFreshAnswer, useSnapshotRefresh } from '../../graphRefresh';
import { followedOf } from '../../history/recording';
import { useRecording, type Recording } from '../../history/useRecording';
import { OWNS } from '../../related/usedBy';
import { PROVIDER, type KindSections, type KindSectionsInput, type Resolve } from '../definition';
import { refCell } from '../display';
import { member, text } from '../object';

import { issuerOf } from './certificate';

// What a Certificate is issued into, by whom, and the CertificateRequests it made. The requests are read from the host's history of the connection (the `owns` relationship of the
// request's owner reference): the plugin lists nothing for them. A read that cannot say which there are says that, and never that there are none.

const REQUEST_TYPE = 'k8s:cert-manager.io/certificaterequests';
/** The kinds of issuer whose type is known from the reference: cert-manager's own. Another group's issuer is named and not linked. */
const ISSUERS: Readonly<Record<string, string>> = { Issuer: 'k8s:cert-manager.io/issuers', ClusterIssuer: 'k8s:cert-manager.io/clusterissuers' };
const MAX_NODES = 250;
const collator = new Intl.Collator('en', { numeric: true });

type Neighbourhood = GraphAnswers['neighbourhood'];

/** The requests of an answer, the latest first. */
function requestsOf(answer: Neighbourhood): readonly string[] {
  return answer.nodes
    .filter((node) => node.depth === 1 && node.stub === undefined && node.resource.reference.address.type === REQUEST_TYPE)
    .map((node) => node.resource.reference.address.id)
    .sort((a, b) => collator.compare(b, a));
}

const said = (words: string): Cell => ({ kind: 'text', text: words });

/** What the row of the requests says. */
function requestsCell(recording: Recording | undefined, followed: boolean, answer: Neighbourhood | undefined, state: DataState, namespace: string, resolve: Resolve | undefined): Cell {
  if (recording === undefined) return said('Not known');
  if (recording.kind !== 'ready') return said(recording.kind === 'reading' ? 'Reading…' : 'Not read');
  if (!followed) return said('Not known');
  if (state.phase === 'denied') return said('Not permitted');
  if (answer === undefined) return said(state.phase === 'idle' || state.phase === 'loading' ? 'Reading…' : 'Not read');
  const names = requestsOf(answer);
  if (names.length === 0) {
    return said(state.coverage === 'complete' && !answer.coverage.partial && !answer.truncation.truncated ? 'None' : 'Not known');
  }

  return {
    kind: 'tags',
    items: names.map((name) => {
      const to = resolve?.({ kind: 'CertificateRequest', name, namespace });
      return to === undefined ? { text: name } : { text: name, to };
    }),
  };
}

/** The host's page of the issuer, in the certificate's own connection. */
function issuerCell(pluginID: string, shown: HostRecord, namespace: string): Cell {
  const issuer = issuerOf(member(shown.record.body, 'spec'));
  if (issuer === undefined) {
    return { kind: 'none', reason: 'The Certificate names no issuer.' };
  }

  const { kind, name, group } = issuer;
  const type = group === 'cert-manager.io' ? ISSUERS[kind] : undefined;
  const words = `${kind} ${name}`;
  if (type === undefined) {
    return said(words);
  }

  const to: LinkTarget = {
    resource: {
      plugin: pluginID,
      connection: shown.route.connection,
      reference: { address: { provider: PROVIDER, type, scope: kind === 'ClusterIssuer' ? [] : [{ dimension: 'namespace', value: namespace }], id: name } },
    },
  };
  return { kind: 'ref', text: words, to };
}

/** The card on a Certificate's page. Its three rows stand from the start, so that nothing moves when the requests are read. */
export function useCertificateIssuance({ graph, pluginID, shown, resolve, onRefresh }: KindSectionsInput): KindSections {
  const recording = useRecording(graph);
  const followed = recording.kind === 'ready' && followedOf(recording.info, REQUEST_TYPE) !== undefined;
  const route = shown?.route;
  const reference = shown?.record.reference;
  const binding = useMemo<Extract<PluginGraphBinding, { readonly read: 'neighbourhood' }> | undefined>(
    () => (route === undefined || reference === undefined || !followed
      ? undefined
      : { source: 'graph', read: 'neighbourhood', request: { target: { pluginID, route, reference }, up: 0, down: 1, relationships: [OWNS], maxNodes: MAX_NODES } }),
    [pluginID, route, reference, followed],
  );
  const { data, state: bound, generation, refresh } = useBinding(binding);
  useSnapshotRefresh({ refresh, revision: shown?.record.sourceRevision, onRefresh, answer: data });
  const { answer, state } = useFreshAnswer(JSON.stringify([reference?.address, reference?.incarnation]), data, bound, generation);
  if (shown === undefined) {
    return { sections: [] };
  }

  const namespace = shown.record.reference.address.scope.find((entry) => entry.dimension === 'namespace')?.value ?? '';
  const secret = text(member(member(shown.record.body, 'spec'), 'secretName'));
  const section: DetailSection = {
    id: 'issuance',
    kind: 'kv',
    title: 'Issuance',
    priority: 10,
    rows: [
      { id: 'secret', label: 'Secret', cell: refCell(secret === undefined ? undefined : { kind: 'Secret', name: secret, namespace }, secret, 'The Certificate names no Secret.', resolve), wide: true },
      { id: 'issuer', label: 'Issuer', cell: issuerCell(pluginID, shown, namespace), wide: true },
      { id: 'requests', label: 'Requests', cell: requestsCell(graph === undefined ? undefined : recording, followed, answer, state, namespace, resolve), wide: true },
    ],
  };
  return { sections: [section] };
}
