import { describe, expect, it } from 'vitest';

import { bytesContent, textContent } from './content';
import { detect, pemBlocks, sniff, typeOfName } from './detect';

const CERT = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ0Z0\n-----END CERTIFICATE-----\n';
const KEY = '-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49\n-----END PRIVATE KEY-----\n';

describe('what a name says', () => {
  it.each([
    ['config.yaml', 'yaml'],
    ['values.YML', 'yaml'],
    ['app.json', 'json'],
    ['.dockerconfigjson', 'json'],
    ['.dockercfg', 'json'],
    ['pyproject.toml', 'toml'],
    ['my.ini', 'ini'],
    ['.env', 'env'],
    ['.env.production', 'env'],
    ['prod.env', 'env'],
    ['app.properties', 'properties'],
    ['tls.crt', 'pem'],
    ['tls.key', 'pem'],
    ['ca.crt', 'pem'],
    ['server.pem', 'pem'],
    ['request.csr', 'pem'],
    ['ssh-privatekey', 'pem'],
    ['entrypoint.sh', 'shell'],
    ['bootstrap.bash', 'shell'],
    ['web.xml', 'xml'],
    ['keystore.jks', 'binary'],
    ['cert.p12', 'binary'],
    ['logo.png', 'binary'],
    ['kubeconfig', 'yaml'],
  ])('%s is %s', (key, type) => {
    expect(typeOfName(key)).toBe(type);
  });

  it.each(['password', 'token', 'greeting', 'nginx.conf', 'README', 'a.unknown', 'env', '.hidden'])('%s says nothing', (key) => {
    expect(typeOfName(key)).toBeUndefined();
  });
});

describe('what a text is', () => {
  it.each([
    ['json object', '{"a": 1, "b": [true, null]}', 'json'],
    ['json array', '[1, 2, 3]', 'json'],
    ['pem', CERT, 'pem'],
    ['a shebang', '#!/bin/bash\nset -e\n', 'shell'],
    ['an env shebang', '#!/usr/bin/env sh\necho hi\n', 'shell'],
    ['xml', '<?xml version="1.0"?>\n<a><b/></a>', 'xml'],
    ['an element', '<config><item>1</item></config>', 'xml'],
    ['yaml map', 'name: app\nreplicas: 3\nitems:\n  - a\n  - b\n', 'yaml'],
    ['yaml list', '- one\n- two\n', 'yaml'],
    ['yaml documents', 'a: 1\n---\nb: 2\n', 'yaml'],
    ['toml', '[server]\nhost = "localhost"\nport = 8080\n\n[server.tls]\nenabled = true\n', 'toml'],
    ['toml without tables', 'name = "app"\nversion = 3\ntags = ["a", "b"]\n', 'toml'],
    ['env', '# settings\nDB_HOST=localhost\nexport DB_PORT=5432\nEMPTY=\n', 'env'],
    ['ini', '; comment\n[database]\nhost=localhost\nport: 5432\n', 'ini'],
    ['properties', '# a\nserver.port=8080\nlogging.level.root=INFO\n', 'properties'],
  ])('%s', (_, text, type) => {
    expect(sniff(text)).toBe(type);
  });

  it.each([
    ['empty', ''],
    ['blank', '  \n\n'],
    ['a sentence', 'hello world, this is just a note'],
    ['a url', 'https://example.com:8443/path'],
    ['a number', '42'],
    ['a token', 'eyJhbGciOiJIUzI1NiJ9.e30.abc'],
    ['broken json', '{"a": 1,'],
  ])('%s is none of them', (_, text) => {
    expect(sniff(text)).toBeUndefined();
  });
});

