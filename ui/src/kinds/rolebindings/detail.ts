import type { DetailKvRow, DetailListRow } from '@omniviewdev/runtime/ui/pages/v1';

import type { Resolve } from '../definition';
import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, listOf, overviewModel, presentSections, refFact, textFact, type KindOverview } from '../detail/overview';
import { helmReleaseFact, managedByFact } from '../detail/provenance';
import { refCell } from '../display';
import { timeOf } from '../fields';
import { bodyOf, isObject, objects, text } from '../object';

import { roleRefOf, type RoleRef } from './binding';

// The page of a RoleBinding or a ClusterRoleBinding, which are one shape: the role it grants (a link) and the subjects it grants it to (a link for each ServiceAccount, which has a page; a User and a Group are names and are said as such). From the binding's
// own fields and nothing else: whether the role exists, and what it lets the subjects do, are the role's page and the backend's. A RoleBinding grants the rules of its role in its own namespace only, whichever kind of role it names, and says so.

const RBAC_GROUP = 'rbac.authorization.k8s.io';

/** The role a binding names as a fact: a link when the plugin has a page for it (`Role` in the binding's namespace, or a `ClusterRole`), the words `Kind name` otherwise. */
function roleFact(role: RoleRef | undefined, namespace: string | undefined, resolve: Resolve | undefined): DetailKvRow | undefined {
  if (role === undefined) {
    return undefined;
  }

  const words = `${role.kind} ${role.name}`;
  if (role.apiGroup === RBAC_GROUP && role.kind === 'ClusterRole') {
    return refFact('role', 'Role', { kind: role.kind, name: role.name }, { text: words, resolve });
  }

  if (role.apiGroup === RBAC_GROUP && role.kind === 'Role' && namespace !== undefined && namespace !== '') {
    return refFact('role', 'Role', { kind: role.kind, name: role.name, namespace }, { text: words, resolve });
  }

  return textFact('role', 'Role', words);
}

/** A subject as a row: a ServiceAccount is a link to the account in its namespace (the binding's when it names none); a User or a Group is its name. */
function subjectRow(subject: Readonly<Record<string, unknown>>, index: number, namespace: string | undefined, resolve: Resolve | undefined): DetailListRow | undefined {
  const kind = text(subject.kind);
  const name = text(subject.name);
  if (kind === undefined || name === undefined) {
    return undefined;
  }

  const id = `${index}-${kind}-${name}`;
  if (kind === 'ServiceAccount') {
    const home = text(subject.namespace) ?? namespace;
    return { id, title: refCell({ kind, name, ...(home === undefined ? {} : { namespace: home }) }, home === undefined ? name : `${home}/${name}`, 'No subject', resolve), detail: 'ServiceAccount' };
  }

  return { id, title: { kind: 'text', text: name }, detail: kind };
}

/** The overview of a binding. `namespaced` is whether it lives in a namespace (a RoleBinding) or in none (a ClusterRoleBinding). */
export const bindingOverview = (namespaced: boolean) =>
  overviewModel((host, resolve): KindOverview => {
    const { reference, sourceRevision } = host.record;
    const json = bodyOf(host);
    const body = isObject(json) ? json : {};
    const meta = detailMeta(body.metadata);
    const role = roleRefOf(body.roleRef);
    const subjects = objects(body.subjects);
    const rows = (subjects ?? []).flatMap((subject, index) => subjectRow(subject, index, meta.namespace, resolve) ?? []);
    const bindsNobody = isObject(json) && (subjects?.length === 0 || body.subjects === null || body.subjects === undefined);
    const grantsClusterRole = namespaced && role?.kind === 'ClusterRole';
    return {
      state: undefined,
      createdAt: timeOf(meta.creationTimestamp),
      details: facts(
        roleFact(role, meta.namespace, resolve),
        textFact(
          'scope',
          'Grants in',
          namespaced ? (meta.namespace === undefined ? undefined : `Namespace ${meta.namespace}`) : 'Every namespace and the cluster',
          grantsClusterRole ? { tip: "The ClusterRole's rules apply only in this namespace." } : {},
        ),
        // The API sends `subjects: null` for a binding that binds nobody, and may omit it: a binding with none says so, since it grants nothing to anyone.
        textFact('subjects', 'Subjects', bindsNobody ? 'None' : undefined),
        managedByFact(meta),
        helmReleaseFact(meta),
        textFact('uid', 'UID', reference.incarnation, { mono: true }),
        textFact('resourceVersion', 'Resource version', sourceRevision, { mono: true }),
      ),
      sections: presentSections(listOf('subjects', 'Subjects', rows, { priority: 20 })),
      conditions: [],
      labels: labelModels(meta.labels),
      annotations: annotationModels(meta.annotations),
    };
  });
