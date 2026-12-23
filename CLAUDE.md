# Kubernetes Plugin Guidelines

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
