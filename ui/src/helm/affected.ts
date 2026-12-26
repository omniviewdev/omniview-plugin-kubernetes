import { count, each, members, sentence, textOf, texts } from './fields';
import { isEffect, isReason, type Affected, type Touched } from './views/affecting';
import { denied, idOf, known, unknown, type Known } from './views/facts';

/** An object of the answer. The plan names its own by the id of its manifest. */
function touched(field: unknown): Touched | undefined {
  const fields = members(field), kind = textOf(fields?.kind), name = textOf(fields?.name);
  if (!fields || !kind || !name) return undefined;
  const [version = '', group = ''] = (textOf(fields.apiVersion) ?? '').split('/').reverse(), ref = { group, version, kind, name, namespace: textOf(fields.namespace) };
  return { id: textOf(fields.id) ?? `other:${idOf(ref)}`, ref, of: textOf(fields.claimedBy) };
}

/** What a plan touches, as the backend found it. This adds no judgment of its own. */
export function affectedIn(body: unknown, plan: string): Known<Affected> | undefined {
  const fields = members(body), totals = members(fields?.totals);
  if (!fields || fields.plan !== plan || !totals) return undefined;
  return known({
    effects: each(fields.effects, item => {
      const { kind } = item, object = touched(item.object), field = textOf(item.field);
      return object && field && isEffect(kind) ? {
        kind, object, by: texts(item.by), count: count(item.count), field, named: item.named === true, unsure: item.unsure === true, down: typeof item.down === 'number' ? item.down : undefined,
        replicas: typeof item.to === 'number' ? { from: count(item.from), to: item.to } : undefined, range: typeof item.most === 'number' ? { least: count(item.least), most: item.most } : undefined,
      } : undefined;
    }),
    followers: each(fields.followers, item => { const object = touched(item.object), of = textOf(item.of), field = textOf(item.field); return object && of && field ? { object, of, field } : undefined; }),
    totals: Object.fromEntries(Object.entries(totals).flatMap(([kind, total]) => isEffect(kind) ? [[kind, count(total)]] : [])),
    more: count(fields.moreEffects) + count(fields.moreFollowers),
    unread: each(fields.unread, item => {
      const kind = textOf(item.kind), namespace = textOf(item.namespace) ?? '';
      return kind ? { kind, namespace, why: item.state === 'denied' ? denied(textOf(item.needs) ?? 'read access to it') : unknown(sentence(textOf(item.reason) ?? 'Not read')) } : undefined;
    }),
    unreadObjects: texts(fields.unreadObjects), beyond: fields.beyond === true, moreNotJudged: count(fields.moreNotJudged),
    notJudged: each(fields.notJudged, item => { const id = textOf(item.id), why = item.why; return id ? { id, why: isReason(why) ? why : 'rule', field: textOf(item.field), more: count(item.more) } : undefined; }),
  });
}
