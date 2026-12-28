package manifests

import "k8s.io/apimachinery/pkg/api/resource"

// boundsOf adds up what the running containers of a Pod ask for ("requests") or may use at most ("limits"). A
// resource is there only where every one of them says it, or the Pod says it for all of them, and a limit of 0 is none.
func boundsOf(pod map[string]any, field string) map[string]float64 {
	running := listAt(pod, "spec", "containers")
	for _, value := range listAt(pod, "spec", "initContainers") {
		if container, _ := value.(map[string]any); container["restartPolicy"] == "Always" { // It runs beside them.
			running = append(running[:len(running):len(running)], value)
		}
	}
	out := make(map[string]float64, 2)
	for _, name := range []string{"cpu", "memory"} {
		if whole, ok := amountAt(pod, "spec", "resources", field, name); ok {
			if whole > 0 {
				out[name] = whole
			}
			continue
		}
		sum, all := 0.0, len(running) != 0
		for _, value := range running {
			container, _ := value.(map[string]any)
			amount, ok := amountAt(container, "resources", field, name)
			all = all && ok && (amount > 0 || field != "limits")
			sum += amount
		}
		if all && sum > 0 {
			out[name] = sum
		}
	}
	return out
}

func amountAt(object map[string]any, path ...string) (float64, bool) {
	text := textAt(object, path...)
	if text == "" {
		return 0, false
	}
	amount, err := resource.ParseQuantity(text)
	if err != nil {
		return 0, false
	}
	return amount.AsApproximateFloat64(), true
}

func amountFields(amounts map[string]float64) map[string]any {
	out := make(map[string]any, len(amounts))
	for name, amount := range amounts {
		out[name] = amount
	}
	return out
}
