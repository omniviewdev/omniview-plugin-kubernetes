package auditevidence

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/pluginid"
	audit "github.com/omniviewdev/plugin-sdk/pkg/audit/v1"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"
)

const (
	maxScanBytes  = 2 << 20
	maxFrames     = 4096
	maxFrameBytes = 64 << 10
)

type auditUser struct {
	Username string `json:"username"`
	UID      string `json:"uid"`
}

// This is not an audit dump. Decode only attributes with a projection, never
// requestObject, responseObject, sourceIPs, user extras, status text or headers.
type auditFrame struct {
	APIVersion       string     `json:"apiVersion"`
	Kind             string     `json:"kind"`
	Level            string     `json:"level"`
	AuditID          string     `json:"auditID"`
	Stage            string     `json:"stage"`
	StageTimestamp   string     `json:"stageTimestamp"`
	Verb             string     `json:"verb"`
	RequestURI       string     `json:"requestURI"`
	User             auditUser  `json:"user"`
	ImpersonatedUser *auditUser `json:"impersonatedUser"`
	ObjectRef        struct {
		APIGroup    string `json:"apiGroup"`
		Resource    string `json:"resource"`
		Namespace   string `json:"namespace"`
		Name        string `json:"name"`
		UID         string `json:"uid"`
		Subresource string `json:"subresource"`
	} `json:"objectRef"`
	ResponseStatus struct {
		Code int `json:"code"`
	} `json:"responseStatus"`
	Annotations struct {
		Decision string `json:"authorization.k8s.io/decision"`
	} `json:"annotations"`
}

type collector struct {
	req                                     *audit.QueryRequest
	realm                                   string
	from, to                                time.Time
	rows                                    []*audit.Evidence
	seen                                    map[string][sha256.Size]byte
	encoded                                 []byte
	partialFrame, missingFields, overBudget bool
}

func newCollector(req *audit.QueryRequest, realm string, from, to time.Time) *collector {
	return &collector{req: req, realm: realm, from: from, to: to, rows: make([]*audit.Evidence, 0, req.Limit)}
}

func (c *collector) coverage() *audit.Coverage {
	requested := c.req.Window
	// Neither active files nor pods/log attest the policy, rotated windows or
	// all upstream producers. A terminal page can never certify absence.
	// Unattributable frames and source-wide budget limits only contribute to
	// this unconditional gap. They must not expose excluded activity.
	result := &audit.Coverage{Requested: requested, Gaps: []*audit.Gap{{Window: requested, Reason: audit.GapReason_INCOMPLETE_ARCHIVE}}}
	for _, gap := range []struct {
		present bool
		reason  audit.GapReason
	}{
		{c.overBudget, audit.GapReason_QUERY_BUDGET},
		{c.partialFrame, audit.GapReason_UNKNOWN},
		{c.missingFields, audit.GapReason_MISSING_MATCH_FIELDS},
	} {
		if gap.present {
			result.Gaps = append(result.Gaps, &audit.Gap{Window: requested, Reason: gap.reason})
		}
	}
	return result
}

func (c *collector) scan(ctx context.Context, source io.Reader, skipFirst bool) error {
	limit := &io.LimitedReader{R: source, N: maxScanBytes}
	reader := bufio.NewReaderSize(limit, maxFrameBytes)
	cut := skipFirst
	for range maxFrames {
		if err := ctx.Err(); err != nil {
			return err
		}
		line, err := reader.ReadSlice('\n')
		switch {
		case errors.Is(err, bufio.ErrBufferFull):
			cut = true
			continue
		case errors.Is(err, io.EOF):
			return nil
		case err != nil:
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return audit.ErrUnavailable
		case cut:
			cut = false
			continue
		}
		if err = c.addLine(line); err != nil {
			return err
		}
	}
	return nil
}

