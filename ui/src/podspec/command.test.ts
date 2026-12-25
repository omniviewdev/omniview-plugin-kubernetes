import { describe, expect, it } from 'vitest';

import { commandLine, maskedArgs, tokensOf } from './command';

// A container's command line as the kubelet reads it: the arguments in order, a `--flag=value` split into its flag and its value, and the references of the form `$(VAR)` found in them. The kubelet's own rules of the syntax: `$$` is one `$`,
// `$(NAME)` is a reference, a `$(` that is never closed is text, and a `$` before anything else is text.

const text = (value: string) => ({ kind: 'text', text: value });
const ref = (name: string) => ({ kind: 'ref', name });

describe('the references in a text', () => {
  it('are the words between $( and ), and the rest is text', () => {
    expect(tokensOf('postgres://$(DB_USER)@db:5432/$(DB_NAME)')).toEqual([text('postgres://'), ref('DB_USER'), text('@db:5432/'), ref('DB_NAME')]);
    expect(tokensOf('$(ONLY)')).toEqual([ref('ONLY')]);
    expect(tokensOf('plain')).toEqual([text('plain')]);
    expect(tokensOf('')).toEqual([]);
  });

  it('are text when escaped with $$, whose pair is one $, as the kubelet reads it', () => {
    expect(tokensOf('$$(NOT_A_REFERENCE)')).toEqual([text('$(NOT_A_REFERENCE)')]);
    expect(tokensOf('cost: $$5 and $(PRICE)')).toEqual([text('cost: $5 and '), ref('PRICE')]);
  });

  it('are text when they are not closed or not opened, and a $ that begins nothing is a $', () => {
    expect(tokensOf('$(OPEN')).toEqual([text('$(OPEN')]);
    expect(tokensOf('a $b $')).toEqual([text('a $b $')]);
  });
});

describe('a command line', () => {
  it('is nothing when the container names no command and no arguments, which is the image\'s own', () => {
    expect(commandLine(undefined, undefined)).toBeUndefined();
    expect(commandLine([], [])).toBeUndefined();
  });

  it('is the command and then the arguments, each argument with its flag apart from its value', () => {
    expect(commandLine(['/app/server'], ['--port=8080', '--verbose', '/etc/app/config.yaml'])).toEqual({
      args: [
        { flag: undefined, parts: [text('/app/server')] },
        { flag: '--port', parts: [text('8080')] },
        { flag: '--verbose', parts: [] },
        { flag: undefined, parts: [text('/etc/app/config.yaml')] },
      ],
    });
  });

  it('has the references of an argument as parts of it, in the order they stand', () => {
    expect(commandLine(undefined, ['--db=$(DATABASE_URL)', 'run', '$(MODE)-x'])?.args).toEqual([
      { flag: '--db', parts: [ref('DATABASE_URL')] },
      { flag: undefined, parts: [text('run')] },
      { flag: undefined, parts: [ref('MODE'), text('-x')] },
    ]);
  });

  it('keeps a short flag, a flag with an empty value and a lone dash as what they are', () => {
    expect(commandLine(['sh'], ['-c', '--empty=', '-'])?.args).toEqual([
      { flag: undefined, parts: [text('sh')] },
      { flag: '-c', parts: [] },
      { flag: '--empty', parts: [] },
      { flag: undefined, parts: [text('-')] },
    ]);
  });
});

describe('a credential in a command line', () => {
  const covered = (...args: string[]) => commandLine(args, undefined)?.args.map((arg) => arg.covered);

  it('is covered where a flag, an assignment or its own shape says so', () => {
    expect(covered('--token=abc', '--password', 'hunter2', 'PGPASSWORD=hunter2', 'postgres://app:hunter2@db/x', 'curl -H "Authorization: Bearer abcdef123"'))
      .toEqual(['abc', undefined, 'hunter2', 'PGPASSWORD=hunter2', 'postgres://app:hunter2@db/x', 'curl -H "Authorization: Bearer abcdef123"']);
  });

  it('leaves a place, a reference and a plain word open', () => {
    expect(covered('--token-file=/var/run/token', '--password=$(DB_PASSWORD)', '--mode', 'fast', 'https://example.com/?tab=orders')).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(maskedArgs(['cli', '--token=abc'])).toEqual(['cli', '--token=\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022']);
  });
});
