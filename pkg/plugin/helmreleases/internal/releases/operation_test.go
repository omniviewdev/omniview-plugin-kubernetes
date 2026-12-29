package releases

import (
	"strings"
	"testing"
	"time"
)

// The sentences are those of pkg/action of Helm 3.22.2 and 4.3.3. Any other text is of a person.
func TestAnOperationIsKnownByAWholeSentenceOfHelm(t *testing.T) {
	first, later := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		status, said string
		target       int
		began        time.Time
		want         string
	}{
		{"deployed", "Upgrade complete", 0, later, "upgrade"},
		{"deployed", "Install complete", 0, first, "install"},
		{"deployed", "Rollback to 1", 0, later, "rollback"},
		{"deployed", "Rollback to 1", 1, later, "rollback"},
		{"deployed", "Install new certificates", 0, later, "upgrade"},
		{"deployed", "Upgrade of the database", 0, first, "install"}, // helm install --replace
		{"deployed", "Rollback of the flag to b", 0, later, "upgrade"},
		{"deployed", "Rollback to 1 did not help", 0, later, "upgrade"},
		{"deployed", "Release notes failed: none", 0, later, "upgrade"},
		{"deployed", "Ticket 4711", 3, later, "rollback"}, // helm 4 rollback --description
		{"deployed", "Install complete", 0, time.Time{}, "install"},
		{"deployed", "Ticket 4711", 0, time.Time{}, "install upgrade rollback"},
		{"failed", `Release "checkout" failed: timed out waiting for the condition`, 0, later, "rollback"},
		{"failed", `Release "checkout" failed: failed pre-install: x`, 0, first, "install"},
		{"failed", `Upgrade "checkout" failed: x`, 0, later, "upgrade"},
		{"failed", `Rollback "checkout" failed: x`, 0, later, "rollback"},
		{"superseded", `Rollback "other" failed: x`, 0, later, "upgrade"},
		{"pending-rollback", "Ticket 4711", 1, later, "rollback"},
		{"uninstalled", "Upgrade complete", 0, later, "delete"},
	} {
		o := &operation{name: "checkout", status: c.status, description: c.said, target: c.target, revision: 4, first: first, began: c.began}
		if got := strings.Join(o.works(), " "); got != c.want {
			t.Errorf("%s %q: %s, not %s", c.status, c.said, got, c.want)
		}
	}
	for said, want := range map[string]string{
		`Upgrade "checkout" failed: pre-upgrade hooks failed: x`:         stoppedBefore,
		`Upgrade "checkout" failed: post-upgrade hooks failed: x`:        stoppedAfter,
		`Release "checkout" failed: failed pre-install: x`:               stoppedBefore,
		`Release "checkout" failed: failed post-install: x`:              stoppedAfter,
		`Upgrade "checkout" failed: a chart of pre-upgrade hooks failed`: "",
		"pre-upgrade hooks failed: x":                                    "",
	} {
		if got := (&operation{name: "checkout", description: said}).stoppedIn(); got != want {
			t.Errorf("%s: %q", said, got)
		}
	}
}
