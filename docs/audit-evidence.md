# Kubernetes audit evidence

Audit evidence is off on every connection by default. Omniview does not turn on API-server auditing. A cluster operator must supply an audit source before you connect it.

## Connect a source

1. In a readable resource's **Audit** panel, connect a source for that resource's scope. Or open **Audit logs** in connection settings and choose one resource type and one scope from the current catalog.
2. Choose **Audit file** or **API reader**. Select the existing file in the native picker. Do not paste credentials, server details, or IDs.
3. Confirm the connection and scope. Omniview checks the source before enabling audit logs. Reading evidence still needs separate approval. Disconnect the source in **Audit logs** to stop reads.

Setup needs the desktop app and an active resource connection. It does not start a connection or scan for sources. A cluster-scoped choice covers no namespace-scoped resources.

### Audit file

Choose the active **Metadata** audit log for the API server on this connection. A Kind cluster can write that log to an operator-provisioned host mount. Omniview must already have permission to open the file; do not run the app as root.

Choose a regular file without symlinks or hard links. On macOS use the real path, not aliases such as `/tmp` or `/var`. Setup checks the file and its parent without reading log entries. Appends to the same file need no new setup; a replacement file or directory does. The reader does not open old segments, discover peer servers, or merge replica coverage. It does not use Docker sockets, SSH, or node-admin privileges.

### API reader

For a reviewed single-control-plane Minikube Docker profile with Metadata audit on API-server stdout, create a **separate** audit service account. Do not use the resource connection's credential. The account needs only `get` on the exact `kube-system` mirror pod and `get` on `pods/log` for that same name. Bind a namespace `Role` with these rules only to the audit service account:

```yaml
rules:
  - apiGroups: [""]
    resources: ["pods", "pods/log"]
    resourceNames: ["kube-apiserver-example"]
    verbs: ["get"]
```

`pods/log` gives access to the served container log, not just the namespaces projected below. Grant it only to a trusted reader. The plugin checks both permissions with the source credential and filters evidence by the approved type and namespace scope. No pod list, exec, or cluster-wide role is needed.

Select an owner-only, symlink-free kubeconfig file (`0600`). Give it one cluster, one user, and one explicit current context named for the profile. Embed the CA and a short-lived static bearer token. Use a numeric loopback or private IP HTTPS endpoint without URL credentials, path, query, or fragment. The endpoint, TLS server name, and trust roots must match the active resource connection. The reader does not use environment discovery, proxies, redirects, credential exec, auth providers, impersonation, client keys, or the owner's authentication.

Setup identifies the exact `kube-apiserver-<context>` mirror pod, its running API-server container, and the selected credential file. It checks the log permission with a one-byte request and does not import the log. Omniview keeps only the path and source pins, not the token. Reconnect audit evidence after replacing or editing the file, recreating the pod, or restarting the container. The reader never falls back to a previous container.

Listing sources and loading a saved connection never open source files or audit logs.

## Read limits and coverage

A query covers a half-open interval of at most 24 hours for one resource, actor reference, or exact actor literal. It has a four-second cooperative deadline, at most four simultaneous acquisitions, 2 MiB of scan input, 4096 frame reads, 64 KiB per frame, and 100 projected rows. Use local files, not network mounts: an OS operation already blocked in the filesystem cannot be interrupted by the query context. The adapter rechecks access before returning. It provides no background read, persistent cache, file import, or stable continuation.

Both transports always report incomplete coverage: an empty result does not prove an operation did not happen. The source may hit its scan limit before reaching matching rows. Excluded rows and unidentifiable frames do not set dynamic coverage flags. Additional gaps describe attributable matching frames or the cap on matching output.

Only `audit.k8s.io/v1` Metadata events are accepted. The adapter projects source time, request stage, verb, an explicitly reported outcome, actor roles, and a scoped target. It does not return raw log lines, bodies, status messages, annotations, source paths, or URI query values. A `dryRun=All` attestation marks a preview request; even a successful non-preview receipt does not prove persistence. A named target without a matching native UID is address-only evidence.

The exercised configurations were Kind v0.30.0 / Kubernetes v1.34.0 and Minikube v1.38.0 / Kubernetes v1.31.0 with Docker on macOS. The guarded local file implementation supports Darwin and Linux; other platforms decline this source access. Other Kubernetes versions, drivers, HA Minikube, archive history, collection policy completeness, and node recovery were not qualified.
