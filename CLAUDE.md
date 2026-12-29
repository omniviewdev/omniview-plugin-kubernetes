# Kubernetes Plugin Guidelines

## Branches

Start from `main`, and open every pull request against `main`. `feature/ui-next` is a bot's copy of `main` for the test channel: never commit to it and never use it as a base.

## Component composition

Prefer composition over resource-specific branches in shared components. Supply
specialized UI through typed component slots, props, or children from the owning
view. Never select behavior by resource key, kind, plugin ID, or name inside a
generic component; keep those decisions in the view that owns them.

## Visuals

Any visual that stands for an object (a container, a ConfigMap, a workload) is the window's store's, asked by the object's key (a container's: `ui/src/podspec/visual.ts`), so that the packs' rules and a person's own apply wherever it is drawn; never pick a glyph, logo or tone from an object's name or image in a page.

## Cross-object facts

No new hidden read action and no new follow hook for cross-object facts.
A new cross-object section reads `ctx.graph` and follows the graph's `info` and `changes` bindings as the Used by card does (`ui/src/history/pageGraph.ts`).

One exception: the live state of a Helm release (`pkg/plugin/manifests/around.go`) finds the Services, Ingresses, disruption budgets and autoscalers around its workloads itself, through the shared informers. The graph is not part of every host build, and its links say what belongs together, not how it stands: they carry no ready endpoints and no allowed disruptions, so these objects have to be followed anyway and the graph would save no read. It adds no read action. Do not take it as a pattern: a section that needs the links alone reads `ctx.graph`.
