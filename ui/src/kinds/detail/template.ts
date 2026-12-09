import type { HostRecord } from '@omniviewdev/runtime/ui/v1';

import type { TemplateSubject } from '../../podspec/subject';
import { bodyOf, isObject, type Json } from '../object';

import { detailMeta, selectorOf, strings, templateSpecOf } from './object';

// What a workload says of the Pods it makes, as the Containers tab reads it (`KindDetail.podTemplate`): the template of its spec, the labels and annotations its Pods are made with, the namespace they are made in, the selector its controller finds them by, and the key of its visual. Every workload
// keeps the template in `spec.template`, and a CronJob keeps it one level down, in the spec of the Jobs it makes (`spec.jobTemplate.spec.template`).

/** Where the object that holds `template` is: the workload's own `spec`, or for a CronJob the `spec` of its `jobTemplate`. */
export type TemplateIn = 'spec' | 'jobTemplate';

const NOTHING: Json = {};

function subjectOf(host: HostRecord, where: TemplateIn): TemplateSubject {
  const body = bodyOf(host);
  const { metadata, spec } = isObject(body) ? body : NOTHING;
  const job = isObject(spec) && isObject(spec.jobTemplate) ? spec.jobTemplate.spec : undefined;
  const owner = where === 'jobTemplate' ? job : spec;
  const template = isObject(owner) && isObject(owner.template) ? owner.template : NOTHING;
  const made = isObject(template.metadata) ? template.metadata : NOTHING;
  return {
    mode: 'template',
    spec: templateSpecOf(owner),
    labels: strings(made.labels),
    annotations: strings(made.annotations),
    namespace: detailMeta(metadata).namespace,
    addressKey: host.addressKey,
    selector: selectorOf(isObject(owner) ? owner.selector : undefined),
  };
}

/**
 * The reader of the Pod template of a kind: a function of the record, run once for each record OBJECT and never in render (the source view keeps every unchanged record as the same object, so a live update reads only what changed, and a page
 * that renders again reads nothing again, as an overview is: `overviewModel`). A body that is not a workload gives an empty template, never an error.
 */
export function templateReader(where: TemplateIn = 'spec'): (host: HostRecord) => TemplateSubject {
  const read = new WeakMap<HostRecord, TemplateSubject>();
  return (host) => {
    let subject = read.get(host);
    if (subject === undefined) {
      subject = subjectOf(host, where);
      read.set(host, subject);
    }

    return subject;
  };
}
