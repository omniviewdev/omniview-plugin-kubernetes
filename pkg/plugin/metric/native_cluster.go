package metric

import (
	"context"
	"errors"

	"github.com/omniview/kubernetes/pkg/diag"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metricsv1beta1 "k8s.io/metrics/pkg/apis/metrics/v1beta1"
)

// cluster lists the Pod samples of all namespaces once and joins them to the targets of every scan. It reports whether
// that is the answer of the scans. Where it is not, because the caller may not list all namespaces or the list is past
// its budget, the scans are as they were, to be read namespace by namespace; either is remembered for the connection.
// Any other failure is the answer: reading each namespace instead would ask a server that just failed once more for each.
func (p *nativeProvider) cluster(ctx context.Context, lane *nativeLane, scans []*nativeNamespaceScan, fetch nativeFetch,
	join func(*nativeNamespaceScan, *metricsv1beta1.PodMetrics), timedOut func() bool) bool {
	key := nativeScanKey{resource: scans[0].key.resource}
	answer := func(err error, scanned bool) bool {
		for _, scan := range scans {
			scan.reached, scan.scanned, scan.err = true, scanned, err
		}
		return true
	}
	p.mu.Lock()
	tooLarge := p.now().Before(lane.tooLarge)
	p.mu.Unlock()
	if tooLarge {
		return false
	}
	if err := p.scanFailure(lane, key); err != nil {
		if apierrors.IsForbidden(err) {
			return false
		}
		return answer(err, false)
	}
	byNamespace := make(map[string]*nativeNamespaceScan, len(scans))
	for _, scan := range scans {
		byNamespace[scan.namespace] = scan
	}
	budget := nativeScanBudget{bytes: nativeClusterBytes, objects: p.clusterObjects, pages: nativeClusterPages}
	err := scanNativeMetrics(ctx, fetch, diag.ScanNamespace, "/apis/metrics.k8s.io/v1beta1/pods", "PodMetricsList", "", &budget,
		func(item *metricsv1beta1.PodMetrics) {
			if scan := byNamespace[item.Namespace]; scan != nil {
				join(scan, item)
			}
		},
		func(item *metricsv1beta1.PodMetrics) bool {
			scan := byNamespace[item.Namespace]
			if scan == nil {
				return false
			}
			_, wanted := scan.indices[item.Name]
			return wanted
		})
	switch {
	case err == nil:
		p.clearScanFailure(lane, key)
	case ctx.Err() != nil && !timedOut():
		// The caller left or the source was retired: the query returns that, and the server did nothing wrong.
	default:
		if ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) {
			err = context.DeadlineExceeded
		}
		if errors.Is(err, errNativeBudget) {
			p.mu.Lock()
			lane.tooLarge = p.now().Add(nativeMaxFailureTTL)
			p.mu.Unlock()
		} else {
			p.recordScanFailure(lane, key, err)
		}
		if errors.Is(err, errNativeBudget) || apierrors.IsForbidden(err) {
			return false
		}
	}
	return answer(err, true)
}
