import { isMap, isSeq, parseAllDocuments } from 'yaml';

import { textOfContent, type Content } from './content';

// What a key holds, found from its name (an extension, or a name the platform gives its own keys) and, when the page has the value, from the value itself. It is a guess that says so: `from` names what it was made of, the
// page draws the type as the label of the key's language, and a person who knows better chooses another. A value that is not text is binary whatever its name says; a name that says binary for a value that reads as text is not
// believed.

export type ContentType = 'yaml' | 'json' | 'toml' | 'ini' | 'env' | 'properties' | 'pem' | 'shell' | 'xml' | 'text' | 'binary';

/** The words of each type, as a label draws them. */
export const TYPE_LABELS: Readonly<Record<ContentType, string>> = {
  yaml: 'YAML',
  json: 'JSON',
  toml: 'TOML',
  ini: 'INI',
  env: '.env',
  properties: 'Properties',
  pem: 'PEM',
  shell: 'Shell',
  xml: 'XML',
  text: 'Text',
  binary: 'Binary',
};

/** Every type, in the order a person chooses among them. */
export const CONTENT_TYPES: readonly ContentType[] = ['text', 'yaml', 'json', 'toml', 'ini', 'env', 'properties', 'pem', 'shell', 'xml', 'binary'];

/** One block of a PEM text: what it is called between the dashes, and the two facts a page must not mistake. */
export type PemBlock = {
  readonly label: string;
  /** A private key: its bytes are never drawn by the page's own views. */
  readonly private: boolean;
  /** A private key that is itself encrypted. */
  readonly encrypted: boolean;
};

export type Detection = {
  /** What the key holds, or undefined when the page cannot tell yet: a Secret's value is not here until it is revealed, and its name may say nothing. */
  readonly type: ContentType | undefined;
  /** What the type was made of: the name of the key, the value, or both agreeing. */
  readonly from: 'name' | 'content' | 'both' | undefined;
  /** The blocks of a PEM text, in order. Empty for anything else. */
  readonly blocks: readonly PemBlock[];
};

const EXTENSIONS: Readonly<Record<string, ContentType>> = {
  yaml: 'yaml', yml: 'yaml',
  json: 'json', jsonc: 'json', json5: 'json',
  toml: 'toml',
  ini: 'ini',
  env: 'env',
  properties: 'properties',
  pem: 'pem', crt: 'pem', cer: 'pem', key: 'pem', csr: 'pem', crl: 'pem',
  sh: 'shell', bash: 'shell', zsh: 'shell', ksh: 'shell',
  xml: 'xml', xsd: 'xml', xsl: 'xml', xslt: 'xml', svg: 'xml', plist: 'xml', wsdl: 'xml',
  jks: 'binary', p12: 'binary', pfx: 'binary', keystore: 'binary', truststore: 'binary', der: 'binary', bin: 'binary', dat: 'binary',
  zip: 'binary', gz: 'binary', tgz: 'binary', tar: 'binary', bz2: 'binary', xz: 'binary', zst: 'binary', jar: 'binary', war: 'binary',
  png: 'binary', jpg: 'binary', jpeg: 'binary', gif: 'binary', ico: 'binary', pdf: 'binary', woff: 'binary', woff2: 'binary', so: 'binary', db: 'binary', sqlite: 'binary',
};

/** The keys the platform gives its own Secrets and ConfigMaps, whose names say what they hold whatever an extension would. */
const NAMES: Readonly<Record<string, ContentType>> = {
  '.dockerconfigjson': 'json',
  '.dockercfg': 'json',
  kubeconfig: 'yaml',
  'ssh-privatekey': 'pem',
  'ca-bundle.crt': 'pem',
};

/** The type a key's name says it is, or undefined when it says nothing. A name that is a bare `.env`, begins with `.env.` or ends in `.env` is an environment file. */
export function typeOfName(key: string): ContentType | undefined {
  const name = key.toLowerCase();
  const known = NAMES[name];
  if (known !== undefined) {
    return known;
  }

  if (name === '.env' || name.startsWith('.env.') || name.endsWith('.env')) {
    return 'env';
  }

  const dot = name.lastIndexOf('.');
  return dot <= 0 && !name.startsWith('.') ? undefined : EXTENSIONS[name.slice(dot + 1)];
}

const PEM_BLOCK = /-----BEGIN ([A-Z0-9][A-Z0-9 ]*)-----([\s\S]*?)-----END \1-----/gu;

/** The blocks of a PEM text, in order: each `BEGIN` that has its `END`. */
export function pemBlocks(text: string): readonly PemBlock[] {
  const blocks: PemBlock[] = [];
  for (const [, label = '', body = ''] of text.matchAll(PEM_BLOCK)) {
    blocks.push({
      label,
      private: label.endsWith('PRIVATE KEY'),
      encrypted: label === 'ENCRYPTED PRIVATE KEY' || body.includes('Proc-Type: 4,ENCRYPTED'),
    });
  }

  return blocks;
}

/** What is too long to be worth reading to find what it is: a value this large is a document the person opens to read, and its name has to say so. */
const SNIFF_LIMIT = 256 * 1024;