func (c *collector) addLine(line []byte) error {
	line = bytes.TrimSpace(line)
	if len(line) == 0 || line[0] != '{' {
		return nil // Text diagnostics are not audit events.
	}
	var event auditFrame
	if json.Unmarshal(line, &event) != nil {
		return nil
	}
	if event.Kind != "Event" && !strings.HasPrefix(event.APIVersion, "audit.k8s.io/") {
		return nil // Structurally unrelated JSON diagnostics.
	}
	t, precision, err := auditTime(event.StageTimestamp)
	if err != nil {
		return nil
	}
	if t.Before(c.from) || !t.Before(c.to) {
		return nil
	}
	ref := event.ObjectRef
	typ := "k8s:" + ref.APIGroup + "/" + ref.Resource
	if !allowsTarget(c.req.Scope, typ, ref.Namespace) {
		return nil
	}
	authenticated, effective := event.User, event.User
	if event.ImpersonatedUser != nil {
		effective = *event.ImpersonatedUser
	}
	match := audit.MatchPrecision_ADDRESS
	incarnation := ""
	if r := c.req.GetResource(); r != nil {
		if r.Id != ref.Name || r.Type != typ || r.Scope != ref.Namespace {
			return nil
		}
		if r.Incarnation != "" && ref.UID != "" {
			if r.Incarnation != ref.UID {
				return nil
			}
			match, incarnation = audit.MatchPrecision_INCARNATION, ref.UID
		}
	} else {
		var value string
		var role audit.ActorRole
		actor := c.req.GetActor()
		if actor != nil {
			value, role = actor.Subject, actor.Role
		} else {
			selector := c.req.GetLiteral()
			value, role = selector.Value, selector.Role
		}
		matches := func(who auditUser) bool {
			return actorName(who.Username) && ((actor != nil && subject(who) == value) || (actor == nil && who.Username == value))
		}
		useAuthenticated, useEffective := role != audit.ActorRole_EFFECTIVE, role != audit.ActorRole_AUTHENTICATED
		if (!useAuthenticated || !matches(authenticated)) && (!useEffective || !matches(effective)) {
			return nil
		}
		if identifier(ref.UID) {
			match, incarnation = audit.MatchPrecision_INCARNATION, ref.UID
		}
	}
	if event.APIVersion != "audit.k8s.io/v1" || event.Kind != "Event" || event.Level != "Metadata" ||
		!auditUUID(event.AuditID) || !safeVerb(event.Verb) || (ref.Subresource != "" && !resourceToken(ref.Subresource)) {
		c.partialFrame = true
		return nil
	}
	if !identifier(ref.Name) {
		c.missingFields = true
		return nil
	}
	phase, outcome, ok := stageOutcome(&event)
	if !ok {
		c.partialFrame = true
		return nil
	}
	// Kubernetes audit IDs are UUIDs. Correlate stages by their recorded
	// receipt, never by time, object name or actor.
	key := event.AuditID + ":" + event.Stage
	row := &audit.Evidence{
		Key: key, CorrelationId: event.AuditID, Stage: event.Stage, Action: event.Verb, Subresource: ref.Subresource,
		DryRun: dryRun(event.RequestURI), Time: timestamppb.New(t), TimePrecision: precision, Phase: phase, Outcome: outcome,
		Target: &audit.ResourceRef{Provider: pluginid.ResourceProvider, Authority: c.req.Scope.Authority, Type: typ, Scope: ref.Namespace, Id: ref.Name, Incarnation: incarnation},
		Match:  match, Locator: &audit.Locator{Kind: "kubernetes-audit-stage", Ref: key},
	}
	if actorName(authenticated.Username) {
		row.Actors = append(row.Actors, c.actor(authenticated, audit.ActorRole_AUTHENTICATED))
	}
	if actorName(effective.Username) {
		row.Actors = append(row.Actors, c.actor(effective, audit.ActorRole_EFFECTIVE))
	}
	// Comparison includes every projected field. Mirrored identical stages in
	// this lane are idempotent; contradictory copies fail the whole page.
	c.encoded, err = proto.MarshalOptions{}.MarshalAppend(c.encoded[:0], row)
	if err != nil {
		return audit.ErrInvalidEvidence
	}
	digest := sha256.Sum256(c.encoded)
	if old, exists := c.seen[key]; exists {
		if old != digest {
			return audit.ErrInvalidEvidence
		}
		return nil
	}
	if c.seen == nil {
		c.seen = make(map[string][sha256.Size]byte)
	}
	c.seen[key] = digest
	idx := sort.Search(len(c.rows), func(i int) bool {
		other := c.rows[i]
		if other.Time.Seconds != row.Time.Seconds {
			return other.Time.Seconds < row.Time.Seconds
		}
		if other.Time.Nanos != row.Time.Nanos {
			return other.Time.Nanos < row.Time.Nanos
		}
		return other.Key >= row.Key
	})
	if len(c.rows) == cap(c.rows) {
		c.overBudget = true
		if idx == len(c.rows) {
			return nil
		}
	} else {
		c.rows = append(c.rows, nil)
	}
	copy(c.rows[idx+1:], c.rows[idx:])
	c.rows[idx] = row
	return nil
}

