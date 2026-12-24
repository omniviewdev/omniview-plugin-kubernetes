import checkout from './checkout.json';

// An answer that no release of the test cluster gives at once: every way in which an object of a manifest can fail to be there for the reader.
// It is the real answer of checkout with other objects, so its shape is the backend's own.

const at = checkout.live.at;
const extra = [
  { apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout', name: 'checkout', namespace: '' },
  { apiVersion: 'batch/v1', kind: 'Job', name: 'checkout-seed', namespace: '' },
  { apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', name: 'checkout', namespace: '' },
  { apiVersion: 'v1', kind: 'Secret', name: 'checkout-keys', namespace: '' },
  { apiVersion: 'v1', kind: 'PersistentVolumeClaim', name: 'checkout-data', namespace: '' },
];
const live = (id: string, more: Record<string, unknown>) => {
  const [, kind, , name] = id.split('/');
  return { id, kind, name, namespace: 'shop', at, ...more };
};
const observed = { state: 'observed', created: '2026-12-23T19:01:08Z', deleting: false, owner: 'release' };
export default {
  detail: { ...checkout.detail, objects: [...checkout.detail.objects, ...extra] },
  live: {
    ...checkout.live,
    health: { state: 'denied', needs: 'get deployments.apps/checkout in shop', unobserved: ['apps/Deployment//checkout'] },
    notJudged: ['argoproj.io/Rollout//checkout'],
    objects: [
      live('/ConfigMap//checkout-cfg', { state: 'absent' }),
      live('apps/Deployment//checkout', { state: 'denied', needs: 'get deployments.apps/checkout in shop' }),
      live('/Service//checkout', { ...observed, owner: 'unmarked' }),
      live('argoproj.io/Rollout//checkout', { state: 'notServed', reason: 'The cluster does not serve argoproj.io/v1alpha1 Rollout.' }),
      live('batch/Job//checkout-seed', { state: 'absent', reason: 'It may have finished: Kubernetes removes this Job some time after that.' }),
      live('networking.k8s.io/Ingress//checkout', { state: 'unknown', reason: 'The cluster did not answer in time.' }),
      live('/Secret//checkout-keys', { ...observed, deleting: true }),
      live('/PersistentVolumeClaim//checkout-data', { ...observed, owner: 'other', claimedBy: 'shop/storefront' }),
    ],
  },
  compare: checkout.compare.map(answer => ({
    ...answer, withheld: 'Part of this record could not be judged, so no value of it is told.', values: { state: 'unknown', reason: 'The values of revision 1 could not be read.' },
    manifest: { ...answer.manifest, value: { ...answer.manifest.value, objects: answer.manifest.value.objects.map(object => ({ ...object, moreFields: 12, fields: object.fields.map(({ path, change }) => ({ path, change, hidden: true })) })) } },
  })),
  manifests: [],
};
