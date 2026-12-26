import { describe, expect, it, vi } from 'vitest';

import { commandLine, coveredText, maskedArgs, tokensOf } from './command';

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

  it.each([
    ['an export in a script', ['sh', '-c', 'export AWS_SECRET_ACCESS_KEY=x; cmd']],
    ['a name that ends in _PASS', ['sh', '-c', 'export DB_PASS=x']],
    ['a flag of one dash and a long name, its value after it', ['cli', '-token', 'x']],
    ['a flag of one dash and a long name, its value in it', ['cli', '-token=x']],
    ['a GitHub token alone', ['cli', 'ghp_0123456789abcdefghij0123456789abcdef']],
    ['a GitLab token alone', ['cli', 'glpat-0123456789abcdefghij']],
    ['an AWS access key alone', ['cli', 'AKIAIOSFODNN7EXAMPLE']],
    ['a signed web token alone', ['cli', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.c2lnbmF0dXJlLWJ5dGVz']],
    ['a password in JSON', ['cli', '{"user":"app","password":"x"}']],
    ['a basic login in a header', ['curl', '-H', 'Authorization: Basic YXBwOmh1bnRlcjI=']],
    ['a value that starts with a dash', ['cli', '--password', '-hunter2']],
    ['a flag and its value inside a script', ['sh', '-c', 'mysql --password x -e "select 1"']],
  ])('is covered for %s', (_, args) => {
    expect(covered(...args)?.at(-1)).toBe(args.at(-1));
  });

  it.each([
    ['a reference in a script', ['sh', '-c', 'export TOKEN="$API_TOKEN"; cmd --password ${PW}']],
    ['a reference of the kubelet', ['cli', 'PGPASSWORD=$(PW)']],
    ['where a credential is', ['sh', '-c', 'cmd --token-file /var/run/token --secret-name=app']],
    ['an image whose name says secret', ['cli', 'registry.example.com/tools/secret-manager:v2']],
    ['a flag after a flag', ['cli', '--token', '--verbose']],
    ['the word alone', ['kubectl', 'get', 'secret', 'app']],
  ])('is left open for %s', (_, args) => {
    expect(covered(...args)).toEqual(args.map(() => undefined));
  });
});

describe('covering a long line', () => {
  it('copies the line once, not once for every secret in it', () => {
    const line = 'password=hunter2 '.repeat(2_000);
    const slice = vi.spyOn(String.prototype, 'slice');
    const covered = coveredText(line);
    const copied = slice.mock.results.reduce((sum, { value }) => sum + String(value).length, 0);
    slice.mockRestore();

    expect(covered).not.toContain('hunter2');
    expect(copied).toBeLessThan(line.length * 4);
  });

  it('keeps the user of a database address and covers the password, in an address and before one', () => {
    const mask = '\u2022'.repeat(8);

    expect(coveredText('dsn="root:s3cr:et@tcp(db:3306)/shop"')).toBe(`dsn="root:${mask}@tcp(db:3306)/shop"`);
    expect(coveredText('postgres://shop:s3cret@db/shop')).toBe(`postgres://shop:${mask}@db/shop`);
  });
});

describe('covering JSON that stands inside JSON', () => {
  it('covers what a name is given behind escaped quotes, and keeps the rest', () => {
    const mask = '\u2022'.repeat(8);

    expect(coveredText('{"log":"{\\"user\\":\\"ann\\",\\"password\\":\\"hunter2\\",\\"ok\\":true}"}')).toBe(`{"log":"{\\"user\\":\\"ann\\",\\"password\\":\\"${mask}\\",\\"ok\\":true}"}`);
    expect(coveredText('password=a\\b\\c done')).toBe(`password=${mask} done`);
  });
});
