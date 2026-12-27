package logs

import "sync"

// originKey names the resource a session reads the logs of, as the resolver that lists its sources and
// the kind that opens them each come to know it from the origin of the session: the connection, the
// kind of resource, and its namespace and name.
type originKey struct {
	connection string
	resource   string
	namespace  string
	name       string
}

// liveCatalogs holds the catalogs of the sessions that follow, by their origin, for as long as they
// follow. A kind that opens the stream of a container asks it what the pod of the container was when
// its session last saw it, so that the end of the stream can be told from the end of the source.
// The zero value is ready, and a nil *liveCatalogs knows nothing.
type liveCatalogs struct {
	mu       sync.RWMutex
	byOrigin map[originKey][]*catalog
	// opened is, for each container that a kind has opened a stream of, the instance it opened last, by "connection/namespace/pod/container".
	opened map[string]string
}

// read notes that a stream of this instance of the container was opened.
func (l *liveCatalogs) read(container, instance string) {
	if l == nil || instance == "" {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.opened == nil {
		l.opened = map[string]string{}
	}
	l.opened[container] = instance
}

// lastRead is the instance of the container that a stream was last opened of, and empty where none was.
func (l *liveCatalogs) lastRead(container string) string {
	if l == nil {
		return ""
	}
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.opened[container]
}

// add registers the catalog of a session on the origin. The function it returns takes it out again.
func (l *liveCatalogs) add(key originKey, c *catalog) (remove func()) {
	if l == nil {
		return func() {}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.byOrigin == nil {
		l.byOrigin = map[originKey][]*catalog{}
	}
	l.byOrigin[key] = append(l.byOrigin[key], c)
	return func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		kept := l.byOrigin[key][:0]
		for _, other := range l.byOrigin[key] {
			if other != c {
				kept = append(kept, other)
			}
		}
		if len(kept) == 0 {
			delete(l.byOrigin, key)
			return
		}
		l.byOrigin[key] = kept
	}
}

// fate is what the end of the follow stream of the container of a pod means, from the first session on
// the origin that has seen the pod, and whether any has. Sessions on one resource see the same pods.
func (l *liveCatalogs) fate(key originKey, pod, container string) (containerFate, bool) {
	if l == nil {
		return containerFate{}, false
	}
	l.mu.RLock()
	defer l.mu.RUnlock()
	for _, c := range l.byOrigin[key] {
		if fate, known := c.fate(pod, container); known {
			return fate, true
		}
	}
	return containerFate{}, false
}
