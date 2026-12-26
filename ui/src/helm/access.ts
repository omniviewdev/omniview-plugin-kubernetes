import { count, each, members, textOf, type Fields } from './fields';
import { homeOf, isUnanswered, known, whyNot, type Access, type EntryAddress, type Known, type ReleaseName, type Unanswered, type Way } from './views/facts';
import { face } from './views/words';

// Where a person reaches a release: what its Ingresses, its load balancers and its Services state. Nobody asked an address whether it answers, and nothing here says that one does.

const bracketed = (address: string) => address.includes(':') ? `[${address}]` : address;
const pointsOf = (field: unknown) => each(field, point => textOf(point.ip) ?? textOf(point.hostname));
const portOf = (port: unknown) => typeof port === 'number' && port > 0 ? port : undefined;

/** A path that is an address as it stands. An Ingress controller may take another one for a pattern. */
const plainPath = /^\/[\w\-./~%]*$/;
/** The whole addresses that an entry and the paths of its Ingress make. Without a certificate in the Ingress another part may still hold one, so the base then has no scheme. */
export const addressesOf = (base: string, paths: readonly string[]): readonly EntryAddress[] => [...new Set(paths)].map(path => {
  const address = `${base}${path === '/' ? '' : path}`;
  return { address, whole: path === '' || plainPath.test(path) };
});

type Answered = <T>(field: unknown, read: (value: Fields) => T) => Known<T>;
type Standing = Pick<Way, 'state' | 'unread'>;

