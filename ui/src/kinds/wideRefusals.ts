// The choices of namespaces whose read of every namespace the cluster has refused to the person (`useKindRows`: a choice above `MAX_NAMESPACE_READS` is read as every namespace, which a person who may list in some namespaces and not in
// the cluster is refused). A list that is opened remembers it only while it is mounted, and reads the namespaces chosen on their own after it; a read ahead of that list reads the wide plan, so it would be refused again on every hover, a 403
// in the audit log of the cluster each time, for exactly the users who get one. Both go by the same attempt: a kind, for a choice, in a connection.

/** How many attempts are kept: the oldest is forgotten first. A choice above the cap that was refused is rare, and one that is asked again is read again. */
const MAX_REFUSALS = 64;

const refused = new Set<string>();

/** The attempt a read of a kind, for a choice of namespaces in a connection, is: what a refusal of its wide read is remembered for. `choice` is `scopeKey` of the choice. */
export function wideAttemptOf(pluginID: string, connection: string, type: string, choice: string): string {
  return JSON.stringify([pluginID, connection, type, choice]);
}

/** The cluster refused the wide read of this attempt. */
export function refuseWide(attempt: string): void {
  refused.delete(attempt);
  refused.add(attempt);
  if (refused.size > MAX_REFUSALS) {
    const [oldest] = refused;
    if (oldest !== undefined) {
      refused.delete(oldest);
    }
  }
}

/** The wide read of this attempt was given to the person: they may list in the cluster. */
export function allowWide(attempt: string): void {
  refused.delete(attempt);
}

/** Whether the cluster has refused the wide read of this attempt. */
export function wideRefused(attempt: string): boolean {
  return refused.has(attempt);
}

/** Forgets every refusal. For tests, which share this module. */
export function forgetWideRefusals(): void {
  refused.clear();
}
