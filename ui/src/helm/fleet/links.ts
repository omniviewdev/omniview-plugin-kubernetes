import type { LinkedAddress, LinkTarget, PageLinkTarget } from '@omniviewdev/kit';

import { CHART_PAGE, CHARTS_PAGE } from '../charts/model';
import { PROVIDER } from '../host';
import { RELEASE_TYPE, UPGRADE_PAGE } from '../releases';
import type { Choice } from '../views/choice';
import { SOURCES_PAGE } from '../sources/facts';
import type { Params, ReleaseName } from '../views/facts';

// A page of all clusters is read in no connection, and the host opens another page of the plugin from there in none either. Only a link to a resource names the connection that its page is read in.
// The host asks the plugin which page shows the address (`palette.resourceTarget`), so the review of an upgrade has an address of its own beside that of the release.

/** One version of a chart in one source: `repo:<name>` or `oci:<host>/<path>`. */
export type ChartRef = { readonly source: string; /** Tells the address of a repository, because another one can take its name. */ readonly mark?: string | undefined; readonly digest?: string | undefined; readonly name: string; readonly version: string };

const REVIEW = 'helm:upgrade-review', CHARTS = 'helm:chart-page';
const chartPageIds: readonly string[] = [CHARTS_PAGE, CHART_PAGE, SOURCES_PAGE];
const at = (plugin: string, connection: string, type: string, name: string, scope: Readonly<Record<string, string>>): LinkTarget =>
  ({ resource: { plugin, connection, reference: { address: { provider: PROVIDER, type, scope: Object.entries(scope).map(([dimension, value]) => ({ dimension, value })), id: name } } } });

/** The page of a release in its own cluster. */
export const releaseIn = (plugin: string, connection: string, { namespace, name }: ReleaseName) => at(plugin, connection, RELEASE_TYPE, name, { namespace });
/** The review of an upgrade of a release in its own cluster, with the chart filled in. */
export const reviewIn = (plugin: string, connection: string, { namespace, name }: ReleaseName, chart: ChartRef) =>
  at(plugin, connection, REVIEW, name, { namespace, source: chart.source, chart: chart.name, version: chart.version, ...(chart.mark ? { mark: chart.mark } : {}), ...(chart.digest ? { digest: chart.digest } : {}) });

/** The page of a chart, or the catalog, read in the cluster that is named. Both are about this machine, and the host reads no page without a connection. */
export const chartPageIn = (plugin: string, connection: string, { page, params = {} }: PageLinkTarget) => at(plugin, connection, CHARTS, params.name ?? params.q ?? params.source ?? page, { page, ...params });

/** The page of the address of a review or of a chart. Undefined: it is the address of something else. */
export function reviewTarget({ type, id, scope }: Pick<LinkedAddress, 'type' | 'id' | 'scope'>): PageLinkTarget | undefined {
  if (!id || (type !== REVIEW && type !== CHARTS)) return undefined;
  const params = Object.fromEntries(scope.map(({ dimension, value }) => [dimension, value]));
  if (type === CHARTS) { const { page, ...rest } = params; return chartPageIds.includes(page) ? { page, params: rest } : undefined; }
  const { namespace, source, chart, version, mark, digest, ...rest } = params;
  return namespace && source && chart && version && Object.keys(rest).length === 0 ? { page: UPGRADE_PAGE, params: { namespace, name: id, source, chart, version, ...(mark ? { mark } : {}), ...(digest ? { digest } : {}) } } : undefined;
}

/** What the parameters of a review choose at first. Nothing, when they name no whole chart. A repository without the mark of its address is not chosen: only its name is known. */
export function chartIn({ source, mark = '', chart, version, digest = '' }: Params): Partial<Choice> {
  if (!source || !chart || !version) return {};
  const [, kind, place] = /^(repo|oci):(.+)$/.exec(source) ?? [];
  return kind === 'repo' ? { source: 'repository', repository: mark && place, mark, chart, version, digest } : kind === 'oci' ? { source: 'oci', reference: `oci://${place}/${chart}`, tag: version, digest } : {};
}
