<p align="center">
  <img src="assets/icon.svg" width="96" alt="" />
</p>

<h1 align="center">Kubernetes for Omniview</h1>

<p align="center">
  Browse, edit and operate Kubernetes clusters without leaving Omniview.
</p>

![The cluster explorer](docs/images/cluster-explorer-parity/after-overview-matched-mock-dark-1440.png)

## Features

- Live tables for built-in and custom resources
- Forms and YAML, checked against the cluster's own schemas
- Shells in containers and on nodes, and debug containers for images without a shell
- Log streaming, port forwarding and Helm releases
- A dashboard with capacity, events and a [Polaris](https://polaris.docs.fairwinds.com) best-practice audit
- Metrics from metrics-server and Prometheus

[Features](docs/features.md) describes each one in detail.

## Install

In Omniview, open the plugin browser and install **Kubernetes**, or see it on the
[marketplace](https://mkt.omniview.dev/plugins/kubernetes). The listing shows the version of Omniview that each release needs.

Clusters in `~/.kube/config` are found automatically. [Configuration](docs/configuration.md) covers other kubeconfig files,
debug templates and Prometheus.

## Develop

You need the Go version in `go.mod`, and the Node.js and pnpm versions in [Prerequisites](docs/development.md#prerequisites).

```sh
make build                                  # backend and UI
GOWORK=off GOFLAGS= go test ./... -count=1  # backend tests
cd ui && pnpm lint && pnpm test             # UI checks
```

To run it inside Omniview, see [Isolated workspace development](docs/development.md#isolated-workspace-development).

## Documentation

| | |
| --- | --- |
| [Features](docs/features.md) | Every view and action, and the supported resources |
| [Configuration](docs/configuration.md) | Clusters, debug templates and metrics |
| [Cluster explorer](docs/cluster-explorer.md) | Search syntax, folders and saved lenses |
| [Creating and editing resources](docs/editing-resources.md) | How forms, YAML and requests behave |
| [Native metrics](docs/native-metrics.md) | Metric sources, units and limits |
| [Diagnostics](docs/diagnostics.md) and [profiling](docs/profiling.md) | Finding out why something is slow or failing |
| [Development](docs/development.md) | Building, testing and local clusters |
| [Architecture](docs/architecture.md) | Contracts with the Omniview host and SDK |
| [Table performance](docs/table-performance.md) | Design and measurements |
| [Releasing](docs/releasing.md) | Publishing a version |

[MARKETPLACE.md](MARKETPLACE.md) is the overview on the marketplace listing. Update the listing when it changes.

## License

Apache-2.0. Kubernetes is a trademark of The Linux Foundation.
