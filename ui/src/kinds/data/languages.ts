import type { CodeEditorMarker, EditorCompletion, EditorLanguage, EditorLanguageDefinition, EditorSchema } from '@omniviewdev/kit';

import { TYPE_LABELS, type ContentType } from './detect';
import { ROLES, TOKENIZERS } from './tokens';

// A language for each key, and the place a better one plugs in.
//
// What the editor is given for a key is a LANGUAGE (`KeyLanguage`), found from what the key holds (`detect`) and chosen again by the person if the guess is wrong. The kit's editor reads `yaml` and `json` itself (with the
// diagnostics of its own engine); every other type is a definition made here from the tokenizers the read view draws with (`tokens.ts`), registered with the engine the first time an editor is given it.
//
// What may be added later is a LANGUAGE SERVICE (`LanguageService`) for a language: problems found in the text (`diagnose`), a JSON Schema for the key (`schema`), and completions (`complete`). They are the three things
// the kit's editor takes from a caller (`markers`, `schema`, `completion`), and they are all that a language server speaks through to an editor, so a service that talks to one (over a channel the plugin or the host opens)
// plugs in with `registerLanguageService` and no other change in the page. Nothing here starts one: the services below are small local checks of the types that have no engine of their own.

export type KeyLanguage = {
  readonly id: ContentType;
  readonly label: string;
  /** What the editor is given as `language`. */
  readonly editor: EditorLanguage | EditorLanguageDefinition;
};

/** Where the key is: the object it is in, and the key. A service that needs more asks the page for it. */
export type LanguageContext = {
  readonly language: ContentType;
  readonly key: string;
  readonly object: { readonly kind: string; readonly namespace: string; readonly name: string };
};

export type LanguageService = {
  /** The problems the text has, as the editor draws them. A service that asks a server returns a promise: the page draws what comes for the text it is showing and drops what comes for a text it no longer shows. */
  readonly diagnose?: (text: string, context: LanguageContext) => readonly CodeEditorMarker[] | PromiseLike<readonly CodeEditorMarker[]>;
  /** The JSON Schema the key's text is held to by the editor's own assistance (yaml and json only). */
  readonly schema?: (context: LanguageContext) => EditorSchema | undefined;
  /** What is offered at the caret (a language the page defines: the kit's own offer none). */
  readonly complete?: (context: LanguageContext) => EditorCompletion | undefined;
};

const services = new Map<ContentType, LanguageService>();

/** Adds a service for a language, over the one it has: the answer is the way to take it away again. */
export function registerLanguageService(language: ContentType, service: LanguageService): () => void {
  services.set(language, service);
  return () => {
    if (services.get(language) === service) {
      services.delete(language);
    }
  };
}

/** The service of a language: one a caller registered, else the local check the page has for it, else none. */
export const serviceOf = (language: ContentType): LanguageService | undefined => services.get(language) ?? LOCAL[language];

const definition = (id: string, type: ContentType, extra: Omit<EditorLanguageDefinition, 'id' | 'tokenizer' | 'tokens'>): EditorLanguageDefinition => {
  const tokenizer = TOKENIZERS[type];
  if (tokenizer === undefined) {
    throw new Error(`${type} has no tokenizer.`);
  }

  return { id, tokenizer, tokens: ROLES, ...extra };
};

const CLOSING = [{ open: '"', close: '"', notIn: ['string', 'comment'] as const }, { open: "'", close: "'", notIn: ['string', 'comment'] as const }] as const;

const DEFINITIONS: Readonly<Partial<Record<ContentType, EditorLanguageDefinition>>> = {
  toml: definition('data-toml', 'toml', { comments: { line: '#' }, brackets: [['[', ']'], ['{', '}']], autoClosing: [{ open: '[', close: ']' }, { open: '{', close: '}' }, ...CLOSING] }),
  ini: definition('data-ini', 'ini', { comments: { line: ';' }, brackets: [['[', ']']], autoClosing: [{ open: '[', close: ']' }, ...CLOSING] }),
  env: definition('data-env', 'env', { comments: { line: '#' }, autoClosing: [...CLOSING] }),
  properties: definition('data-properties', 'properties', { comments: { line: '#' } }),
  pem: definition('data-pem', 'pem', {}),
  shell: definition('data-shell', 'shell', {
    comments: { line: '#' },
    brackets: [['(', ')'], ['{', '}'], ['[', ']']],
    autoClosing: [{ open: '(', close: ')' }, { open: '{', close: '}' }, { open: '[', close: ']' }, ...CLOSING],
  }),
  xml: definition('data-xml', 'xml', { comments: { block: ['<!--', '-->'] }, autoClosing: [...CLOSING] }),
};

