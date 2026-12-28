import { useBinding, type DataState, type ResolvedResourceTarget, type SchemaAnswer, type SchemaBinding } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

type Assist =
  | { readonly kind: 'idle' | 'pending' | 'unavailable' }
  | { readonly kind: 'available'; readonly schema: Readonly<Record<string, unknown>> };

const IDLE: Assist = { kind: 'idle' };
const PENDING: Assist = { kind: 'pending' };
const UNAVAILABLE: Assist = { kind: 'unavailable' };

/**
 * What the editor takes of the host's answer to a `schema` binding. Schema assistance is optional (local YAML and identity checks still work), so only an answer that the state calls ready is a schema: an absent schema,
 * one that the host cannot read or the plugin cannot give, a denial and every other failure leave the editor without one. While the host has not told the first answer, or is telling a new delivery, the answer that the view
 * still holds is not used.
 */
function assistOf({ phase }: DataState, answer: SchemaAnswer | undefined): Assist {
  if (phase === 'idle' || phase === 'loading') return PENDING;
  const document = phase === 'ready' && answer?.status === 'available' ? answer.document?.schema : undefined;
  return document !== null && typeof document === 'object' && !Array.isArray(document)
    ? { kind: 'available', schema: document as Readonly<Record<string, unknown>> }
    : UNAVAILABLE;
}

/**
 * The schema of the editor's type, read through a `schema` binding. The target is the editor's demand: without one the binding names nothing and nothing is read. The host reads the schema once for every reader and
 * again when the plugin's catalog changes revision, so the editor asks for nothing more.
 */
function useSchemaBinding(pluginID: string, target: ResolvedResourceTarget | undefined): Assist {
  const connection = target?.target.route.connection;
  const type = target?.target.type;
  const binding = useMemo<SchemaBinding | undefined>(() => (
    connection === undefined || type === undefined ? undefined : { source: 'schema', plugin: pluginID, connection, type }
  ), [pluginID, connection, type]);
  const { data, state } = useBinding(binding);
  return binding === undefined ? IDLE : assistOf(state, data);
}

/** A host that predates `useBinding` has an entry without it: the editor has no schema assistance there, as it had none where `resolveResourceSchema` was missing. */
function useNoSchema(_pluginID: string, target: ResolvedResourceTarget | undefined): Assist {
  return target === undefined ? IDLE : UNAVAILABLE;
}

// The bundle reads the running host's entry, which does not change while the plugin runs, so which hook this is never changes either.
export const useResourceSchema = typeof useBinding === 'function' ? useSchemaBinding : useNoSchema;
