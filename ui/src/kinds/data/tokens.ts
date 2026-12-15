import type { EditorToken, EditorTokenizer } from '@omniviewdev/kit';

import type { ContentType } from './detect';

// The colours of a key's text, as the editor's own language definitions give them: one tokenizer for each type, reading a line at a time and handing the state a line leaves to the next. The tokens are named by the role of
// the theme that colours them (`key`, `string`, `comment`...), so a token is drawn the same in the editor, which is given these tokenizers as the definition of the language, and in the read view, which draws the same tokens
// from the same functions. A tokenizer reads text it was handed and never fails: what it cannot place is plain text.

type Rule = readonly [pattern: RegExp, token: string | ((match: RegExpExecArray) => string | undefined)];

/** Reads a stretch of a line with the first rule that matches at each place (the patterns are sticky); a place no rule matches is plain text. */
function lex(line: string, from: number, to: number, rules: readonly Rule[]): EditorToken[] {
  const tokens: EditorToken[] = [];
  let at = from;
  while (at < to) {
    let matched = false;
    for (const [pattern, token] of rules) {
      pattern.lastIndex = at;
      const match = pattern.exec(line);
      if (match === null || match[0] === '' || at + match[0].length > to) {
        continue;
      }

      const name = typeof token === 'string' ? token : token(match);
      if (name !== undefined) {
        tokens.push({ start: at, end: at + match[0].length, token: name });
      }

      at += match[0].length;
      matched = true;
      break;
    }

    if (!matched) {
      at += 1;
    }
  }

  return tokens;
}

const stateless = (read: (line: string) => EditorToken[]): EditorTokenizer<undefined> => ({
  start: undefined,
  tokenize: (line) => ({ tokens: read(line), end: undefined }),
});

const QUOTED = /"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?/uy;
const NUMBER = /[+-]?(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)(?![\w.])/uy;

// --- JSON ----------------------------------------------------------------------------------------------------------------------------------------------------------------

const JSON_RULES: readonly Rule[] = [
  [/"(?:[^"\\]|\\.)*"?(?=\s*:)/uy, 'key'],
  [/"(?:[^"\\]|\\.)*"?/uy, 'string'],
  [/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/uy, 'number'],
  [/(?:true|false|null)\b/uy, 'keyword'],
  [/[{}[\],:]/uy, 'operator'],
];

const json = stateless((line) => lex(line, 0, line.length, JSON_RULES));

// --- YAML ----------------------------------------------------------------------------------------------------------------------------------------------------------------

type YamlState = { readonly block: number | undefined };

