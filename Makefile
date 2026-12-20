.PHONY: build build-ui update lint telemetry-lint telemetry-lint-baseline canary install package

# Every Go subprocess uses this module, never an enclosing go.work or GOFLAGS.
override export GOWORK := off
override export GOFLAGS :=
export OMNIVIEW_DEV_CLI

# Extract version from git tag
VERSION := $(shell git describe --tags --abbrev=0 | sed 's/^v//')
PLATFORMS := linux/amd64 windows/amd64 darwin/amd64 darwin/arm64

build:
	rm -rf bin && rm -f kubernetes.tar.gz
	mkdir bin && go build -o bin/plugin ./pkg
	cd ui && pnpm run build

build-ui:
	cd ui && pnpm run build

update:
	go mod tidy
	
lint:
	golangci-lint run --fix

# plugin-sdk's telemetrylint, pinned by tools/telemetrylint/go.mod. `telemetry-lint` fails only on findings that are not in
# telemetry/telemetrylint.baseline (as CI's "Telemetry lint (baseline)" job does); after fixing baselined findings, run
# `telemetry-lint-baseline` and commit the smaller baseline.
TELEMETRYLINT := $(CURDIR)/.tools/telemetrylint
TELEMETRYLINT_BASELINE := telemetry/telemetrylint.baseline

$(TELEMETRYLINT): tools/telemetrylint/go.mod tools/telemetrylint/go.sum
	go build -C tools/telemetrylint -o $(TELEMETRYLINT) github.com/omniviewdev/plugin-sdk/cmd/telemetrylint

telemetry-lint: $(TELEMETRYLINT)
	$(TELEMETRYLINT) -baseline $(TELEMETRYLINT_BASELINE) ./...

telemetry-lint-baseline: $(TELEMETRYLINT)
	$(TELEMETRYLINT) -write-baseline $(TELEMETRYLINT_BASELINE) ./...

# Canary leak test (build tag `canary`): drives plugin code paths with canary connection, namespace and object
# names and fails if any recorded span or any Warn/Error log record carries one.
CANARY_PKGS := ./pkg/plugin/resource/... ./pkg/plugin/networker/... ./pkg/plugin/metric/... ./pkg/plugin/logs/...

canary:
	go test -tags canary -race -count=1 -run Canary $(CANARY_PKGS)

# The live host owns source validation, builds and transactional installation.
install:
	node hack/install.mjs

package:
	# Clean
	rm -rf ./.package
	mkdir -p ./.package ./build

	# Build UI once (platform-agnostic)
	mkdir -p ./.package/assets
	cd ./ui && OMNIVIEW_BUILD_OUTPUT_DIRECTORY=dist pnpm run build && cd ..
	cp -r ui/dist/assets/* ./.package/assets/

	# Copy metadata, check packs, visual packs and their artwork (shared)
	cp plugin.yaml ./.package/
	mkdir -p ./.package/checks ./.package/visuals
	test ! -L checks && test -f checks/workloads.yaml && test ! -L checks/workloads.yaml
	cp checks/workloads.yaml ./.package/checks/
	cp -R visuals/. ./.package/visuals/
	rm -f ./.package/visuals/*_test.go

	# Loop through platforms
	@set -eu; for platform in $(PLATFORMS); do \
		GOOS=$${platform%/*}; \
		GOARCH=$${platform#*/}; \
		OUTDIR=./.package/bin; \
		OUTFILE=plugin; \
		MODPLATFORM=$${GOOS}_$${GOARCH}; \
		if [ "$$GOOS" = "windows" ]; then OUTFILE=plugin.exe; fi; \
		rm -rf $$OUTDIR && mkdir -p $$OUTDIR; \
		GOOS=$$GOOS GOARCH=$$GOARCH go build -o $$OUTDIR/$$OUTFILE ./pkg; \
		NAME=omniview-plugin-kubernetes-$(VERSION)-$$MODPLATFORM.tar.gz; \
		hack/archive-package.sh ./.package "./build/$$NAME"; \
	done

# ── Kind test cluster ─────────────────────────────────────────────────

CLUSTER_NAME ?= omniview-test
export KIND_EXPERIMENTAL_PROVIDER ?= docker
KIND_CONFIG ?= hack/kind-config.yaml
CLUSTER_CONFIG ?= .local/kind-config.yaml
CLUSTER_KUBECONFIG ?= $(CURDIR)/.local/kubeconfig
CLUSTER_HTTP_PORT ?= 8080
CLUSTER_HTTPS_PORT ?= 8443
SEED_DIR ?= hack/seed

.PHONY: cluster cluster-config cluster-create cluster-seed cluster-delete cluster-reset

# Create or verify the kind cluster exists, then apply seed data
cluster: cluster-create
	$(MAKE) cluster-seed

cluster-config:
	node hack/cluster-config.mjs "$(KIND_CONFIG)" "$(CLUSTER_CONFIG)" "$(CLUSTER_HTTP_PORT)" "$(CLUSTER_HTTPS_PORT)"

# The private kubeconfig avoids touching the user's current cluster/context.
cluster-create: cluster-config
	@set -eu; \
	mkdir -p "$$(dirname "$(CLUSTER_KUBECONFIG)")"; \
	if kind get clusters 2>/dev/null | grep -Fxq -- "$(CLUSTER_NAME)"; then \
		echo "Cluster '$(CLUSTER_NAME)' already exists"; \
		node hack/cluster-ports.mjs "$(KIND_EXPERIMENTAL_PROVIDER)" "$(CLUSTER_NAME)" "$(CLUSTER_HTTP_PORT)" "$(CLUSTER_HTTPS_PORT)"; \
		kind export kubeconfig --name "$(CLUSTER_NAME)" --kubeconfig "$(CLUSTER_KUBECONFIG)"; \
	else \
		kind create cluster --name "$(CLUSTER_NAME)" --config "$(CLUSTER_CONFIG)" --kubeconfig "$(CLUSTER_KUBECONFIG)" --wait 60s; \
	fi
	@kubectl --kubeconfig "$(CLUSTER_KUBECONFIG)" cluster-info --context "kind-$(CLUSTER_NAME)"

# Apply seed data (idempotent — kubectl apply is naturally idempotent)
cluster-seed:
	kubectl --kubeconfig "$(CLUSTER_KUBECONFIG)" apply --context "kind-$(CLUSTER_NAME)" -k "$(SEED_DIR)"

# Tear down the kind cluster
cluster-delete:
	kind delete cluster --name "$(CLUSTER_NAME)" --kubeconfig "$(CLUSTER_KUBECONFIG)"

# Reset seed data (delete and reapply)
cluster-reset:
	kubectl --kubeconfig "$(CLUSTER_KUBECONFIG)" delete --context "kind-$(CLUSTER_NAME)" -k "$(SEED_DIR)" --ignore-not-found
	kubectl --kubeconfig "$(CLUSTER_KUBECONFIG)" apply --context "kind-$(CLUSTER_NAME)" -k "$(SEED_DIR)"
