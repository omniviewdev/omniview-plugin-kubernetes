import type { CodeEditorMarker } from '@omniviewdev/kit';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ContentType } from './detect';
import { registerLanguageService, type LanguageContext } from './languages';
import { useDiagnostics } from './useDiagnostics';

// The problems a service finds in the text of a key, for the editor to draw: at once for a service that answers at once, and when it comes for one that answers later, and never for a text the person has since changed.

const context = (language: ContentType): LanguageContext => ({ language, key: 'app.conf', object: { kind: 'ConfigMap', namespace: 'shop', name: 'settings' } });
const problem = (message: string): CodeEditorMarker => ({ startLineNumber: 1, startColumn: 1, endColumn: 2, severity: 'error', message });

type Deferred = PromiseWithResolvers<readonly CodeEditorMarker[]>;
const deferred = (): Deferred => Promise.withResolvers<readonly CodeEditorMarker[]>();

const undo: Array<() => void> = [];
afterEach(() => {
  for (const release of undo.splice(0)) {
    release();
  }
});

describe('useDiagnostics', () => {
  it('has no markers for a type that has no service, and for a key whose type is not known', () => {
    expect(renderHook(() => useDiagnostics('text', 'anything', context('text'))).result.current).toBeUndefined();
    expect(renderHook(() => useDiagnostics(undefined, 'anything', context('text'))).result.current).toBeUndefined();
  });

  it('reads the markers of a service that answers at once in the render, with the local check the page has for the type', () => {
    const { result } = renderHook(() => useDiagnostics('env', 'DB_HOST=localhost\nnot a setting\n', context('env')));
    expect(result.current?.map((marker) => [marker.startLineNumber, marker.message])).toEqual([[2, 'Expected NAME=value']]);
  });

  it('draws the markers of a service that answers later when it does, and none until then', async () => {
    const answer = deferred();
    const diagnose = vi.fn(() => answer.promise);
    undo.push(registerLanguageService('xml', { diagnose }));
    const { result } = renderHook(() => useDiagnostics('xml', '<a>', context('xml')));
    expect(result.current).toBeUndefined();
    expect(diagnose).toHaveBeenCalledWith('<a>', context('xml'));
    await act(async () => { answer.resolve([problem('unclosed')]); await answer.promise; });
    expect(result.current?.map((marker) => marker.message)).toEqual(['unclosed']);
  });

  it('drops an answer that comes for a text the person has since changed, and draws the one for the text it shows', async () => {
    const answers = new Map<string, Deferred>([['<a>', deferred()], ['<a></a>', deferred()]]);
    undo.push(registerLanguageService('xml', { diagnose: (text) => answers.get(text)?.promise ?? Promise.resolve([]) }));
    let text = '<a>';
    const { result, rerender } = renderHook(() => useDiagnostics('xml', text, context('xml')));
    text = '<a></a>';
    rerender();
    await act(async () => {
      answers.get('<a>')?.resolve([problem('for the old text')]);
      await answers.get('<a>')?.promise;
    });
    expect(result.current).toBeUndefined();
    await act(async () => {
      answers.get('<a></a>')?.resolve([problem('for the new text')]);
      await answers.get('<a></a>')?.promise;
    });
    expect(result.current?.map((marker) => marker.message)).toEqual(['for the new text']);
  });

  it('draws no problem, and does not throw, when the service fails', async () => {
    const answer = deferred();
    undo.push(registerLanguageService('xml', { diagnose: () => answer.promise }));
    const { result } = renderHook(() => useDiagnostics('xml', '<a>', context('xml')));
    await act(async () => {
      answer.reject(new Error('the server is gone'));
      await answer.promise.catch(() => undefined);
    });
    expect(result.current).toEqual([]);
  });

  it('does not draw an answer that comes after the editor is gone', async () => {
    const answer = deferred();
    undo.push(registerLanguageService('xml', { diagnose: () => answer.promise }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { unmount } = renderHook(() => useDiagnostics('xml', '<a>', context('xml')));
    unmount();
    await act(async () => { answer.resolve([problem('late')]); await answer.promise; });
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
