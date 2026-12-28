package logs

import (
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// taggedFixture is resource data the way the host hands it over, made from plain values. Production
// code never converts generic maps.
func taggedFixture(raw any) *resourcev2.Value {
	if raw == nil {
		return nil
	}
	value := fixtureValue(raw)
	return &value
}

func fixtureValue(raw any) resourcev2.Value {
	value, err := resourcev2.ValueFromNative(raw)
	if err != nil {
		panic(err)
	}
	return value
}
