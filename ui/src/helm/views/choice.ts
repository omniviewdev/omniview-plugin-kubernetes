import type { Source } from './operations';

// What a person can choose to install or to upgrade with, and why a choice is not whole yet. What stands in a registry or an index is not judged here.

/** The chart that a person chose. Each source reads its own members of it. */
export type Choice = { readonly source: Source; readonly repository: string; /** Which address the repository had when it was chosen (the plugin makes it): another one can take its name. */ readonly mark: string; readonly chart: string; readonly version: string; readonly reference: string; readonly tag: string; readonly digest: string };

const exact = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const reference = /^oci:\/\/[^\s/@:]+(?::\d+)?(?:\/[^\s/@:]+)+$/;
export const versionFault = (version: string) => !version ? 'Enter a version' : exact.test(version) ? undefined : 'Exact version, such as 2.10.0';
export const referenceFault = (text: string) => !text ? 'Enter a reference' : reference.test(text) ? undefined : text.includes('@') ? 'No login or digest here' : 'Use oci://host/path/chart';
export const digestFault = (digest: string) => !digest || /^sha256:[0-9a-f]{64}$/.test(digest) ? undefined : 'Use sha256: and 64 hex digits';
/** Helm's rule for the name of a release. */
export const nameFault = (name: string) => !name ? 'Enter a name' : name.length > 53 ? '53 characters at most' : /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(name) ? undefined : 'Small letters, digits, - and .';
export const namespaceFault = (name: string) => !name ? 'Enter a namespace' : name.length > 63 ? '63 characters at most' : /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name) ? undefined : 'Small letters, digits and -';
/** The chart of this choice. A reference ends with it. */
export const chartNamed = ({ source, chart, reference: text }: Choice) => source === 'oci' ? text.split('/').at(-1) ?? '' : chart;
/** A name for a release of this chart: the one of the chart, as far as Helm takes it. */
export const proposedName = (choice: Choice) => chartNamed(choice).toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 53).replace(/^-+|-+$/g, '');
/** An address without its login and without what follows its path, as `host` and `path`. None where nobody can say where the login ends: one can hold a sign that an address has too. */
const cleaned = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^\s/@?#]*@)?([^\s/@?#]+)(\/[^\s@?#]*)?(?:[?#][^@]*)?$/i;
/** The host of an address. */
export const hostOf = (address: string) => address.includes('://') ? cleaned.exec(address)?.[1] : undefined;
/** The name of a source, which a link can make an address with a login, also without a scheme. */
export function nameIn(text: string, address = text.includes('://')): string {
  const [, host, path = ''] = (address && cleaned.exec(text)) || [];
  return !address ? text.includes('@') && /[/:]/.test(text) ? '***' : text : host ? `${host}${path}` : '***';
}
/** A source by its name and its host, because anybody can choose a name. */
export const originOf = (name: string, host: string | undefined) => host ? `${name} · ${host}` : name;
/** Who offers this chart. A registry is named with the path that a person typed: one host has the charts of many. Of a repository only the host is, because its path can hold what is not to be shown. `hub`: the host of the publisher of a chart of Artifact Hub, once it is known. */
export function placeOf({ source, repository, reference: text }: Choice, repositories: readonly { readonly name: string; readonly label: string; readonly address: string }[], hub?: string): string | undefined {
  if (source === 'oci') return /^oci:\/\/([^\s@?#]+)\/[^/?#]*$/.exec(text)?.[1];
  if (source === 'hub') return originOf(nameIn(repository), hub);
  const own = source === 'repository' ? repositories.find(({ name }) => name === repository) : undefined;
  return own ? originOf(own.label, hostOf(own.address)) : source === 'repository' && repository ? nameIn(repository) : undefined;
}
/** Why nothing can be planned with this choice yet. */
export function lacking({ source, repository, chart, version, reference: text, tag, digest }: Choice): string | undefined {
  if (source === 'release') return undefined;
  if (source === 'oci') return referenceFault(text) ?? versionFault(tag) ?? digestFault(digest);
  // An index can list a version that is not written as others are. A range is never one.
  return !repository ? 'Choose a repository' : !chart ? 'Choose a chart' : !version ? 'Choose a version' : /^v?\d[0-9A-Za-z.+-]*$/.test(version) && !/\.x\b/i.test(version) ? undefined : versionFault(version);
}
