package metric

import (
	"bytes"
	"context"
	"errors"
	"io"
	"sync"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/rest"
	metricsv1beta1 "k8s.io/metrics/pkg/apis/metrics/v1beta1"
)

// nativeAttempt is one way of reading a query's Pods: the scans of its namespaces and the results that they write.
type nativeAttempt struct {
	results []sdkmetric.ResourceMetricResult
	scans   []*nativeNamespaceScan
}

// answered reports whether every namespace of the attempt was read.
func (a *nativeAttempt) answered() bool {
	for _, scan := range a.scans {
		if !scan.reached || scan.err != nil {
			return false
		}
	}
	return true
}

// wholeList reports whether a query of that many namespaces starts with the list of all of them.
func (p *nativeProvider) wholeList(lane *nativeLane, namespaces int) bool {
	if namespaces <= p.clusterAbove {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.now()
	if now.Before(lane.byNamespace) || now.Before(lane.overtakenEnd) && namespaces <= lane.overtaken {
		return false
	}
	// Of a large cluster a few namespaces are far fewer bytes than all of it. What it held is forgotten after a while.
	return namespaces > nativeSmallNamespaces || lane.wholeBytes <= p.wholeLarge || now.Sub(lane.wholeAt) >= nativeMaxFailureTTL
}

// readByNamespace keeps the list of all namespaces from being read for a while.
func (p *nativeProvider) readByNamespace(lane *nativeLane) {
	p.mu.Lock()
	defer p.mu.Unlock()
	lane.byNamespace = p.now().Add(nativeMaxFailureTTL)
}

// overtook remembers that the reads of that many namespaces were faster than the list of all of them. It says nothing of
// more namespaces than that, which take longer one by one.
func (p *nativeProvider) overtook(lane *nativeLane, namespaces int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.now()
	if !now.Before(lane.overtakenEnd) {
		lane.overtaken = 0
	}
	lane.overtaken, lane.overtakenEnd = max(lane.overtaken, namespaces), now.Add(nativeMaxFailureTTL)
}

// race reads the list of all namespaces into whole and, where that has not answered after nativeHedgeAfter, each
// namespace as well: the first to have read everything is the answer and the other is stopped. A list that its
// namespaces overtook is not read for a while by a query of that many namespaces or fewer.
func (p *nativeProvider) race(ctx context.Context, lane *nativeLane, whole *nativeAttempt, readWhole func(context.Context) bool,
	eachNamespace func(context.Context) (*nativeAttempt, int)) (*nativeAttempt, int) {
	var reads sync.WaitGroup
	// As in the sweep, a panic in a read belongs to the caller of the query.
	var crash crashed
	defer crash.rethrow()
	defer reads.Wait()
	wholeCtx, stopWhole := context.WithCancel(ctx)
	defer stopWhole()
	answered := make(chan bool, 1)
	reads.Go(func() {
		handled := false
		defer func() { answered <- handled }()
		defer crash.catch()
		handled = readWhole(wholeCtx)
	})
	select {
	case handled := <-answered:
		crash.rethrow()
		if handled {
			return whole, 0
		}
		return eachNamespace(ctx)
	case <-time.After(nativeHedgeAfter):
	}
	namespacesCtx, stopNamespaces := context.WithCancel(ctx)
	defer stopNamespaces()
	type swept struct {
		attempt   *nativeAttempt
		unreached int
	}
	done := make(chan swept, 1)
	reads.Go(func() {
		var out swept
		defer func() { done <- out }()
		defer crash.catch()
		out.attempt, out.unreached = eachNamespace(namespacesCtx)
	})
	select {
	case handled := <-answered:
		crash.rethrow()
		if handled && whole.answered() {
			return whole, 0
		}
		each := <-done
		crash.rethrow()
		return each.attempt, each.unreached
	case each := <-done:
		crash.rethrow()
		if each.unreached == 0 && ctx.Err() == nil && each.attempt.answered() {
			p.overtook(lane, len(each.attempt.scans))
			return each.attempt, 0
		}
		handled := <-answered
		crash.rethrow()
		if handled && whole.answered() {
			return whole, 0
		}
		return each.attempt, each.unreached
	}
}

// nativeWholePage is one page of a list of all namespaces, as it was read at a time.
type nativeWholePage struct {
	at   time.Time
	body []byte
}

// wholeFetch lists all namespaces through the lane's client. A page that is being read, or was read less than
// nativeWholeFresh ago, answers every query of the connection: two readers of other rows cost one list. The request
// accepts gzip, which the transport unpacks, so that the budgets count what was unpacked.
func (p *nativeProvider) wholeFetch(lane *nativeLane, client rest.Interface) nativeFetch {
	direct := restFetch(client)
	return func(ctx context.Context, operation diag.ScanOperation, path, selector, continuation string) (io.ReadCloser, error) {
		p.mu.Lock()
		page, fresh := lane.whole[continuation]
		fresh = fresh && p.now().Sub(page.at) < nativeWholeFresh
		p.mu.Unlock()
		if fresh {
			return io.NopCloser(bytes.NewReader(page.body)), nil
		}
		at := p.now()
		body, err := p.page(ctx, lane, direct, nativeClusterBytes, operation, path, selector, continuation)
		if err != nil {
			return nil, err
		}
		p.mu.Lock()
		if lane.whole == nil {
			lane.whole = make(map[string]nativeWholePage)
		}
		lane.whole[continuation] = nativeWholePage{at: at, body: body}
		p.mu.Unlock()
		// Nobody may ask again: the page is not held past its use.
		time.AfterFunc(nativeWholeFresh, func() {
			p.mu.Lock()
			defer p.mu.Unlock()
			if held, ok := lane.whole[continuation]; ok && held.at.Equal(at) {
				delete(lane.whole, continuation)
			}
		})
		return io.NopCloser(bytes.NewReader(body)), nil
	}
}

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
		p.mu.Lock()
		lane.wholeBytes, lane.wholeAt = nativeClusterBytes-budget.bytes, p.now()
		p.mu.Unlock()
	case ctx.Err() != nil && !timedOut():
		// The caller left or the source was retired: the query returns that, and the server did nothing wrong.
	default:
		if ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) {
			err = context.DeadlineExceeded
		}
		// What could not be read is not answered from what was read of it.
		p.mu.Lock()
		lane.whole = nil
		p.mu.Unlock()
		// A list past its budget or its time is one that is too large to read whole: each namespace is read instead.
		outgrown := errors.Is(err, errNativeBudget) || errors.Is(err, context.DeadlineExceeded)
		if outgrown {
			p.readByNamespace(lane)
		} else {
			p.recordScanFailure(lane, key, err)
		}
		if outgrown || apierrors.IsForbidden(err) {
			return false
		}
	}
	return answer(err, true)
}
