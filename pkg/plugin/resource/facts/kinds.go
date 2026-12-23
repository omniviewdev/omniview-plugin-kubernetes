package facts

// Target is the catalog type of a native kind: the type token link targets
// name and whether its objects live in a namespace.
type Target struct {
	Type       string
	Namespaced bool
}

type groupKind struct{ group, kind string }

// Kinds resolves the group and kind an owner reference or a manifest names to
// the catalog type of one connection. It is built with the catalog and read
// concurrently afterwards; it is never changed once published.
type Kinds struct {
	byKind map[groupKind]Target
}

// NewKinds returns an empty index sized for capacity kinds.
func NewKinds(capacity int) *Kinds {
	return &Kinds{byKind: make(map[groupKind]Target, capacity)}
}

// Add records the type serving a group and kind. A kind two types serve is
// ambiguous and resolves to nothing.
func (k *Kinds) Add(group, kind, token string, namespaced bool) {
	key := groupKind{group, kind}
	if _, duplicate := k.byKind[key]; duplicate {
		k.byKind[key] = Target{}
		return
	}
	k.byKind[key] = Target{Type: token, Namespaced: namespaced}
}

// Lookup returns the type serving a group and kind.
func (k *Kinds) Lookup(group, kind string) (Target, bool) {
	if k == nil {
		return Target{}, false
	}
	target := k.byKind[groupKind{group, kind}]
	return target, target.Type != ""
}
