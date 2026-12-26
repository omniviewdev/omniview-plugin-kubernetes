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
/** A name for a release of this chart: the one of the chart, as far as Helm takes it. */
export const proposedName = ({ source, chart, reference: text }: Choice) => (source === 'oci' ? text.split('/').at(-1) ?? '' : chart).toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 53).replace(/^-+|-+$/g, '');
/** Who offers this chart: the repository by its name, or the host of the registry. A path can hold what is not to be shown. */
export const placeOf = ({ source, repository, reference: text }: Choice) => source === 'oci' ? /^oci:\/\/([^\s/@]+)\//.exec(text)?.[1] : source === 'repository' ? repository || undefined : undefined;
/** Why nothing can be planned with this choice yet. */
export function lacking({ source, repository, chart, version, reference: text, tag, digest }: Choice): string | undefined {
  if (source === 'release') return undefined;
  if (source === 'oci') return referenceFault(text) ?? versionFault(tag) ?? digestFault(digest);
  // An index can list a version that is not written as others are. A range is never one.
  return !repository ? 'Choose a repository' : !chart ? 'Choose a chart' : !version ? 'Choose a version' : /^v?\d[0-9A-Za-z.+-]*$/.test(version) && !/\.x\b/i.test(version) ? undefined : versionFault(version);
}
