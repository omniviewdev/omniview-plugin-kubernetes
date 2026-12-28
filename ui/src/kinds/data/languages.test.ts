import { afterEach, describe, expect, it } from 'vitest';

import { CONTENT_TYPES } from './detect';
import { languageOf, registerLanguageService, serviceOf, type LanguageContext } from './languages';

const CONTEXT: LanguageContext = { language: 'env', key: 'k', object: { kind: 'ConfigMap', namespace: 'shop', name: 'app' } };

describe('the language of a key', () => {
  it('is the editor\'s own for yaml and json, a definition for every type that has a tokenizer, and plain text for the rest', () => {
    expect(languageOf('yaml')).toEqual({ id: 'yaml', label: 'YAML', editor: 'yaml' });
    expect(languageOf('json').editor).toBe('json');
    for (const type of ['toml', 'ini', 'env', 'properties', 'pem', 'shell', 'xml'] as const) {
      const { editor } = languageOf(type);
      expect(typeof editor === 'object' ? editor.id : editor, type).toBe(`data-${type}`);
    }
    for (const type of ['text', 'binary', undefined] as const) {
      expect(languageOf(type).editor, String(type)).toBe('text');
    }
  });

  it('names its definitions as the kit asks: lower-case words and dashes, and none of the kit\'s own', () => {
    for (const type of CONTENT_TYPES) {
      const { editor } = languageOf(type);
      if (typeof editor === 'object') {
        expect(editor.id).toMatch(/^[a-z][a-z0-9-]*$/u);
        expect(['yaml', 'json', 'text']).not.toContain(editor.id);
        expect(Object.keys(editor.tokens).length).toBeGreaterThan(0);
      }
    }
  });
});

describe('the checks of the page', () => {
  const diagnose = (type: 'env' | 'ini' | 'toml', text: string) => {
    const service = serviceOf(type);
    const found = service?.diagnose?.(text, { ...CONTEXT, language: type });
    return (found as readonly { startLineNumber: number; severity: string; message: string }[] | undefined)?.map(({ startLineNumber, severity, message }) => `${String(startLineNumber)} ${severity} ${message}`);
  };

  it('find the lines of a .env text that are not NAME=value', () => {
    expect(diagnose('env', '# c\nA=1\nexport B=2\nnot a pair\n\nC = 3')).toEqual(['4 warning Expected NAME=value']);
  });

  it('find a section that is not closed and a line that is no entry in INI', () => {
    expect(diagnose('ini', '[ok]\na=1\n[broken\nplain words\n; c')).toEqual(['3 error The section is not closed', '4 warning Expected key=value']);
  });

  it('find a TOML table or key that is written twice, and a value that is none', () => {
    expect(diagnose('toml', '[a]\nx = 1\nx = 2\n[a]\ny = nope\nz =\n[[list]]\n[[list]]')).toEqual([
      '3 error The key is defined twice',
      '4 error The table is defined twice',
      '5 error Expected a TOML value',
      '6 error Expected a TOML value',
    ]);
  });

  it('leave a text that is right alone, and read a string of three quotes whole', () => {
    expect(diagnose('toml', 'a = """\nb = nope\n"""\nc = 1')).toEqual([]);
    expect(diagnose('ini', '')).toEqual([]);
    expect(diagnose('env', '')).toEqual([]);
  });
});

describe('a language service that is added', () => {
  const added: (() => void)[] = [];
  afterEach(() => {
    added.splice(0).forEach((remove) => { remove(); });
  });

  it('is the one the page asks, over the check it has, until it is taken away', () => {
    const local = serviceOf('env');
    expect(local?.diagnose).toBeDefined();
    const service = { diagnose: () => [] };
    const remove = registerLanguageService('env', service);
    added.push(remove);
    expect(serviceOf('env')).toBe(service);
    remove();
    expect(serviceOf('env')).toBe(local);
  });

  it('leaves another that was added after it, when it is taken away late', () => {
    const first = { diagnose: () => [] };
    const second = { schema: () => ({}) };
    const removeFirst = registerLanguageService('yaml', first);
    const removeSecond = registerLanguageService('yaml', second);
    added.push(removeSecond);
    removeFirst();
    expect(serviceOf('yaml')).toBe(second);
  });

  it('has none for a language that has no engine and no check of its own', () => {
    expect(serviceOf('yaml')).toBeUndefined();
    expect(serviceOf('pem')).toBeUndefined();
  });
});
