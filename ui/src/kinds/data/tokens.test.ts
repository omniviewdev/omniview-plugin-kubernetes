import { describe, expect, it } from 'vitest';

import type { ContentType } from './detect';
import { ROLES, TOKENIZERS, highlight } from './tokens';

/** The coloured runs of each line as `token:text`, plain runs left out. */
function read(type: ContentType, text: string): readonly string[] {
  return highlight(type, text).map((segments) => segments.filter((segment) => segment.token !== undefined).map((segment) => `${segment.token ?? ''}:${segment.text}`).join(' | '));
}

describe('JSON', () => {
  it('colours keys apart from strings, and numbers, words and punctuation', () => {
    expect(read('json', '{"name": "app", "n": -1.5e3, "ok": true, "none": null}')).toEqual([
      'operator:{ | key:"name" | operator:: | string:"app" | operator:, | key:"n" | operator:: | number:-1.5e3 | operator:, | key:"ok" | operator:: | keyword:true | operator:, | key:"none" | operator:: | keyword:null | operator:}',
    ]);
  });

  it('reads a string that is not closed to the end of its line', () => {
    expect(read('json', '"open')).toEqual(['string:"open']);
  });
});

describe('YAML', () => {
  it('colours keys, list dashes, scalars and comments', () => {
    expect(read('yaml', 'name: app # the name\nreplicas: 3\nenabled: true\n- item\n  - key: "x"')).toEqual([
      'key:name | operator:: | comment:# the name',
      'key:replicas | operator:: | number:3',
      'key:enabled | operator:: | keyword:true',
      'operator:-',
      'operator:- | key:key | operator:: | string:"x"',
    ]);
  });

  it('draws the lines of a block scalar as its text until the indent comes back', () => {
    expect(read('yaml', 'script: |\n  echo hi\n  # not a comment\nnext: 1')).toEqual([
      'key:script | operator:: | operator:|',
      'string:echo hi',
      'string:# not a comment',
      'key:next | operator:: | number:1',
    ]);
  });

  it('marks documents, anchors and aliases', () => {
    expect(read('yaml', '---\nbase: &b {a: 1}\nuse: *b')).toEqual([
      'keyword:---',
      'key:base | operator:: | variable:&b | operator:{ | operator:: | number:1 | operator:}',
      'key:use | operator:: | variable:*b',
    ]);
  });
});

describe('TOML', () => {
  it('colours tables, keys and values', () => {
    expect(read('toml', '[server.tls]\nhost = "x" # c\nport = 8080\nok = true\nwhen = 2026-01-02')).toEqual([
      'type:[server.tls]',
      'key:host | operator:= | string:"x" | comment:# c',
      'key:port | operator:= | number:8080',
      'key:ok | operator:= | keyword:true',
      'key:when | operator:= | number:2026-01-02',
    ]);
  });

  it('runs a string of three quotes over the lines until the next three', () => {
    expect(read('toml', 'text = """\nline [not a table]\n"""\nafter = 1')).toEqual([
      'key:text | operator:= | string:"""',
      'string:line [not a table]',
      'string:"""',
      'key:after | operator:= | number:1',
    ]);
  });
});

describe('INI, .env and properties', () => {
  it('colours INI sections, keys and comments', () => {
    expect(read('ini', '; c\n[db]\nhost=local\nport: 5432')).toEqual(['comment:; c', 'type:[db]', 'key:host | operator:=', 'key:port | operator:: | number:5432']);
  });

  it('colours .env names, quoted values and substitutions', () => {
    expect(read('env', '# c\nexport A=1\nB="x y"\nC=${A}/z')).toEqual([
      'comment:# c',
      'keyword:export | variable:A | operator:= | number:1',
      'variable:B | operator:= | string:"x y"',
      'variable:C | operator:= | variable:${A}',
    ]);
  });

  it('colours properties', () => {
    expect(read('properties', '! c\nserver.port=8080\nname: app\nflag true')).toEqual([
      'comment:! c',
      'key:server.port | operator:= | number:8080',
      'key:name | operator::',
      'key:flag | keyword:true',
    ]);
  });
});

