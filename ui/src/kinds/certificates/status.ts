import { member, objects, text } from '../object';

/** Whose certificate request it is: the cluster's own, or cert-manager's. */
export type RequestKind = 'CertificateSigningRequest' | 'CertificateRequest';

/** Where a request stands, as kubectl says it of its conditions: a decision is made once, and a signer issues only what was approved. */
export function requestState(body: unknown): 'Pending' | 'Approved' | 'Issued' | 'Denied' | 'Failed' {
  const status = member(body, 'status');
  const conditions = objects(member(status, 'conditions')) ?? [];
  const holds = (type: string) => conditions.some((condition) => condition.type === type && condition.status !== 'False');
  if (holds('Denied')) {
    return 'Denied';
  }

  if (holds('Failed') || holds('InvalidRequest') || conditions.some((condition) => condition.type === 'Ready' && condition.reason === 'Failed')) {
    return 'Failed';
  }

  if (text(member(status, 'certificate')) !== undefined) {
    return 'Issued';
  }

  return holds('Approved') ? 'Approved' : 'Pending';
}