describe('what a key holds', () => {
  it('has only its name to go on until the value is there', () => {
    expect(detect('config.yaml', undefined)).toEqual({ type: 'yaml', from: 'name', blocks: [] });
    expect(detect('password', undefined)).toEqual({ type: undefined, from: undefined, blocks: [] });
  });

  it('says both when the name and the value agree, and which one when only one speaks', () => {
    expect(detect('config.json', textContent('{"a":1}'))).toMatchObject({ type: 'json', from: 'both' });
    expect(detect('app.yaml', textContent('a: 1'))).toMatchObject({ type: 'yaml', from: 'both' });
    expect(detect('data', textContent('{"a":1}'))).toMatchObject({ type: 'json', from: 'content' });
    expect(detect('data', textContent('plain'))).toMatchObject({ type: 'text', from: 'content' });
    expect(detect('config.toml', textContent('nothing here'))).toMatchObject({ type: 'toml', from: 'name' });
  });

  it('believes a name unless the value is plainly another thing', () => {
    // JSON is YAML: a .yaml key that holds JSON is still a YAML key
    expect(detect('config.yaml', textContent('{"a": 1}')).type).toBe('yaml');
    // a .json key that holds half a document is still JSON (the editor says what is wrong)
    expect(detect('config.json', textContent('{"a": 1,')).type).toBe('json');
    // a .json key that holds no JSON at all is what it holds
    expect(detect('config.json', textContent('not json')).type).toBe('text');
    // a .pem key with no block is no PEM
    expect(detect('server.pem', textContent('just words')).type).toBe('text');
    // a PEM text under another name is PEM
    expect(detect('bundle', textContent(CERT)).type).toBe('pem');
    expect(detect('app.yaml', textContent(CERT)).type).toBe('pem');
  });

  it('calls bytes that are not text binary, whatever their name says, and believes no binary name for text', () => {
    expect(detect('tls.crt', bytesContent(Uint8Array.of(0x30, 0x82, 0x00, 0xff)))).toMatchObject({ type: 'binary', from: 'content' });
    expect(detect('store.jks', bytesContent(Uint8Array.of(0xfe, 0xed, 0xfe, 0xed)))).toMatchObject({ type: 'binary', from: 'both' });
    expect(detect('logo.png', textContent('plain text'))).toMatchObject({ type: 'text', from: 'content' });
    expect(detect('note', bytesContent(new TextEncoder().encode('bytes that read as text')))).toMatchObject({ type: 'text' });
  });

  it('lists the blocks of a PEM text and never confuses a private key with a public one', () => {
    const detected = detect('tls', textContent(`${CERT}${CERT}${KEY}`));
    expect(detected.type).toBe('pem');
    expect(detected.blocks).toEqual([
      { label: 'CERTIFICATE', private: false, encrypted: false },
      { label: 'CERTIFICATE', private: false, encrypted: false },
      { label: 'PRIVATE KEY', private: true, encrypted: false },
    ]);
  });
});

describe('PEM blocks', () => {
  it('knows every kind of private key, and one that is encrypted', () => {
    const block = (label: string, body = 'AAAA') => `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
    expect(pemBlocks(block('RSA PRIVATE KEY')).map((one) => one.private)).toEqual([true]);
    expect(pemBlocks(block('EC PRIVATE KEY'))[0]?.private).toBe(true);
    expect(pemBlocks(block('OPENSSH PRIVATE KEY'))[0]?.private).toBe(true);
    expect(pemBlocks(block('ENCRYPTED PRIVATE KEY'))[0]).toEqual({ label: 'ENCRYPTED PRIVATE KEY', private: true, encrypted: true });
    expect(pemBlocks(block('RSA PRIVATE KEY', 'Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00\n\nAAAA'))[0]?.encrypted).toBe(true);
    expect(pemBlocks(block('PUBLIC KEY'))[0]).toEqual({ label: 'PUBLIC KEY', private: false, encrypted: false });
    expect(pemBlocks(block('CERTIFICATE REQUEST'))[0]?.private).toBe(false);
  });

  it('skips a begin that has no end', () => {
    expect(pemBlocks('-----BEGIN CERTIFICATE-----\nAAAA\n')).toEqual([]);
  });
});