func (c *collector) actor(user auditUser, role audit.ActorRole) *audit.ActorRef {
	return &audit.ActorRef{Realm: c.realm, Subject: subject(user), Label: user.Username, SearchValue: user.Username, Role: role}
}

func subject(user auditUser) string {
	if len(user.UID) <= 252 && identifier(user.UID) {
		return "uid:" + user.UID
	}
	return "name:" + user.Username
}

func actorName(value string) bool { return len(value) <= 251 && identifier(value) }

func auditTime(value string) (time.Time, audit.TimePrecision, error) {
	t, err := time.Parse(time.RFC3339Nano, value)
	if err != nil || timestamppb.New(t).CheckValid() != nil {
		return time.Time{}, 0, audit.ErrInvalidEvidence
	}
	precision := audit.TimePrecision_SECOND
	if _, fraction, ok := strings.Cut(value, "."); ok {
		n := strings.IndexAny(fraction, "Z+-")
		switch {
		case n > 6:
			precision = audit.TimePrecision_NANOSECOND
		case n > 3:
			precision = audit.TimePrecision_MICROSECOND
		case n > 0:
			precision = audit.TimePrecision_MILLISECOND
		}
	}
	return t, precision, nil
}

func stageOutcome(event *auditFrame) (audit.Phase, audit.Outcome, bool) {
	phase, outcome := audit.Phase_UNCLASSIFIED, audit.Outcome_UNKNOWN
	switch event.Stage {
	case "RequestReceived":
		return audit.Phase_ATTEMPT, outcome, true
	case "ResponseStarted":
		if event.Annotations.Decision == "allow" {
			return audit.Phase_DECISION, audit.Outcome_ALLOWED, true
		}
		if event.Annotations.Decision == "forbid" {
			return audit.Phase_DECISION, audit.Outcome_DENIED, true
		}
	case "ResponseComplete":
		phase = audit.Phase_COMPLETION
		switch {
		case event.Annotations.Decision == "forbid":
			outcome = audit.Outcome_DENIED
		case event.ResponseStatus.Code >= 200 && event.ResponseStatus.Code <= 299:
			outcome = audit.Outcome_SUCCEEDED
		case event.ResponseStatus.Code >= 400 && event.ResponseStatus.Code <= 599:
			outcome = audit.Outcome_FAILED
		}
	case "Panic":
		return audit.Phase_COMPLETION, audit.Outcome_FAILED, true
	default:
		return phase, outcome, false
	}
	return phase, outcome, true
}

func dryRun(uri string) bool {
	_, query, exists := strings.Cut(uri, "?")
	if !exists {
		return false
	}
	for pair := range strings.SplitSeq(query, "&") {
		key, value, ok := strings.Cut(pair, "=")
		if !ok {
			continue
		}
		if key != "dryRun" && strings.Contains(key, "%") {
			key, _ = url.QueryUnescape(key)
		}
		if key == "dryRun" {
			if strings.Contains(value, "%") {
				value, _ = url.QueryUnescape(value)
			}
			if value == "All" {
				return true
			}
		}
	}
	return false
}

func auditUUID(id string) bool {
	if len(id) != 36 {
		return false
	}
	for i, ch := range id {
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if ch != '-' {
				return false
			}
		} else if (ch < '0' || ch > '9') && (ch < 'a' || ch > 'f') && (ch < 'A' || ch > 'F') {
			return false
		}
	}
	return true
}

func resourceToken(value string) bool { return len(value) <= 63 && namespace(value) }

func safeVerb(verb string) bool {
	switch verb {
	case "get", "list", "watch", "create", "update", "patch", "delete", "deletecollection", "connect", "proxy":
		return true
	}
	return false
}
