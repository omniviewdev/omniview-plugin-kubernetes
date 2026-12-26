package helmcharts

import (
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
)

// maxOrigins revisions are remembered with the source of their chart.
const maxOrigins = 1000

// origins says where the charts of revisions came from that Omniview made. Helm does not store it. A key is a hash of the
// object that holds the record of the revision, by its uid, and of its number: no other cluster, no release that is made anew,
// and no other revision has it. So nothing outlives what it was said of, and the file names no release.
type origins struct{ kept[origin] }

type origin struct {
	Source string    `json:"source"`
	Mark   string    `json:"mark"`
	At     time.Time `json:"at"`
}

func (o origin) at() time.Time { return o.At }

func newOrigins(open func() (*os.Root, error)) *origins {
	return &origins{kept[origin]{name: "helm-origins.json", most: maxOrigins, open: open}}
}

func originKey(revision int, uid string) string { return hashOf(strconv.Itoa(revision) + " " + uid) }

// TookFrom remembers the source of a revision that is stored now.
func (m *Module) TookFrom(revision int, uid string, home host.Home) {
	if uid != "" && home.ID != "" {
		m.origins.change(func(known map[string]origin) {
			known[originKey(revision, uid)] = origin{home.ID, home.Mark, time.Now()}
		})
	}
}

// Origin answers the source of a revision, or nothing when Omniview did not make it.
func (m *Module) Origin(revision int, uid string) host.Home {
	found, _ := m.origins.find(originKey(revision, uid))
	return host.Home{ID: found.Source, Mark: found.Mark}
}

// Home answers which source a chart comes from that was chosen by its address: the id and the mark that tell it from another
// one under the name. kept is the id of the source that a chart of Artifact Hub was kept as.
func (m *Module) Home(ref host.ChartRef, kept string) host.Home {
	all, err := m.configured()
	if err != nil {
		return host.Home{}
	}
	for _, s := range all {
		switch {
		case ref.Hub:
			if s.id != kept {
				continue
			}
		case s.registry():
			if ref.Reference != s.reference(ref.Reference[strings.LastIndexByte(ref.Reference, '/')+1:]) {
				continue
			}
		case ref.Repository == "" || s.name != ref.Repository || ref.Mark != "" && ref.Mark != s.mark:
			continue
		}
		return host.Home{ID: s.id, Mark: s.mark}
	}
	return host.Home{}
}