const TOML_HEADER = /^\s*\[\[?\s*[A-Za-z0-9_\-"'.]+(?:\s*\.\s*[A-Za-z0-9_\-"'.]+)*\s*\]\]?\s*(?:#.*)?$/u;
const TOML_ASSIGNMENT = /^\s*(?:[A-Za-z0-9_-]+|"[^"]*"|'[^']*')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"[^"]*"|'[^']*'))*\s*=\s*(.*)$/u;
const TOML_VALUE = /^(?:"|'|\[|\{|true\b|false\b|[+-]?(?:inf|nan)\b|[+-]?\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?\s*(?:#.*)?$|\d{4}-\d{2}-\d{2}|0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+)/u;
const INI_SECTION = /^\s*\[[^\]\r\n]+\]\s*$/u;
const INI_ENTRY = /^\s*[^\s=:;#[][^=:]*[=:].*$/u;
const ENV_ENTRY = /^\s*(?:export\s+)?[A-Z_][A-Z0-9_]*=.*$/u;
const PROPERTIES_ENTRY = /^\s*[^\s=:#!{[<"'][^=:]*[=:]/u;

function isToml(lines: readonly string[]): boolean {
  let headers = 0;
  let assignments = 0;
  for (const line of lines) {
    if (TOML_HEADER.test(line)) {
      headers += 1;
      continue;
    }

    const value = TOML_ASSIGNMENT.exec(line)?.[1];
    if (value !== undefined) {
      if (!TOML_VALUE.test(value.trim())) {
        return false;
      }

      assignments += 1;
    }
  }

  return (headers > 0 && assignments > 0) || assignments > 1 ? headers + assignments >= lines.length * 0.8 : false;
}

function isYaml(text: string): boolean {
  if (text.length > SNIFF_LIMIT) {
    return false;
  }

  const documents = parseAllDocuments(text, { prettyErrors: false, uniqueKeys: false });
  if (documents.length === 0 || documents.some((document) => document.errors.length > 0)) {
    return false;
  }

  return documents.some((document) => (isMap(document.contents) || isSeq(document.contents)) && document.contents.items.length > 0);
}

function isXml(trimmed: string): boolean {
  if (trimmed.startsWith('<?xml')) {
    return true;
  }

  return /^<[A-Za-z_!][^>]*>/u.test(trimmed) && trimmed.endsWith('>') && (trimmed.includes('</') || trimmed.includes('/>'));
}

function isJson(trimmed: string): boolean {
  if ((trimmed[0] !== '{' && trimmed[0] !== '[') || trimmed.length > SNIFF_LIMIT * 16) {
    return false;
  }

  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/** What a text is, from the text alone: the first thing it can be, in the order a text is most surely told. Undefined for a text that is none of them (it is plain text). */
export function sniff(text: string): ContentType | undefined {
  const trimmed = text.trim();
  if (trimmed === '') {
    return undefined;
  }

  if (/^-----BEGIN [A-Z0-9][A-Z0-9 ]*-----/u.test(trimmed)) {
    return 'pem';
  }

  if (/^#!\s*(?:\/\S*\/)?(?:env\s+)?(?:ba|z|k|da|a)?sh\b/u.test(trimmed)) {
    return 'shell';
  }

  if (isJson(trimmed)) {
    return 'json';
  }

  if (isXml(trimmed)) {
    return 'xml';
  }

  const lines = text.split(/\r?\n/u).filter((line) => line.trim() !== '' && !/^\s*#/u.test(line));
  if (lines.length === 0) {
    return undefined;
  }

  if (isToml(lines)) {
    return 'toml';
  }

  if (isYaml(text)) {
    return 'yaml';
  }

  if (lines.every((line) => ENV_ENTRY.test(line))) {
    return 'env';
  }

  const sections = lines.filter((line) => INI_SECTION.test(line)).length;
  if (sections > 0 && lines.every((line) => INI_SECTION.test(line) || INI_ENTRY.test(line) || /^\s*;/u.test(line))) {
    return 'ini';
  }

  // One line that has only a colon is no file of properties: a URL has one, and so has the beginning of a document that was not finished.
  const entries = lines.filter((line) => PROPERTIES_ENTRY.test(line));
  if ((entries.length > 1 || entries.some((line) => line.includes('='))) && lines.every((line) => PROPERTIES_ENTRY.test(line) || /^\s*!/u.test(line) || /^\s+\S/u.test(line))) {
    return 'properties';
  }

  return undefined;
}

/** The type a name and a text together say. A strong name is believed unless the text is plainly another thing (a name that says PEM for a text that has no block); a name that says nothing leaves the text. */
function chosen(named: ContentType | undefined, sniffed: ContentType | undefined, text: string): ContentType {
  if (named === undefined || named === 'binary') {
    return sniffed ?? 'text';
  }

  switch (named) {
    case 'pem':
      return sniffed === 'pem' || text.includes('-----BEGIN ') ? 'pem' : sniffed ?? 'text';
    case 'json':
      return sniffed === 'json' || /^\s*[{[]/u.test(text) ? 'json' : sniffed ?? 'text';
    case 'yaml':
      return sniffed === 'pem' || sniffed === 'xml' ? sniffed : 'yaml';
    default:
      return sniffed === 'pem' ? 'pem' : named;
  }
}

/** What a key holds: its name's word when the value is not here, and both when it is. A value that is not text is binary. */
export function detect(key: string, content: Content | undefined): Detection {
  const named = typeOfName(key);
  if (content === undefined) {
    return { type: named, from: named === undefined ? undefined : 'name', blocks: [] };
  }

  const text = textOfContent(content);
  if (text === undefined) {
    return { type: 'binary', from: named === 'binary' ? 'both' : 'content', blocks: [] };
  }

  const sniffed = sniff(text);
  const type = chosen(named, sniffed, text);
  const from = named !== undefined && named !== 'binary' && named === type ? (sniffed === type ? 'both' : 'name') : sniffed === type ? 'content' : named === type ? 'name' : 'content';
  return { type, from, blocks: type === 'pem' ? pemBlocks(text) : [] };
}
