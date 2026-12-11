# Credentials from the host (development switch)

A Kubernetes connection can be authenticated with a bearer token that the host stores, encrypted, and leases to the plugin, instead of the user of its kubeconfig. This page covers what the plugin does with a leased token, how to switch the feature on in a development host, and how to try it against a kind cluster.

**It is off by default and has no user-facing switch yet.** Turning it on is a development step of the process environment (below). Nothing in the app's settings turns it on.

Steps are marked **verified** when they were executed while writing this page, and **needs a running host** when they depend on the desktop app and were checked against the source only.

## The switch

`OMNIVIEW_KUBERNETES_CREDENTIALS=1` turns it on. Any other value, or none, leaves it off. The plugin reads it once, when its process starts.

It is an environment variable and not a plugin setting because the plugin has to say what it declares before it can read a setting: the host binds a plugin's credential declarations when it launches the process and hydrates the plugin's settings afterwards, and the SDK does not let declarations change once the plugin serves.

**How the variable reaches the plugin (checked against the host source).** The development CLI gives the supervisor, and the supervisor gives the host, the environment of the CLI process that starts the workspace (`internal/devworkspace`: `workspaceEnvironment`, the supervisor's host environment). The host gives each plugin process its own environment, less its telemetry variables (`backend/pkg/plugin/loader.go`). So set the variable on the command that (re)starts the workspace:

```bash
OMNIVIEW_KUBERNETES_CREDENTIALS=1 "$DEV" workspace up --workspace /absolute/path/to/workspace --mode browser
# or, for a running workspace, with the variable on this command too:
OMNIVIEW_KUBERNETES_CREDENTIALS=1 "$DEV" workspace restart --workspace /absolute/path/to/workspace
```

(`task dev` runs `workspace up`; an exported variable reaches it.) Installing or restarting only the plugin does not change the switch: the plugin inherits the environment the running host was started with.

### What the plugin declares

| Switch | Declared to the host |
| --- | --- |
| on | One slot, `access`, that takes the canonical bearer type (`core.bearer/v1`) and no other. |
| off | One type with no field (`<plugin id>.placeholder/v1`) and no slot. The SDK refuses a credential capability that declares nothing, and the manifest declares the capability, so this is the smallest thing it accepts. The host lists the type for a user to enter, but no slot takes it and the host reads no bindings and attaches no source for a plugin without a slot. |

With the switch off the plugin starts every connection as it did before this feature. The one difference a host can see is the capability negotiation and the placeholder type.

## What a bound connection does

- A connection that is bound to a credential starts with one `Get` of the lease and one `Watch`. The token is held in memory only and wiped when it is replaced, withdrawn or the connection stops.
- The host is told where the token is sent. The start reports the origin of the server that its clients send their requests to (`scheme://host:port`, in the one form the SDK admits: scheme and host in lower case, the port always written) with the `Get` and the `Watch` it opens with. The kubeconfig is read once for a bound start: the origin is taken from the very configuration that the clients are then built from, so a file that is rewritten between the report and the build cannot send the token anywhere else than the host was told. A host that holds the connection to the server its credential was approved for compares it, and refuses a connection whose context was pointed at another server: the start fails as forbidden, the host says why, and nothing is sent to either server. A server that cannot be an origin (a socket, or an address with a path, a user name or a query) fails the bound start with a fixed sentence before any credential is leased. A connection that is bound to nothing is not asked for its server.
- Every request carries `Authorization: Bearer <token>` over TLS, and nothing of the kubeconfig's user: the user is not read, so a client certificate, an exec plugin, an auth provider, impersonation, a token, a token file or a username and password in the file is never used. The address of the cluster, its certificate authority and its server name still come from the kubeconfig. A cluster that is not served over TLS is refused, and so is one whose kubeconfig skips the verification of its certificate (`insecure-skip-tls-verify`): the plugin does not send a token in the clear, and not to a server that cannot be told from any other.
- A bound connection uses no proxy, and a cluster that would be reached through one does not start, with a fixed sentence that names neither the proxy nor the cluster: the `proxy-url` of the cluster in the kubeconfig, or a proxy that the environment names for the server (`HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`, in either case, as the default transport of client-go reads them; the environment never proxies `localhost` or a loopback address, so a kind cluster is not affected). The proxy is not part of what the host is told: a proxy named by the file, with a certificate authority of its own, would read what the clients send to the server that the host approved. Set `NO_PROXY` to the cluster's host to start a bound connection to a cluster that the environment would proxy.
- What the kubeconfig can still change of a bound connection is who the clients trust to be the server, and not where they dial: the address is the one that the host is told. The certificate authority and the `tls-server-name` of the cluster are checked in the TLS handshake against the server that the clients dialled. A file that names another authority or another name makes the clients refuse the real server's certificate, and they send nothing, unless something between the machine and that server presents a certificate that the other authority vouches for under that name, which someone who can only edit the file cannot arrange. The origin that the host holds the credential to is an origin, and it is not a trust anchor. The user's `exec`, `auth-provider`, token, token file, client certificate and impersonation sections are not read at all.
- A client certificate in the file would win over the token (the API server authenticates the certificate first), which is why the file's user is dropped, not added to. On a kind cluster, `kubectl --token=<service account token> auth whoami` with the kubeconfig's certificate answers `kubernetes-admin`.
- A rotation of the credential is served without a restart. A withdrawn, expired or revoked credential, or one the host marks as needing the user, drops the token; the requests then fail with `UNAUTHORIZED` and nothing is sent to the cluster.
- A token the cluster rejects with 401 on two requests in a row is reported to the host once (a 2xx answer in between starts the count again). The host marks the credential as needing the user and the plugin drops the token. A 403 is not a rejection of the token.
- A connection that is not bound to anything starts as before, with the identity of its kubeconfig.

### What ends when the credential is dropped

A drop ends what was opened under the credential, before it returns, so that nothing keeps acting as an identity the host has withdrawn:

| Opened with the leased token | How it ends |
| --- | --- |
| informer watches, log follows, any response that is still being read | the plugin closes the body of the response: an HTTP/2 stream is reset and an HTTP/1 connection is closed, and the read that waits returns |
| attested pod shells, node shells, the pod exec action | an upgraded connection (WebSocket, or SPDY on the fallback) belongs to its executor, which the transport does not hand back; these sessions are opened with the context that `ClientSet.StreamContext` returns, which ends with the credential, and the executor closes the connection when its context ends |

A request that was on its way when the credential was dropped is not served. What happens next is the same as for any request: it is refused, and nothing is sent.

**A rotation does not end them.** When the host serves a new revision of the credential, a stream that was opened with the old token goes on until it ends of itself: an informer watch ends at the server's timeout (minutes), and a shell, an exec or a log follow ends when the user closes it. That is the bound of a rotation. Only a drop (withdrawn, expired, revoked, needs the user) ends them.

### Operations that run as the kubeconfig's identity

Pod terminals that attach or exec through the file, native terminals (kubectl), port forwards and metrics queries build clients of their own from the kubeconfig file. For a bound connection they are refused (`UNSUPPORTED`). The rule is stated once, at `credentials.Registry`:

- With the switch on, an operation may run as the file's identity only for a connection that the registry holds as started, bound to nothing, in its current generation, **at the moment it asks**, and it asks again every time it uses what it kept: a metrics client cache, a Prometheus tunnel (`utils.AdmitFileIdentity`) and each search for the pod and each tunnel that a workload port-forward makes when it reconnects. It decides at use, not when it builds.
- A connection the registry does not hold that way is refused, whatever the reason (not started, being stopped, between two generations, a start that a newer one replaced): the file's identity is never the default.
- The generations of a connection are numbered as they begin, and the numbers only grow, so an older start that ends late can neither register itself over a newer one nor clear its entry. What a side path builds from the file carries its generation's number and is not used under another: the cache drops it and builds again (or refuses, if the connection is bound).
- With the switch off nothing is asked and nothing changes.

### What ends when the connection stops signing in as its kubeconfig

A session that is opened as the file's identity goes on after the call that opened it returns, so asking at use is not enough: it has to end when the connection stops signing in that way. The identity of a connection changes when a start of it finds a credential bound to it. A restart that signs in as the file again, and a rotation of the credential, are not changes: nothing ends. (Going from a credential to nothing, or to another credential, changes it too; a session that was opened with a leased token ends with the generation it was opened in, above, and no session of the file's identity exists while a connection is bound.)