describe('PEM, shell and XML', () => {
  it('colours the markers of a PEM text, its headers and its body', () => {
    expect(read('pem', '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\nMIIE\n-----END RSA PRIVATE KEY-----')).toEqual([
      'keyword:-----BEGIN  | type:RSA PRIVATE KEY | keyword:-----',
      'key:Proc-Type | operator::',
      '',
      'string:MIIE',
      'keyword:-----END  | type:RSA PRIVATE KEY | keyword:-----',
    ]);
  });

  it('colours a shell script: shebang, comments, strings, variables and keywords', () => {
    expect(read('shell', '#!/bin/sh\n# c\nif [ "$A" = x ]; then\n  echo \'hi\' $B\nfi')).toEqual([
      'annotation:#!/bin/sh',
      'comment:# c',
      'keyword:if | operator:[ | string:"$A" | operator:]; | keyword:then',
      "string:'hi' | variable:$B",
      'keyword:fi',
    ]);
  });

  it('reads a here-document as text until its end word', () => {
    expect(read('shell', 'cat <<EOF\nif x\nEOF\nfi')).toEqual(['operator:<<', 'string:if x', 'keyword:EOF', 'keyword:fi']);
  });

  it('colours XML tags, attributes, text entities, comments and CDATA across lines', () => {
    expect(read('xml', '<?xml version="1.0"?>\n<a href="x">\n  1 &amp; 2 <!-- c\n  more -->\n<![CDATA[ <raw> ]]></a>')).toEqual([
      'annotation:<?xml | variable:version | operator:= | string:"1.0" | operator:?>',
      'type:<a | variable:href | operator:= | string:"x" | operator:>',
      'annotation:&amp; | comment:<!-- | comment: c',
      'comment:  more -->',
      'keyword:<![CDATA[ | string: <raw> ]]> | type:</a | operator:>',
    ]);
  });
});

describe('every tokenizer', () => {
  const corpus: Readonly<Record<string, string>> = {
    empty: '',
    blank: '\n\n   \n',
    unicode: 'ключ: значение # комментарий 😀\n"é": \'ü\'',
    open: '"open\n\'open\n[open\n<open\n{open\n$(open\n"""open',
    mixed: '{"a": [1, 2, {"b": null}]}\nkey = "v" # c\n[sec]\n<x a="1">t</x>\n#!/bin/sh\nA=1\n-----BEGIN X-----\nabc\n-----END X-----',
    crlf: 'a: 1\r\nb: 2\r\n',
    long: `${'x'.repeat(5000)}: ${'"y'.repeat(2000)}`,
  };
  const types = Object.keys(TOKENIZERS) as ContentType[];

  it('rebuilds every line from its segments, whatever it is given', () => {
    for (const type of types) {
      for (const [name, text] of Object.entries(corpus)) {
        const lines = highlight(type, text);
        const original = text.split(/\r?\n/u);
        expect(lines.length, `${type} ${name}`).toBe(original.length);
        lines.forEach((segments, at) => {
          expect(segments.map((segment) => segment.text).join(''), `${type} ${name} line ${String(at)}`).toBe(original[at]);
        });
      }
    }
  });

  it('names only roles of the theme', () => {
    const roles: ReadonlySet<string> = new Set(Object.values(ROLES));
    for (const type of types) {
      for (const text of Object.values(corpus)) {
        for (const segments of highlight(type, text)) {
          for (const { token } of segments) {
            expect(token === undefined || roles.has(token), `${type} ${String(token)}`).toBe(true);
          }
        }
      }
    }
  });

  it('draws text and an unknown type plain', () => {
    expect(highlight('text', 'a: 1')).toEqual([[{ text: 'a: 1', token: undefined }]]);
    expect(highlight(undefined, 'a\nb')).toEqual([[{ text: 'a', token: undefined }], [{ text: 'b', token: undefined }]]);
  });
});
