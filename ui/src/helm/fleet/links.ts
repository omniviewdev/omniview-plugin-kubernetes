import type { LinkedAddress, LinkTarget, PageLinkTarget } from '@omniviewdev/kit';

import { PROVIDER } from '../host';
import { RELEASE_TYPE, UPGRADE_PAGE } from '../releases';
import type { Choice } from '../views/choice';
import type { Params, ReleaseName } from '../views/facts';

// A page of all clusters is read in no connection, and the host opens another page of the plugin from there in none either. Only a link to a resource names the connection that its page is read in.
// The host asks the plugin which page shows the address (`palette.resourceTarget`), so the review of an upgrade has an address of its own beside that of the release.

/** One version of a chart in one source: `repo:<name>` or `oci:<host>/<path>`. */
export type ChartRef = { readonly source: string; readonly name: string; readonly version: string };

const REVIEW = 'helm:upgrade-review';
const at = (plugin: string, connection: string, type: string, name: string, scope: Readonly<Record<string, string>>): LinkTarget =>
  ({ resource: { plugin, connection, reference: { address: { provider: PROVIDER, type, scope: Object.entries(scope).map(([dimension, value]) => ({ dimension, value })), id: name } } } });

/** The page of a release in its own cluster. */
export const releaseIn = (plugin: string, connection: string, { namespace, name }: ReleaseName) => at(plugin, connection, RELEASE_TYPE, name, { namespace });
/** The review of an upgrade of a release in its own cluster, with the chart filled in. */
export const reviewIn = (plugin: string, connection: string, { namespace, name }: ReleaseName, chart: ChartRef) =>
  at(plugin, connection, REVIEW, name, { namespace, source: chart.source, chart: chart.name, version: chart.version });

/** The page of the address of a review. Undefined: it is the address of something else. */
export function reviewTarget({ type, id, scope }: Pick<LinkedAddress, 'type' | 'id' | 'scope'>): PageLinkTarget | undefined {
  if (type !== REVIEW || !id) return undefined;
  const params = Object.fromEntries(scope.map(({ dimension, value }) => [dimension, value]));
  const { namespace, source, chart, version } = params;
  return namespace && source && chart && version && scope.length === 4 ? { page: UPGRADE_PAGE, params: { namespace, name: id, source, chart, version } } : undefined;
}

/** What the parameters of a review choose at first. Nothing, when they name no whole chart. */
export function chartIn({ source, chart, version }: Params): Partial<Choice> {
  if (!source || !chart || !version) return {};
  const [, kind, place] = /^(repo|oci):(.+)$/.exec(source) ?? [];
  return kind === 'repo' ? { source: 'repository', repository: place, chart, version } : kind === 'oci' ? { source: 'oci', reference: `oci://${place}/${chart}`, tag: version } : {};
}
