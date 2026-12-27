package diag

import (
	"slices"

	sdkdiag "github.com/omniviewdev/plugin-sdk/pkg/diagnostics"
)

// Native metric scans list PodMetrics and NodeMetrics from the cluster's metrics
// API. The host times the provider call as a whole; these counters show what a
// scan cost and how it ended: list requests issued, pages that validated,
// objects decoded, one closed outcome per scan and one closed reason per
// abandoned query (native_scan.ops, by event), and response bytes read
// (native_scan.bytes). They hold the same line as every other
// instrument here: no namespace, Pod, node, token, URL or error text.
var (
	scanOps, _   = sdkdiag.Default().Counter("omniview.plugin.self.native_scan.ops", "{op}")
	scanBytes, _ = sdkdiag.Default().Counter("omniview.plugin.self.native_scan.bytes", "By")
)

// The values of the event attribute of native_scan.ops. api_call, page and object carry the scan kind as the operation attribute; scan carries the outcome and cancellation the reason.
const (
	scanEventAPICall      = "api_call"
	scanEventPage         = "page"
	scanEventObject       = "object"
	scanEventScan         = "scan"
	scanEventCancellation = "cancellation"
)

// ScanOperation is the closed set of native scan kinds.
type ScanOperation string

const (
	// ScanNamespace lists PodMetrics, of one namespace or of all of them in one list, following continuation pages. The
	// two are one operation: the counter holds no series for another.
	ScanNamespace ScanOperation = "namespace"
	// ScanNode lists the cluster's NodeMetrics, following continuation pages.
	ScanNode ScanOperation = "node"
)

// ScanOutcome is how one scan ended. Cancellation and deadline are separate
// from source failures so an abandoned scan never reads as an unhealthy source.
type ScanOutcome string

const (
	// ScanOK means every page of the scan validated.
	ScanOK ScanOutcome = "ok"
	// ScanDenied means the metrics API answered 401 or 403.
	ScanDenied ScanOutcome = "denied"
	// ScanBudget means the page, object or byte budget stopped the scan.
	ScanBudget ScanOutcome = "budget"
	// ScanCanceled means the scan's context was canceled.
	ScanCanceled ScanOutcome = "canceled"
	// ScanTimeout means a deadline expired.
	ScanTimeout ScanOutcome = "timeout"
	// ScanFailed means any other failure, including an invalid page.
	ScanFailed ScanOutcome = "failed"
)

// ScanAbandon is why a native query ended without delivering results.
type ScanAbandon string

const (
	// AbandonCaller means the caller canceled the query.
	AbandonCaller ScanAbandon = "caller"
	// AbandonDeadline means a deadline expired, the caller's or the scan timeout.
	AbandonDeadline ScanAbandon = "deadline"
	// AbandonRetired means the source generation was retired.
	AbandonRetired ScanAbandon = "retired"
)

var (
	scanOperations = []ScanOperation{ScanNamespace, ScanNode}
	scanOutcomeSet = []ScanOutcome{ScanOK, ScanDenied, ScanBudget, ScanCanceled, ScanTimeout, ScanFailed}
	scanAbandonSet = []ScanAbandon{AbandonCaller, AbandonDeadline, AbandonRetired}
)

// DeclareNativeScan creates every scan counter series at zero. A series exists
// only after its first observation, and a capture that sees one appear after
// its first sample is incomplete. Declaring them keeps captures that straddle
// the first scan, denial, budget stop or cancellation comparable. Zero means no
// such event since this process started. It is safe to call repeatedly.
func DeclareNativeScan() {
	for _, op := range scanOperations {
		a := attr(sdkdiag.KeyOperation, string(op))
		scanOps.Add(0, attr(sdkdiag.KeyEvent, scanEventAPICall), a)
		scanOps.Add(0, attr(sdkdiag.KeyEvent, scanEventPage), a)
		scanOps.Add(0, attr(sdkdiag.KeyEvent, scanEventObject), a)
		scanBytes.Add(0, a)
	}
	for _, outcome := range scanOutcomeSet {
		scanOps.Add(0, attr(sdkdiag.KeyEvent, scanEventScan), attr(sdkdiag.KeyOutcome, string(outcome)))
	}
	for _, reason := range scanAbandonSet {
		scanOps.Add(0, attr(sdkdiag.KeyEvent, scanEventCancellation), attr(sdkdiag.KeyReason, string(reason)))
	}
}

// ScanRequest counts one list request a scan issued, whether or not it succeeds.
func ScanRequest(op ScanOperation) {
	if slices.Contains(scanOperations, op) {
		scanOps.Add(1, attr(sdkdiag.KeyEvent, scanEventAPICall), attr(sdkdiag.KeyOperation, string(op)))
	}
}

// ScanPage counts one list page that decoded and validated.
func ScanPage(op ScanOperation) {
	if slices.Contains(scanOperations, op) {
		scanOps.Add(1, attr(sdkdiag.KeyEvent, scanEventPage), attr(sdkdiag.KeyOperation, string(op)))
	}
}

// ScanVolume counts the objects a scan decoded and the response bytes it read,
// including work a failed or canceled scan consumed before it stopped.
func ScanVolume(op ScanOperation, objects, bytes int64) {
	if !slices.Contains(scanOperations, op) {
		return
	}
	a := attr(sdkdiag.KeyOperation, string(op))
	if objects > 0 {
		scanOps.Add(uint64(objects), attr(sdkdiag.KeyEvent, scanEventObject), a)
	}
	if bytes > 0 {
		scanBytes.Add(uint64(bytes), a)
	}
}

// ScanFinished counts one finished scan. An outcome outside the closed set is
// reported as failed, never as free text.
func ScanFinished(result ScanOutcome) {
	if !slices.Contains(scanOutcomeSet, result) {
		result = ScanFailed
	}
	scanOps.Add(1, attr(sdkdiag.KeyEvent, scanEventScan), attr(sdkdiag.KeyOutcome, string(result)))
}

// ScanAbandoned counts one query that ended without delivering results.
func ScanAbandoned(reason ScanAbandon) {
	if slices.Contains(scanAbandonSet, reason) {
		scanOps.Add(1, attr(sdkdiag.KeyEvent, scanEventCancellation), attr(sdkdiag.KeyReason, string(reason)))
	}
}