export function accessOf(body: Fields, release: ReleaseName, answered: Answered): Known<Access> {
  const home = homeOf(release), gaps: Unanswered[] = [];
  let more = 0;
  const listed = (field: unknown): readonly Fields[] => {
    const fact = answered(field, value => { more += count(value.more); return each(value.items, item => item); });
    // One namespace of several can be refused.
    gaps.push(...each(members(field)?.gaps, gap => { const why = answered(gap, () => undefined); return isUnanswered(why) ? why : undefined; }));
    if (!isUnanswered(fact)) return fact.value;
    gaps.push(fact);
    return [];
  };
  // The manifest can name an object that another release has. Only the marks of the object itself say whose it is.
  const own = new Set(each(body.objects, item => item.owner === 'release' ? `${textOf(item.kind)}/${textOf(item.namespace) ?? ''}/${textOf(item.name)}` : undefined));
  const isOwn = (kind: string, item: Fields) => own.has(`${kind}/${textOf(item.namespace) ?? ''}/${textOf(item.name)}`);
  const services = listed(body.services).filter(item => isOwn('Service', item)), ingresses = listed(body.ingresses);
  // The Service of another namespace says so. In the one of the release that would be on every row.
  const said = (namespace: string, name: string) => namespace === home ? name : `${namespace}/${name}`;
  const behind = new Map(services.map(item => [`${textOf(item.namespace) ?? ''}/${textOf(item.name) ?? ''}`, { item, at: standingOf(item, answered) }]));
  const other: Standing = { unread: 'Not a Service of this release' }, dark: Standing = { unread: 'Not read' };

  const entries = new Map<string, Way>(), balancers: Way[] = [], inside: Way[] = [];
  for (const item of ingresses) {
    const namespace = textOf(item.namespace) ?? '', name = textOf(item.name) ?? '', points = pointsOf(item.points);
    more += count(item.moreRules);
    for (const rule of each(item.rules, rule => rule)) {
      const service = textOf(rule.service) ?? '', ours = behind.get(`${namespace}/${service}`);
      // Where the Ingress of somebody else leads besides is no way to this release.
      if (!ours && !isOwn('Ingress', item)) continue;
      const stated = textOf(rule.host), host = stated ?? (points[0] && bracketed(points[0])), secure = rule.secure === true;
      const port = `${portOf(rule.port) ?? textOf(rule.port) ?? ''}`, id = `ingress/${namespace}/${name}/${stated ?? ''}/${service}/${port}`;
      // Two rules can lead from one host to one place.
      const paths = count(rule.paths) + (entries.get(id)?.paths ?? (entries.has(id) ? 1 : 0));
      entries.set(id, {
        id, address: host ?? 'Any host', secure, to: service ? `${said(namespace, service)}${port && `:${port}`}` : '', paths: paths > 1 ? paths : undefined,
        ...(host && !host.startsWith('*') && service ? { entry: { namespace, name, at: { host: stated ?? '', service, port }, base: `${secure ? 'https://' : ''}${host}` } } : {}),
        ...(rule.there === false ? { state: face('error', 'No Service') } : rule.noPort === true ? noPort : ours ? ours.at(placeOf(ours.item, rule.port)) : !service ? {} : rule.there === true ? other : dark),
      });
    }
  }
  for (const item of services) {
    const namespace = textOf(item.namespace) ?? '', name = textOf(item.name) ?? '', type = textOf(item.type) ?? 'ClusterIP', points = pointsOf(item.points), ours = behind.get(`${namespace}/${name}`)!;
    // It is a name for something outside the cluster, and has neither Pods nor ports of its own.
    if (!name || type === 'ExternalName') continue;
    each(item.ports, port => port).forEach((fields, index) => {
      const port = portOf(fields.port), protocol = textOf(fields.protocol) ?? 'TCP', node = portOf(fields.nodePort);
      if (!port) return;
      const id = `${namespace}/${name}/${index}`, tail = `${port}${protocol === 'TCP' ? '' : `/${protocol}`}`, word = textOf(fields.name), standing = ours.at(index);
      if (type === 'LoadBalancer') for (const point of points) balancers.push({ id: `balancer/${id}/${point}`, address: `${bracketed(point)}:${tail}`, copies: `${bracketed(point)}:${port}`, to: `${said(namespace, name)}:${port}`, ...standing });
      inside.push({
        id: `service/${id}`, address: `${said(namespace, name)}:${tail}${word ? ` ${word}` : ''}`, copies: `${name}.${namespace}.svc:${port}`,
        to: type === 'LoadBalancer' && !points.length ? 'No address' : node && type === 'NodePort' ? `Node port ${node}` : type, ...standing,
        ...(protocol === 'TCP' && item.selects === true ? { forward: { namespace, name, port } } : {}),
      });
    });
  }
  const ways = [...entries.values(), ...balancers, ...inside];
  return !ways.length && gaps[0] ? gaps[0] : known({ ways, more, gap: gaps[0] });
}

const noPort: Standing = { state: face('error', 'No port') };
/** How many of the Pods behind a Service take requests at one of its ports, by its place in the list. */
function standingOf(item: Fields, answered: Answered): (place: number) => Standing {
  const fact = answered(item.endpoints, value => ({ ready: count(value.ready), total: count(value.ready) + count(value.notReady) }));
  if (isUnanswered(fact)) { const none = { unread: whyNot(fact) }; return () => none; }
  const { ready, total } = fact.value, lost = each(item.noPort, lacks => lacks);
  const standing = { state: total ? face(ready === total ? 'healthy' : ready ? 'attention' : 'error', `${ready}/${total}`) : face('attention', 'No Pods') };
  return place => {
    const lacks = lost.find(({ at }) => at === place), having = lacks ? count(lacks.of) - count(lacks.pods) : ready;
    // The Service names a port that some of its Pods do not have. The ready ones are looked at, and the others only where none is ready.
    return lacks && having <= 0 ? noPort : lacks && ready ? { state: face('attention', `${having}/${total}`) } : standing;
  };
}
/** The place of a port that an Ingress names by its number or its name. It speaks TCP. */
const placeOf = (service: Fields, port: unknown) => each(service.ports, item => item).findIndex(item => (textOf(item.protocol) ?? 'TCP') === 'TCP' && (item.port === port || item.name === port));