const BUILT_IN: Readonly<Partial<Record<ContentType, EditorLanguage>>> = { yaml: 'yaml', json: 'json' };

/** The language the editor is given for a type: its own for yaml and json, a definition for the types that have a tokenizer, and plain text for the rest (text, binary, and a key whose type is not known). */
export function languageOf(type: ContentType | undefined): KeyLanguage {
  const id = type ?? 'text';
  return { id, label: TYPE_LABELS[id], editor: BUILT_IN[id] ?? DEFINITIONS[id] ?? 'text' };
}

// --- the checks of the page --------------------------------------------------------------------------------------------------------------------------------------------

const marker = (line: number, from: number, to: number, severity: CodeEditorMarker['severity'], message: string): CodeEditorMarker => ({
  startLineNumber: line,
  startColumn: from + 1,
  endColumn: to + 1,
  severity,
  message,
});

/** Lines of a .env text that are not `NAME=value`. */
function lintEnv(text: string): readonly CodeEditorMarker[] {
  const found: CodeEditorMarker[] = [];
  text.split(/\r?\n/u).forEach((line, index) => {
    if (line.trim() !== '' && !/^\s*#/u.test(line) && !/^\s*(?:export\s+)?[A-Za-z_][\w.-]*\s*=/u.test(line)) {
      found.push(marker(index + 1, 0, line.length, 'warning', 'Expected NAME=value'));
    }
  });
  return found;
}

/** A section that is not closed, and a line that is neither a section, an entry nor a comment. */
function lintIni(text: string): readonly CodeEditorMarker[] {
  const found: CodeEditorMarker[] = [];
  text.split(/\r?\n/u).forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed === '' || /^[;#]/u.test(trimmed)) {
      return;
    }

    if (trimmed.startsWith('[')) {
      if (!/^\[[^\]]+\]\s*(?:[;#].*)?$/u.test(trimmed)) {
        found.push(marker(index + 1, 0, line.length, 'error', 'The section is not closed'));
      }
    } else if (!/[=:]/u.test(trimmed)) {
      found.push(marker(index + 1, 0, line.length, 'warning', 'Expected key=value'));
    }
  });
  return found;
}

/** A table or a key that is written twice, and a value that is no TOML value. */
function lintToml(text: string): readonly CodeEditorMarker[] {
  const found: CodeEditorMarker[] = [];
  const tables = new Set<string>();
  let keys = new Set<string>();
  let inString: string | undefined;
  text.split(/\r?\n/u).forEach((line, index) => {
    if (inString !== undefined) {
      if (line.includes(inString)) {
        inString = undefined;
      }

      return;
    }

    const header = /^\s*(\[\[?)\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/u.exec(line);
    if (header !== null) {
      const name = header[2] ?? '';
      if (header[1] === '[') {
        if (tables.has(name)) {
          found.push(marker(index + 1, 0, line.length, 'error', 'The table is defined twice'));
        }

        tables.add(name);
      }

      keys = new Set();
      return;
    }

    const entry = /^\s*((?:[A-Za-z0-9_-]+|"[^"]*"|'[^']*')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"[^"]*"|'[^']*'))*)\s*=\s*(.*)$/u.exec(line);
    if (entry === null) {
      return;
    }

    const name = entry[1] ?? '';
    if (keys.has(name)) {
      found.push(marker(index + 1, 0, line.length, 'error', 'The key is defined twice'));
    }

    keys.add(name);
    const value = (entry[2] ?? '').trim();
    const open = /^("""|''')/u.exec(value);
    if (open !== null && value.indexOf(open[1] ?? '', 3) === -1) {
      inString = open[1];
    } else if (value === '' || !/^(?:"|'|\[|\{|true\b|false\b|[+-]?(?:inf|nan)\b|[+-]?\d|0[xob])/u.test(value)) {
      found.push(marker(index + 1, line.indexOf('=') + 1, line.length, 'error', 'Expected a TOML value'));
    }
  });
  return found;
}

const LOCAL: Readonly<Partial<Record<ContentType, LanguageService>>> = {
  env: { diagnose: lintEnv },
  ini: { diagnose: lintIni },
  toml: { diagnose: lintToml },
};