This is the default for side paths that sign in with the connection's kubeconfig. They use `utils.KubeClientsFromContext`, and what it returns is tied to the identity of the connection by the one thing that everything it sends goes through:

- **Every request asks again, with one atomic read.** The identity of a connection is numbered in eras. An era ends when a start finds a credential bound to the connection, and only then: a restart that signs in as the file again, and a rotation, are the same era. A request is sent only if the era the clients were built in still holds (the connection is started, bound to nothing, and no credential has been bound since). An operation of several requests (a paginated list, a sweep of namespaces, a poll, the search and the tunnel of a reconnect) stops with `UNAVAILABLE` at the first request after the change; one that spans an unbound restart goes on.
- **A watch or a log follow ends with the session.** The response of a request that streams is read in a session of the connection, and is closed when the connection stops signing in as the file.
- **An upgraded stream needs a tied context.** An exec, attach or port-forward stream belongs to its executor and ends only with the context it was given. The plugin opens one only through `utils.NewTerminalExecutor` and `utils.NewPortForwarder`, which refuse (`UNAVAILABLE`) a context that is not tied to the identity of the connection. A tied context is made by what ends it, and is cancelled with it whatever its parent is: the registry's session (`FileIdentitySession`, and the scope of a generation that is bound to no credential) ends with the era of the file's identity, and the scope of a generation that is bound (`ClientSet.StreamContext`) ends with its credential. The transports check what they carry: the file's transport accepts only a session of its own connection in its own era, and the bearer only the scope of its own credential, however client-go announces the upgrade (SPDY adds its `Upgrade` header below the wrappers of a configuration, so what a wrapper sees is the header that names the streaming protocols).

