// A container's command line as the kubelet reads it: the arguments in order, a `--flag=value` split into its flag and its value, and the references of the form `$(VAR)` in them. The syntax is the kubelet's own (its `expansion`
// package): `$$` is one `$`, `$(NAME)` is a reference, a `$(` that is never closed is text, and a `$` before anything else is text.

import { looksLikeCredential, MASK } from '../kinds/detail/metadata';

export type ArgPart = { readonly kind: 'text'; readonly text: string } | { readonly kind: 'ref'; readonly name: string };

/** One argument: its flag when it is one (`--port` of `--port=8080`), and what follows the flag, or the whole argument when it has none. */
export type Arg = {
  readonly flag: string | undefined;
  readonly parts: readonly ArgPart[];
  /** What follows the flag, or the whole argument, where it holds a credential: the page covers it until a person asks for it. */
  readonly covered?: string | undefined;
};

export type CommandLine = { readonly args: readonly Arg[] };

/** The text and the references of a value, in the order they stand. */
export function tokensOf(input: string): readonly ArgPart[] {
  const parts: ArgPart[] = [];
  let buffer = '';
  const flush = () => {
    if (buffer !== '') {
      parts.push({ kind: 'text', text: buffer });
      buffer = '';
    }
  };

  for (let at = 0; at < input.length; at += 1) {
    const char = input.charAt(at);
    if (char !== '$' || at + 1 >= input.length) {
      buffer += char;
      continue;
    }

    const next = input.charAt(at + 1);
    if (next === '$') {
      buffer += '$';
      at += 1;
    } else if (next === '(') {
      const close = input.indexOf(')', at + 2);
      if (close < 0 || close === at + 2) {
        buffer += '$(';
        at += 1;
      } else {
        flush();
        parts.push({ kind: 'ref', name: input.slice(at + 2, close) });
        at = close;
      }
    } else {
      buffer += `$${next}`;
      at += 1;
    }
  }

  flush();
  return parts;
}

/** A long flag, or a short one, with the value after an `=` when it has one. A dash alone, a negative number and a word that begins with a single dash and goes on (`-Xmx512m`) are not flags. */
const FLAG = /^(--[A-Za-z0-9][^=\s]*|-[A-Za-z])(?:=([\s\S]*))?$/;

function argOf(text: string): Arg {
  const found = FLAG.exec(text);
  return found === null ? { flag: undefined, parts: tokensOf(text) } : { flag: found[1], parts: tokensOf(found[2] ?? '') };
}

/** A name of a credential that names where one is, and holds none: a file, a path, a directory or the name of an object. */
const NAMES_A_PLACE = /[-_.](?:file|path|dir|name)$/i;
const holdsCredential = (name: string): boolean => looksLikeCredential(name) && !NAMES_A_PLACE.test(name);
/**
 * What gives a credential away wherever it stands in a text (a shell's script is one argument). A shape: a login in an address, a bearer token or a basic login, and the tokens that say what they are (GitHub, GitLab, AWS, a signed web token).
 */
const SHAPES: readonly RegExp[] = [
  /([a-z][a-z0-9+.-]*:\/\/[^\s/@]*:)[^\s/@]+(?=@)/,
  /([^\s:/@]+:)[^\s@]+(?=@(?:tcp|udp|unix)\()/,
  /(\bbearer\s+)[A-Za-z0-9._~+/-]{6,}/,
  /(\bauthorization["']?\s*[:=]\s*["']?basic\s+)[A-Za-z0-9+/]+=*/,
  /()\b(?:gh[opusr]_|github_pat_|glpat-)[A-Za-z0-9_-]{16,}/,
  /()\bAKIA[0-9A-Z]{16}\b/,
  /()\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/,
];
const SHAPE = new RegExp(SHAPES.map(({ source }) => source).join('|'), 'i');
/** And a name that is given something: `NAME=x`, `NAME: x`, `"name": "x"`, or `--name x`. What it is given begins with anything but `$`, which names a variable; the word after a flag is no long flag. The name is the rule of every name. */
const NAMED = [
  /(?<![\w./-])-{0,2}([A-Za-z_][\w.-]*)["']?\s*[=:]\s*(?=["']?[^\s"'$;&|,}])/g,
  /(?<!\S)--?([A-Za-z][\w.-]*)[ \t]+(?=["']?(?!--|-[A-Za-z](?![\w]))[^\s"'$;&|])/g,
];

const saysSecret = (text: string): boolean => SHAPE.test(text) || NAMED.some((named) => Array.from(text.matchAll(named)).some(([, name = '']) => holdsCredential(name)));

/** What a name is given in a sentence: up to the next space, quote or separator. */
const GIVEN = /^(["']?)[^\s"'&;|,}]+/;

/** A text of many words, a log line or a message, with the mask where it holds a credential, by the same rule as a command line. */
export function coveredText(text: string): string {
  let covered = SHAPES.reduce((held, shape) => held.replace(new RegExp(shape.source, 'gi'), (_match, kept: string) => `${kept}${MASK}`), text);
  for (const named of NAMED) {
    // From the last to the first, so that what was found earlier keeps its place.
    for (const found of Array.from(covered.matchAll(named)).reverse()) {
      if (holdsCredential(found[1] ?? '')) {
        const from = found.index + found[0].length;
        covered = covered.slice(0, from) + covered.slice(from).replace(GIVEN, `$1${MASK}`);
      }
    }
  }

  return covered;
}
/** A flag whose value is the next argument: one dash or two, and a name of one letter or more. */
const BARE_FLAG = /^--?([A-Za-z][\w.-]*)$/;
/** An argument that is a flag itself, and so not the value of the one before it. */
const NEXT_FLAG = /^(?:--[A-Za-z][\w.-]*|-[A-Za-z])(?:=|$)/;

/** Whether the value holds anything but references: a reference to a variable is its name, and no secret. */
const written = (value: string): boolean => value !== '' && tokensOf(value).some(({ kind }) => kind === 'text');

/** The arguments of a command line, each with what of it is covered. */
function argsOf(all: readonly string[]): readonly Arg[] {
  let flagged = false;
  return all.map((text) => {
    const arg = argOf(text);
    const after = flagged && !NEXT_FLAG.test(text);
    const value = FLAG.exec(text)?.[2];
    const bare = BARE_FLAG.exec(text)?.[1];
    flagged = bare !== undefined && holdsCredential(bare);
    const rest = value ?? (arg.flag === undefined ? text : '');
    const covered = written(rest) && (after || arg.flag !== undefined && holdsCredential(arg.flag.replace(/^-+/, '')) || saysSecret(rest));
    return covered ? { ...arg, covered: rest } : arg;
  });
}

/** A command as text says it, with the mask where an argument is covered. */
export function maskedArgs(command: readonly string[]): readonly string[] {
  return argsOf(command).map(({ covered }, at) => {
    const text = command[at] ?? '';
    return covered === undefined ? text : `${text.slice(0, text.length - covered.length)}${MASK}`;
  });
}

/** The command and then the arguments of a container as one line, or undefined when it names neither, which is the image's own. */
export function commandLine(command: readonly string[] | undefined, args: readonly string[] | undefined): CommandLine | undefined {
  const all = [...(command ?? []), ...(args ?? [])];
  return all.length === 0 ? undefined : { args: argsOf(all) };
}