const YAML_VALUE: readonly Rule[] = [
  [/#.*/uy, 'comment'],
  [QUOTED, 'string'],
  [/[&*][\w-]+/uy, 'variable'],
  [/![\w!/.-]*/uy, 'type'],
  [/(?:true|false|yes|no|null|~)(?=\s|$|[,\]}#])/uy, 'keyword'],
  [/[+-]?(?:\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?|0x[\da-fA-F]+)(?=\s|$|[,\]}#])/uy, 'number'],
  [/[[\]{},:|>?]/uy, 'operator'],
];

const YAML_START = /^(\s*(?:-\s+)*)((?:"(?:[^"\\]|\\.)*"|'(?:[^']*)'|[^\s#:[\]{},&*!|>'"%@`-][^#]*?|-[^\s#:][^#]*?))\s*:(?=\s|$)/u;

const yaml: EditorTokenizer<YamlState> = {
  start: { block: undefined },
  same: (left, right) => left.block === right.block,
  tokenize(line, state) {
    const indent = line.length - line.trimStart().length;
    if (state.block !== undefined) {
      // The lines of a block scalar are its text: every line that is blank or is indented more than the line that opened it.
      if (line.trim() === '' || indent > state.block) {
        return { tokens: line.trim() === '' ? [] : [{ start: indent, end: line.length, token: 'string' }], end: state };
      }
    }

    if (/^(?:---|\.\.\.)(?:\s|$)/u.test(line)) {
      return { tokens: [{ start: 0, end: 3, token: 'keyword' }, ...lex(line, 3, line.length, YAML_VALUE)], end: { block: undefined } };
    }

    const tokens: EditorToken[] = [];
    let at = 0;
    const start = YAML_START.exec(line);
    if (start !== null) {
      const lead = start[1] ?? '';
      const key = start[2] ?? '';
      for (let dash = lead.indexOf('-'); dash !== -1; dash = lead.indexOf('-', dash + 1)) {
        tokens.push({ start: dash, end: dash + 1, token: 'operator' });
      }

      tokens.push({ start: lead.length, end: lead.length + key.length, token: 'key' });
      at = lead.length + key.length;
      tokens.push({ start: at, end: at + 1, token: 'operator' });
      at = line.indexOf(':', at) + 1;
    } else {
      const dash = /^(\s*)-(?=\s|$)/u.exec(line);
      if (dash !== null) {
        tokens.push({ start: (dash[1] ?? '').length, end: (dash[1] ?? '').length + 1, token: 'operator' });
        at = (dash[1] ?? '').length + 1;
      }
    }

    tokens.push(...lex(line, at, line.length, YAML_VALUE));
    const opens = /(?:^|\s)[|>][+-]?\d*\s*(?:#.*)?$/u.test(line.slice(at));
    return { tokens, end: { block: opens ? indent : undefined } };
  },
};

// --- TOML ----------------------------------------------------------------------------------------------------------------------------------------------------------------

type TomlState = { readonly multi: string | undefined };

const TOML_VALUE: readonly Rule[] = [
  [/#.*/uy, 'comment'],
  [/"(?:[^"\\]|\\.)*"?|'[^']*'?/uy, 'string'],
  [/(?:true|false)\b/uy, 'keyword'],
  [/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?/uy, 'number'],
  [NUMBER, 'number'],
  [/[+-]?(?:inf|nan)\b/uy, 'number'],
  [/[[\]{},=]/uy, 'operator'],
];

const toml: EditorTokenizer<TomlState> = {
  start: { multi: undefined },
  same: (left, right) => left.multi === right.multi,
  tokenize(line, state) {
    let at = 0;
    const tokens: EditorToken[] = [];
    let multi = state.multi;
    if (multi !== undefined) {
      const close = line.indexOf(multi);
      if (close === -1) {
        return { tokens: line === '' ? [] : [{ start: 0, end: line.length, token: 'string' }], end: state };
      }

      at = close + 3;
      tokens.push({ start: 0, end: at, token: 'string' });
      multi = undefined;
    } else {
      const header = /^(\s*)(\[\[?[^\]]*\]\]?)/u.exec(line);
      if (header !== null) {
        const lead = (header[1] ?? '').length;
        const name = header[2] ?? '';
        return { tokens: [{ start: lead, end: lead + name.length, token: 'type' }, ...lex(line, lead + name.length, line.length, TOML_VALUE)], end: state };
      }

      const key = /^(\s*)((?:[A-Za-z0-9_-]+|"[^"]*"|'[^']*')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"[^"]*"|'[^']*'))*)(\s*)=/u.exec(line);
      if (key !== null) {
        const lead = (key[1] ?? '').length;
        const name = key[2] ?? '';
        tokens.push({ start: lead, end: lead + name.length, token: 'key' }, { start: lead + name.length + (key[3] ?? '').length, end: lead + name.length + (key[3] ?? '').length + 1, token: 'operator' });
        at = lead + name.length + (key[3] ?? '').length + 1;
      }
    }

    // A string of three quotes runs over lines until the next three.
    const rest = line.slice(at);
    const open = /("""|''')/u.exec(rest);
    if (open !== null && multi === undefined) {
      const begin = at + (open.index);
      const close = line.indexOf(open[1] ?? '"""', begin + 3);
      tokens.push(...lex(line, at, begin, TOML_VALUE));
      if (close === -1) {
        tokens.push({ start: begin, end: line.length, token: 'string' });
        return { tokens, end: { multi: open[1] } };
      }

      tokens.push({ start: begin, end: close + 3, token: 'string' }, ...lex(line, close + 3, line.length, TOML_VALUE));
      return { tokens, end: { multi: undefined } };
    }

    tokens.push(...lex(line, at, line.length, TOML_VALUE));
    return { tokens, end: { multi } };
  },
};

// --- INI -----------------------------------------------------------------------------------------------------------------------------------------------------------------

const ini = stateless((line) => {
  if (/^\s*[;#]/u.test(line)) {
    return [{ start: 0, end: line.length, token: 'comment' }];
  }

  const section = /^(\s*)(\[[^\]]*\]?)/u.exec(line);
  if (section !== null) {
    const lead = (section[1] ?? '').length;
    return [{ start: lead, end: lead + (section[2] ?? '').length, token: 'type' }, ...lex(line, lead + (section[2] ?? '').length, line.length, [[/[;#].*/uy, 'comment']])];
  }

  const entry = /^(\s*)([^\s=:;#[][^=:]*?)(\s*)([=:])/u.exec(line);
  if (entry === null) {
    return lex(line, 0, line.length, [[/[;#].*/uy, 'comment']]);
  }

  const key = (entry[1] ?? '').length;
  const name = (entry[2] ?? '').length;
  const gap = (entry[3] ?? '').length;
  return [
    { start: key, end: key + name, token: 'key' },
    { start: key + name + gap, end: key + name + gap + 1, token: 'operator' },
    ...lex(line, key + name + gap + 1, line.length, [[QUOTED, 'string'], [/(?:true|false|yes|no|on|off)\b/iuy, 'keyword'], [NUMBER, 'number'], [/\s[;#].*/uy, 'comment']]),
  ];
});

// --- .env and Java properties --------------------------------------------------------------------------------------------------------------------------------------------

const ENV_VALUE: readonly Rule[] = [
  [QUOTED, 'string'],
  [/\$(?:\{[^}]*\}|[A-Za-z_]\w*)/uy, 'variable'],
  [/\s#.*/uy, 'comment'],
  [NUMBER, 'number'],
  [/(?:true|false)\b/uy, 'keyword'],
];

const env = stateless((line) => {
  if (/^\s*#/u.test(line)) {
    return [{ start: 0, end: line.length, token: 'comment' }];
  }

  const entry = /^(\s*)(export\s+)?([A-Za-z_][\w.-]*)(\s*)(=)/u.exec(line);
  if (entry === null) {
    return lex(line, 0, line.length, ENV_VALUE);
  }

  const tokens: EditorToken[] = [];
  let at = (entry[1] ?? '').length;
  if (entry[2] !== undefined) {
    tokens.push({ start: at, end: at + 6, token: 'keyword' });
    at += entry[2].length;
  }

  const name = (entry[3] ?? '').length;
  tokens.push({ start: at, end: at + name, token: 'variable' });
  at += name + (entry[4] ?? '').length;
  tokens.push({ start: at, end: at + 1, token: 'operator' }, ...lex(line, at + 1, line.length, ENV_VALUE));
  return tokens;
});

const properties = stateless((line) => {
  if (/^\s*[#!]/u.test(line)) {
    return [{ start: 0, end: line.length, token: 'comment' }];
  }

  const entry = /^(\s*)((?:[^\s=:\\]|\\.)+)(\s*[=:]\s*|\s+)/u.exec(line);
  if (entry === null) {
    return lex(line, 0, line.length, ENV_VALUE);
  }

  const lead = (entry[1] ?? '').length;
  const name = (entry[2] ?? '').length;
  const separator = entry[3] ?? '';
  const at = lead + name;
  const sign = /[=:]/u.exec(separator);
  return [
    { start: lead, end: at, token: 'key' },
    ...(sign === null ? [] : [{ start: at + sign.index, end: at + sign.index + 1, token: 'operator' }]),
    ...lex(line, at + separator.length, line.length, [[/\$\{[^}]*\}/uy, 'variable'], [NUMBER, 'number'], [/(?:true|false)\b/uy, 'keyword']]),
  ];
});

// --- PEM -----------------------------------------------------------------------------------------------------------------------------------------------------------------

const pem = stateless((line) => {
  const marker = /^(-----(?:BEGIN|END) )([A-Z0-9][A-Z0-9 ]*)(-----)\s*$/u.exec(line);
  if (marker !== null) {
    const begin = (marker[1] ?? '').length;
    const label = (marker[2] ?? '').length;
    return [
      { start: 0, end: begin, token: 'keyword' },
      { start: begin, end: begin + label, token: 'type' },
      { start: begin + label, end: line.length, token: 'keyword' },
    ];
  }

  const header = /^([A-Za-z][\w-]*)(:)\s*(.*)$/u.exec(line);
  if (header !== null) {
    const name = (header[1] ?? '').length;
    return [{ start: 0, end: name, token: 'key' }, { start: name, end: name + 1, token: 'operator' }];
  }

  return line.trim() === '' ? [] : [{ start: 0, end: line.length, token: 'string' }];
});

// --- Shell ---------------------------------------------------------------------------------------------------------------------------------------------------------------

type ShellState = { readonly heredoc: string | undefined };

const SHELL_KEYWORDS = /(?:if|then|else|elif|fi|for|while|until|do|done|case|esac|in|function|select|return|exit|break|continue|local|export|readonly|declare|unset|shift|set|source|alias|trap|eval|exec)(?![\w-])/uy;

const SHELL: readonly Rule[] = [
  [/#.*/uy, 'comment'],
  [/"(?:[^"\\]|\\.)*"?|'[^']*'?/uy, 'string'],
  [/\$(?:\{[^}]*\}?|\([^)]*\)?|[A-Za-z_]\w*|[0-9@*#?$!-])/uy, 'variable'],
  [/(?<![\w-])(?:[A-Za-z_][\w]*)(?==)/uy, 'variable'],
  [SHELL_KEYWORDS, 'keyword'],
  [NUMBER, 'number'],
  [/[|&;<>()[\]{}]+/uy, 'operator'],
];

const shell: EditorTokenizer<ShellState> = {
  start: { heredoc: undefined },
  same: (left, right) => left.heredoc === right.heredoc,
  tokenize(line, state) {
    if (state.heredoc !== undefined) {
      return line.trim() === state.heredoc
        ? { tokens: [{ start: 0, end: line.length, token: 'keyword' }], end: { heredoc: undefined } }
        : { tokens: line === '' ? [] : [{ start: 0, end: line.length, token: 'string' }], end: state };
    }

    const shebang = /^#!.*/u.exec(line);
    const tokens = shebang === null ? lex(line, 0, line.length, SHELL) : [{ start: 0, end: line.length, token: 'annotation' }];
    const open = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1/u.exec(line);
    return { tokens, end: { heredoc: open?.[2] } };
  },
};

// --- XML -----------------------------------------------------------------------------------------------------------------------------------------------------------------

type XmlState = { readonly inside: 'comment' | 'cdata' | 'tag' | undefined };

const XML_ATTRIBUTES: readonly Rule[] = [
  [QUOTED, 'string'],
  [/[A-Za-z_][\w:.-]*(?=\s*=)/uy, 'variable'],
  [/=|\/?>|\?>/uy, 'operator'],
];

const xml: EditorTokenizer<XmlState> = {
  start: { inside: undefined },
  same: (left, right) => left.inside === right.inside,
  tokenize(line, state) {
    const tokens: EditorToken[] = [];
    let inside = state.inside;
    let at = 0;
    while (at < line.length) {
      if (inside === 'comment' || inside === 'cdata') {
        const end = inside === 'comment' ? '-->' : ']]>';
        const close = line.indexOf(end, at);
        const stop = close === -1 ? line.length : close + end.length;
        tokens.push({ start: at, end: stop, token: inside === 'comment' ? 'comment' : 'string' });
        at = stop;
        inside = close === -1 ? inside : undefined;
        continue;
      }

      if (inside === 'tag') {
        const close = line.indexOf('>', at);
        const stop = close === -1 ? line.length : close + 1;
        tokens.push(...lex(line, at, stop, XML_ATTRIBUTES));
        at = stop;
        inside = close === -1 ? 'tag' : undefined;
        continue;
      }

      const next = line.indexOf('<', at);
      if (next === -1) {
        const entities = lex(line, at, line.length, [[/&(?:#\d+|#x[\da-fA-F]+|\w+);/uy, 'annotation']]);
        tokens.push(...entities);
        break;
      }

      tokens.push(...lex(line, at, next, [[/&(?:#\d+|#x[\da-fA-F]+|\w+);/uy, 'annotation']]));
      const here = line.slice(next);
      if (here.startsWith('<!--')) {
        inside = 'comment';
        at = next + 4;
        tokens.push({ start: next, end: at, token: 'comment' });
      } else if (here.startsWith('<![CDATA[')) {
        inside = 'cdata';
        at = next + 9;
        tokens.push({ start: next, end: at, token: 'keyword' });
      } else {
        const name = /^<[/?!]?[A-Za-z_][\w:.-]*/u.exec(here);
        const length = name === null ? 1 : name[0].length;
        tokens.push({ start: next, end: next + length, token: here.startsWith('<?') || here.startsWith('<!') ? 'annotation' : 'type' });
        at = next + length;
        inside = 'tag';
      }
    }

    return { tokens, end: { inside } };
  },
};

/** The tokenizer of a type, and the tokens it names with the role that colours each. Text and binary have none: they are plain. */
export const TOKENIZERS: Readonly<Partial<Record<ContentType, EditorTokenizer>>> = {
  json: json as EditorTokenizer,
  yaml: yaml as EditorTokenizer,
  toml: toml as EditorTokenizer,
  ini: ini as EditorTokenizer,
  env: env as EditorTokenizer,
  properties: properties as EditorTokenizer,
  pem: pem as EditorTokenizer,
  shell: shell as EditorTokenizer,
  xml: xml as EditorTokenizer,
};

/** A run of one line and the token that colours it; a run with none is plain. */
export type Segment = { readonly text: string; readonly token: string | undefined };

/** The text as lines of segments: the same tokens the editor draws, for a view that is not an editor. */
export function highlight(type: ContentType | undefined, text: string): readonly (readonly Segment[])[] {
  const tokenizer = type === undefined ? undefined : TOKENIZERS[type];
  const lines = text.split(/\r?\n/u);
  let state: unknown = tokenizer?.start;
  return lines.map((line) => {
    if (tokenizer === undefined) {
      return [{ text: line, token: undefined }];
    }

    const read = tokenizer.tokenize(line, state);
    state = read.end;
    const segments: Segment[] = [];
    let at = 0;
    for (const { start, end, token } of read.tokens) {
      const from = Math.max(start, at);
      const to = Math.min(end, line.length);
      if (to <= from) {
        continue;
      }

      if (from > at) {
        segments.push({ text: line.slice(at, from), token: undefined });
      }

      segments.push({ text: line.slice(from, to), token });
      at = to;
    }

    if (at < line.length || segments.length === 0) {
      segments.push({ text: line.slice(at), token: undefined });
    }

    return segments;
  });
}

/** What each token is drawn as: the role of the same name. */
export const ROLES = {
  key: 'key',
  string: 'string',
  number: 'number',
  keyword: 'keyword',
  comment: 'comment',
  type: 'type',
  variable: 'variable',
  operator: 'operator',
  annotation: 'annotation',
  function: 'function',
} as const;