`pkg/utils/side_path_guard_test.go` reads every non-test file of the plugin and decides by use: it fails on a constructor of a client, configuration, transport, executor, dialer or getter from the client-go, cli-runtime, kubectl and metrics packages (typed clientsets included) and from Helm's `kube` and `cli`, and on a read of the credential or transport of a configuration (`BearerToken`, `Transport`, ...), that is not in its list with the reason it is tied. A reference to a type is not a use. Without type information it cannot see a client that is built from a package outside those prefixes, or a plain `net/http` request that carries a token it got another way; that is its stated limit.

The [API audit reader](audit-evidence.md#api-reader) is not a use of the connection's kubeconfig identity. It uses the separate read-only credential file selected during audit setup. It checks that the selected API endpoint and TLS trust match the active connection, but it does not send requests with the connection's credentials or client. Its bounded pod and log requests still end with the owner's generation or credential lease. The guard permits only the TLS transport inspection and rejection of kubeconfig auth providers in this adapter; it does not exempt the adapter from the client or stream rules.

Every session that is opened as the file's identity takes its context from the registry (`FileIdentitySession`), and the registry cancels all of them for a connection, before the start that found the credential goes on, whether or not that start then succeeds:

| Opened as the file's identity | How it ends |
| --- | --- |
| pod terminals (attach, exec) | the session's context ends and the executor closes its connection; the host is told that the terminal is over, as a final end (not retryable) that says the credential changed and a new terminal is to be opened |
| pod and workload port forwards | the same: the tunnel is closed and the local port stops listening; a workload forward does not look for its pod again, and no tunnel opens |
| the tunnel of a Prometheus query | the same: it is closed when the credential is bound, and does not wait for its idle time |
| a metrics client that was cached | not ended: it is dropped at the next use, which asks again |

A request that is already in flight when the identity changes completes on the identity it was sent with. The decision is per request and not per operation: a metric query, a paginated list or a poll that began before the change sends no further request as the file after it.

**Known limit: native terminals.** A native terminal (kubectl) runs in the host, in the user's own terminal application and with the kubeconfig of the connection: the plugin only plans the command, and neither the host nor the SDK keeps a handle on the process that the plugin could end. A new native terminal of a bound connection is refused, but one that was opened before the credential was bound goes on as the kubeconfig's identity until the user closes it. Ending it needs a host capability: a handle that lets a plugin end a host-run session that it started (a process or window the host keeps for the plugin's plan), so that the plugin could end the native terminals of a connection when the identity changes.

**Known limit: a cluster that is not verified.** A connection to a cluster whose kubeconfig skips the verification of its certificate is refused when the clients are built, which is after the plugin has had the lease. The token stays in memory only, is wiped with the start that fails, and is not sent.

## Try it against a kind cluster

1. **A cluster (verified).** From this repository, with docker, kind and kubectl installed. The kubeconfig is `.local/kubeconfig`, the context `kind-omniview-test`, and the user is cluster-admin by client certificate.

   ```bash
   make cluster
   export KUBECONFIG="$PWD/.local/kubeconfig"
   ```

2. **A token that is not the kubeconfig's identity (verified on a kind cluster).** A read-only service account:

   ```bash
   kubectl create serviceaccount omniview-reader -n default
   kubectl create clusterrolebinding omniview-reader --clusterrole=view --serviceaccount=default:omniview-reader
   TOKEN="$(kubectl create token omniview-reader -n default --duration=1h)"
   ```

3. **The development CLI (checked against the host's Taskfile).** In the host checkout:

   ```bash
   DEV="$(task --silent dev:cli:build)"
   ```

4. **Start the workspace with the switch on (needs a running host).** See [The switch](#the-switch). Add the kind kubeconfig to the plugin's `kubeconfigs` setting (a change to it needs the plugin restarted, which `make install` does) and link this checkout:

   ```bash
   "$DEV" settings set --workspace "$W" --scope plugin --plugin kubernetes --id kubeconfigs --value "[\"$PWD/.local/kubeconfig\"]"
   OMNIVIEW_WORKSPACE_FILE="$W" OMNIVIEW_STATE_DIR="$STATE" OMNIVIEW_DEV_CLI="$DEV" make install
   ```

5. **The Wails calls (needs a running host; the method IDs are read from the generated bindings, as the host's end-to-end fixtures do, and that lookup is verified against the bindings).** A browser-mode host serves the runtime at `POST /wails/runtime`. `HOST` is the host checkout, and `HOST_URL` is the browser endpoint in `instance.endpoints` of `"$DEV" instance inspect --workspace "$W" --json`.

   ```bash
   BINDINGS="$HOST/packages/omniviewdev-runtime/src/bindings/github.com/omniviewdev/omniview/backend/pkg/plugin"
   id() { sed -n "/export function $2(/,/ByID(/s/.*ByID(\([0-9]*\).*/\1/p" "$BINDINGS/$1"; }
   call() { curl -fsS "$HOST_URL/wails/runtime" -H 'x-wails-client-id: dev' -H 'content-type: application/json' \
     -d "{\"object\":0,\"method\":0,\"args\":{\"call-id\":\"dev-$$\",\"methodID\":$(id "$1" "$2"),\"args\":$3}}"; }

   call credentialservice.ts GetCredentialStoreStatus '[]'          # "usable": true
   call credentialservice.ts GetCredentialDeclarations '["kubernetes"]'   # the slot "access" and the types it takes
   call credentialservice.ts CreateCredential "[\"kubernetes\",{\"type\":\"core.bearer/v1\",\"label\":\"kind reader\",\"material\":{\"token\":\"$TOKEN\"}}]"
   call resource/servicewrapper.ts ListConnections '["kubernetes"]'  # the "id" of the kind connection
   call credentialservice.ts SetCredentialBinding '["kubernetes","<connection id>","access","<credential id>","now"]'
   ```

   `"now"` restarts a running connection, which then starts bound. `"next-start"` leaves it running as it is.

6. **See it.** In the app, open the kind connection and list namespaces. Delete one: the read-only account is refused, where the kubeconfig's own identity would have been allowed. The credential is never shown by any call.

7. **Rotate, withdraw (needs a running host).**

   ```bash
   call credentialservice.ts ReplaceCredentialMaterial '["kubernetes","<credential id>",{"token":"<another token>"}]'   # served without a restart
   call credentialservice.ts ClearCredentialBinding '["kubernetes","<connection id>","access","now"]'                  # starts again with the kubeconfig's identity
   ```

The plugin side of every step above, against a scripted host, runs without a host: `go test ./pkg/plugin/credentials ./pkg/plugin/resource -run 'Bound|Credential'`.
