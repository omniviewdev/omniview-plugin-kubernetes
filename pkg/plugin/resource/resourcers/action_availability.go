package resourcers

import sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"

// Compare against true in both directions so an omitted Kubernetes flag is unset.
func specFlagAvailability(representation, field, op, reason string) *sdkaction.Availability {
	return &sdkaction.Availability{
		Representation: representation,
		When: []sdkaction.Condition{{
			Field: []string{"spec", field},
			Op:    op,
			Value: &sdkaction.Scalar{Kind: "bool", Bool: true},
		}},
		Reason: reason,
	}
}
