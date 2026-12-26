import type { LinkedAddress, LinkTarget, PageLinkTarget } from '@omniviewdev/kit';

import { PROVIDER } from '../host';
import { copyTitle } from '../copying';
import { COPY_PAGE, INSTALL_PAGE, RELEASE_TYPE, UPGRADE_PAGE } from '../releases';
import type { Choice } from '../views/choice';
import type { Params, ReleaseName } from '../views/facts';

// A page of all clusters is read in no connection, and the host opens another page of the plugin from there in none either. Only a link to a resource names the connection that its page is read in.
// The host asks the plugin which page shows the address (`palette.resourceTarget`), so the review of an upgrade has an address of its own beside that of the release, and so has an install.

/** One version of a chart in one source: `repo:<name>` or `oci:<host>/<path>`. */
export type ChartRef = { readonly source: string; /** Tells the address of a repository, because another one can take its name. */ readonly mark?: string | undefined; readonly digest?: string | undefined; readonly name: string; readonly version: string };

const REVIEW = 'helm:upgrade-review', INSTALL = 'helm:install-review';
const installParams: readonly string[] = ['reference', 'repository', 'hub', 'mark', 'chart', 'version', 'digest', 'fromCluster', 'fromNamespace', 'fromName', 'ran'];
const at = (plugin: string, connection: string, type: string, name: string, scope: Readonly<Record<string, string>>): LinkTarget =>
  ({ resource: { plugin, connection, reference: { address: { provider: PROVIDER, type, scope: Object.entries(scope).map(([dimension, value]) => ({ dimension, value })), id: name } } } });

/** The page of a release in its own cluster. */
export const releaseIn = (plugin: string, connection: string, { namespace, name }: ReleaseName) => at(plugin, connection, RELEASE_TYPE, name, { namespace });
/** The review of an upgrade of a release in its own cluster, with the chart filled in. */
export const reviewIn = (plugin: string, connection: string, { namespace, name }: ReleaseName, chart: ChartRef) =>
  at(plugin, connection, REVIEW, name, { namespace, source: chart.source, chart: chart.name, version: chart.version, ...(chart.mark ? { mark: chart.mark } : {}), ...(chart.digest ? { digest: chart.digest } : {}) });

/** An install in the cluster that is named, with the chart filled in (`installTarget`). */
export const installIn = (plugin: string, connection: string, name: string, params: Readonly<Record<string, string>>) => at(plugin, connection, INSTALL, name, params);

/** The page of the address of a review or of an install. Undefined: it is the address of something else. */
export function reviewTarget({ type, id, scope }: Pick<LinkedAddress, 'type' | 'id' | 'scope'>): PageLinkTarget | undefined {
  if (!id || (type !== REVIEW && type !== INSTALL)) return undefined;
  const params = Object.fromEntries(scope.map(({ dimension, value }) => [dimension, value]));
  if (type === INSTALL) return !Object.keys(params).every(key => installParams.includes(key)) ? undefined : params.fromName ? { page: COPY_PAGE, params: { ...params, copy: copyTitle(params.fromName) } } : { page: INSTALL_PAGE, params };
  const { namespace, source, chart, version, mark, digest, ...rest } = params;
  return namespace && source && chart && version && Object.keys(rest).length === 0 ? { page: UPGRADE_PAGE, params: { namespace, name: id, source, chart, version, ...(mark ? { mark } : {}), ...(digest ? { digest } : {}) } } : undefined;
}

/** What the parameters of a review choose at first. Nothing, when they name no whole chart. A repository without the mark of its address is not chosen: only its name is known. */
export function chartIn({ source, mark = '', chart, version, digest = '' }: Params): Partial<Choice> {
  if (!source || !chart || !version) return {};
  const [, kind, place] = /^(repo|oci):(.+)$/.exec(source) ?? [];
  return kind === 'repo' ? { source: 'repository', repository: mark && place, mark, chart, version, digest } : kind === 'oci' ? { source: 'oci', reference: `oci://${place}/${chart}`, tag: version, digest } : {};
}
