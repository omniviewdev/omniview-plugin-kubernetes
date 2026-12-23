// A container's command line as the kubelet reads it: the arguments in order, a `--flag=value` split into its flag and its value, and the references of the form `$(VAR)` in them. The syntax is the kubelet's own (its `expansion`
// package): `$$` is one `$`, `$(NAME)` is a reference, a `$(` that is never closed is text, and a `$` before anything else is text.

export type ArgPart = { readonly kind: 'text'; readonly text: string } | { readonly kind: 'ref'; readonly name: string };

/** One argument: its flag when it is one (`--port` of `--port=8080`), and what follows the flag, or the whole argument when it has none. */
export type Arg = {
  readonly flag: string | undefined;
  readonly parts: readonly ArgPart[];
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

/** The command and then the arguments of a container as one line, or undefined when it names neither, which is the image's own. */
export function commandLine(command: readonly string[] | undefined, args: readonly string[] | undefined): CommandLine | undefined {
  const all = [...(command ?? []), ...(args ?? [])];
  return all.length === 0 ? undefined : { args: all.map(argOf) };
}
