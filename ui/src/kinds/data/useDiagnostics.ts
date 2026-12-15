import type { CodeEditorMarker } from '@omniviewdev/kit';
import { useDeferredValue, useEffect, useMemo, useState } from 'react';

import type { ContentType } from './detect';
import { serviceOf, type LanguageContext } from './languages';

// The problems the language of a key finds in its text, for the editor to draw: from the service the page has for the language (`languages.ts`), asked for the text the person has typed so far (not for each keystroke:
// the deferred text, which lags while the person types). A service that answers at once is read in the render; one that answers later (a language server) is read when it does, and an answer that comes for a text the person
// has since changed is dropped. The editor clears the markers of a text on the first edit, and these are new ones for the new text.

export function useDiagnostics(type: ContentType | undefined, text: string, context: LanguageContext): readonly CodeEditorMarker[] | undefined {
  const deferred = useDeferredValue(text);
  const service = type === undefined ? undefined : serviceOf(type);
  const diagnose = service?.diagnose;
  const { key, language, object } = context;
  const { kind, namespace, name } = object;
  const found = useMemo(() => diagnose?.(deferred, { key, language, object: { kind, namespace, name } }), [diagnose, deferred, key, language, kind, namespace, name]);
  const [late, setLate] = useState<{ readonly source: unknown; readonly markers: readonly CodeEditorMarker[] }>();
  const promised = found !== undefined && !Array.isArray(found);
  useEffect(() => {
    if (!promised) {
      return undefined;
    }

    let current = true;
    void Promise.resolve(found).then(
      (markers) => {
        if (current) {
          setLate({ source: found, markers });
        }
      },
      () => {
        if (current) {
          setLate({ source: found, markers: [] });
        }
      },
    );
    return () => {
      current = false;
    };
  }, [promised, found]);

  if (!promised) {
    return found as readonly CodeEditorMarker[] | undefined;
  }

  return late?.source === found ? late.markers : undefined;
}
