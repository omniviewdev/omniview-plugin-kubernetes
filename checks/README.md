# Checks

## From when a check counts

A check that waits counts from when **the fault began**, never from when the host first saw it:

1. the time of the condition that says the fault, or of the field the object dates it by;
2. where no condition does, the `managedFields` time of the field whose change made the fault (`fieldSince`);
3. where something else had to end first, the end of that.

Where the object states no such time the fact has none, and the check is **unknown**, not clear and not firing. The time an object was made counts only where the fault is as old as the object.

`TestEveryCheckCountsFromWhenTheFaultBegan` holds every check to this: an old object with a fault of a moment ago is not told. A new check adds its row there and here.

| Check | Counts from |
|---|---|
| `pod.restarts` | no time: a count |
| `pod.image-pull` | `ContainersReady` (else `Ready`) turned `False` |
| `pod.container-config` | `ContainersReady` (else `Ready`) turned `False` |
| `pod.crash-loop` | the container's last end; a window of 10 minutes, not a wait |
| `pod.oom-killed` | the container's last end; a window of an hour, not a wait |
| `pod.unschedulable` | `PodScheduled` turned `False` |
| `pod.not-ready` | the later of `Ready` turning `False` and the start of a running container |
| `deployment.paused` | no time: a state |
| `pod.stuck-creating` | the later of `PodScheduled` turning `True` and the end of the last init container |
| `pod.stuck-terminating` | `deletionTimestamp`, which is when the grace time ends |
| `pod.failed` | the last `Ready` or `DisruptionTarget` change or container end, else `status.startTime`; a window of a day |
| `deployment.cannot-create-pods` | `ReplicaFailure` turned `True` |
| `deployment.rollout-stuck` | no time: the deadline has passed already |
| `statefulset.cannot-create-pods` | no wait: fewer Pods than wanted, and a `FailedCreate` event of the last hour with no `SuccessfulCreate` after it |
| `daemonset.cannot-create-pods` | the same |
| `job.failed` | no wait, as long as the Job is there; a run by hand of a CronJob: a window of a day from `Failed` |
| `cronjob.failing` | the first run `spec.schedule` had due after `lastSuccessfulTime`, or after it was made; `lastScheduleTime` where the schedule says none before it |
| `cert-manager.not-ready` | `Ready` turned `False`; when it was made, for one that never reported |
| `external-secrets.not-ready` | the same |
| `flux-helm.not-ready` | `Released` turned `False` during retries, else `Ready`; a second failed attempt is told at once |
| `flux-kustomize.not-ready` | `Ready` turned `False`; when it was made, for one that never applied; a failure that is retried is told at once |
| `flux-source.not-ready` | `FetchFailed` turned `True`, else `Ready` turned `False` |
| `node.not-ready` | `Ready` turned `False` or `Unknown` |
| `node.pressure` | the first of the pressure conditions turned `True` |
| `claim.lost` | no time: a state |
| `claim.no-volume` | the provisioner annotation was written (`managedFields`) |
| `autoscaler.cannot-scale` | the condition turned `False` |
| `namespace.stuck` | `deletionTimestamp` |
| `apiservice.unavailable` | `Available` turned `False` |
| `service.no-address` | `spec.type` was last written (`managedFields`) |
| `access.anybody` | no time: a state |
| `access.account-is-admin` | no time: a state |
| `deployment.controls-node` | no time: a state |
| `statefulset.controls-node` | no time: a state |
| `cronjob.controls-node` | no time: a state |
| `pod.controls-node` | no time: a state |
| `deployment.pod-security` | no time: a state |
| `statefulset.pod-security` | no time: a state |
| `daemonset.pod-security` | no time: a state |
| `cronjob.pod-security` | no time: a state |
| `deployment.no-memory-limit` | no time: a state |
| `statefulset.no-memory-limit` | no time: a state |
| `daemonset.no-memory-limit` | no time: a state |
| `quota.full` | no time: a state |
| `budget.blocks-drain` | `DisruptionAllowed` turned `False` |
| `autoscaler.at-limit` | the later of `ScalingLimited` turning `True` and `status.lastScaleTime` |
| `definition.old-version-stored` | no time: a state |
| `certificate.expired` | no wait: the certificate's end |
| `certificate.expires-soon` | no wait: the certificate's end |

Known limits:

- `cronjob.failing` can show for a healthy CronJob after its cluster was off (a sleeping laptop), while the first run after the gap goes: at a period under half an hour, with `startingDeadlineSeconds` (the late run is skipped), or where that run still goes when the next is due. A run that succeeds ends it.
- `statefulset.cannot-create-pods` and `daemonset.cannot-create-pods` can show for up to an hour after a refusal ended, where no Pod was made since and the set is short of one for another cause. They give no time of when it began. Kubernetes writes a limited number of refusals of one object, so a later `SuccessfulCreate` can hide one that goes on: a StatefulSet matches the two by the last digit of the Pod's name, a DaemonSet, whose names are random, by time alone.
- `autoscaler.cannot-scale` says nothing while the metrics API does not answer.
- `autoscaler.at-limit` of an autoscaler whose minimum is its maximum never scales, so it can be told as soon as it wants more, not fifteen minutes later.
- `budget.blocks-drain` also tells a budget that its owner made to let nothing go, such as an operator's budget of 1 for its one Pod. The note stays while the budget does. A budget that has allowed nothing for five minutes because Pods were down is told as soon as they are healthy again, and can flash when its workload is then deleted or scaled to zero.
- `<kind>.controls-node` does not judge DaemonSets, a Pod that has a controller other than these kinds (a Job of no CronJob, a bare ReplicaSet, an operator's own kind) or a Windows `hostProcess` container. A read-only mount of `/etc` or `/proc` is not told, though what is in `/etc` can be read; nor is a path below `/etc/kubernetes` or `/var/lib/kubelet`. A Pod that carries the labels of this plugin's node shell is left out, whoever made it and for as long as it stays.

## Reading events

- Kubernetes writes 25 warnings of one object and then one every five minutes: the newest event of a kind may be long behind what happens.
- The host lists the oldest event first.

## What causes what

A host draws one cause with its problems under it (host `docs/plugins/checks.md`).

- `node.not-ready` explains `pod.not-ready`, `pod.stuck-creating` and `pod.stuck-terminating` of the Pods that run on the Node: what a lost Node does to a Pod. It never explains by a wildcard, and never `pod.restarts`, a crash loop or an image: those were there before, or are not of the Node.
- These four give the evidence `since`. A host puts nothing under a Node whose fault began more than a minute after its own, and compares only where the Node says when.
- `causeType`, `causeName`, `causeState` name a thing that is not there: a Secret or ConfigMap a container takes (`pod.container-config`, in the kubelet's fixed words), a claim of a volume (`pod.unschedulable`), a ServiceAccount of a template (`deployment.cannot-create-pods`). Only a name the object itself names.
- A Secret or ConfigMap that only a volume takes is not named: the Pod says it in events alone.
