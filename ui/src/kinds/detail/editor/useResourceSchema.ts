import { resolveResourceSchema, type Representation, type ResolvedResourceTarget } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useMemo, useState } from 'react';

const MAX_SCHEMA_AGE_MS = 30_000;

type Assist =
  | { readonly kind: 'idle' | 'pending' | 'unavailable' }
  | { readonly kind: 'available'; readonly schema: Readonly<Record<string, unknown>> };

type Request = { readonly pluginID: string; readonly target: ResolvedResourceTarget; readonly representation: Representation };

const IDLE: Assist = { kind: 'idle' };
const PENDING: Assist = { kind: 'pending' };
const UNAVAILABLE: Assist = { kind: 'unavailable' };

/** Retire enrichment with its demand, not the resource's content revision. */
export function useResourceSchema(pluginID: string, target: ResolvedResourceTarget | undefined, representation: Representation | undefined): Assist {
  const id = representation?.id;
  const revision = representation?.revision;
  const request = useMemo<Request | undefined>(() => (
    target === undefined || id === undefined || revision === undefined ? undefined : { pluginID, target, representation: { id, revision } }
  ), [pluginID, target, id, revision]);
  const [result, setResult] = useState<{ readonly request: Request; readonly assist: Assist }>();
  useEffect(() => {
    if (request === undefined || typeof resolveResourceSchema !== 'function') return;
    let active: AbortController | undefined;
    let settledAt = 0;
    let waiting = false;

    const fetchSchema = async (signal: AbortSignal) => {
      if (signal.aborted) return;
      setResult({ request, assist: PENDING });
      let assist: Assist = UNAVAILABLE;
      try {
        const outcome = await resolveResourceSchema({ ...request, signal });
        const document = outcome.status === 'available' ? outcome.document?.schema : undefined;
        if (document !== null && typeof document === 'object' && !Array.isArray(document)) {
          assist = { kind: 'available', schema: document as Readonly<Record<string, unknown>> };
        }
      } catch {
        // Schema assistance is optional; local YAML and identity checks still work.
      }
      if (!signal.aborted) {
        waiting = false;
        settledAt = Date.now();
        setResult({ request, assist });
      }
    };
    const start = () => {
      active?.abort();
      active = new AbortController();
      waiting = true;
      const { signal } = active;
      // Strict Mode's retired setup never issues the request.
      queueMicrotask(() => void fetchSchema(signal));
    };
    const focus = () => { if (!waiting && Date.now() - settledAt >= MAX_SCHEMA_AGE_MS) start(); };
    start();
    window.addEventListener('focus', focus);
    window.addEventListener('online', start);
    return () => {
      active?.abort();
      window.removeEventListener('focus', focus);
      window.removeEventListener('online', start);
    };
  }, [request]);

  if (request === undefined) return IDLE;
  if (typeof resolveResourceSchema !== 'function') return UNAVAILABLE;
  return result?.request === request ? result.assist : PENDING;
}
