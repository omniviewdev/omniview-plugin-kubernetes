package resourcers

import (
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
)

func TestNativeEventSelectorPreservesIncarnation(t *testing.T) {
	request := resource.GetRequest{Reference: resource.ResourceReference{Address: resource.ResourceAddress{ID: "native-name"}}}
	assert.Equal(t, "involvedObject.name=native-name,involvedObject.kind=Deployment", nativeEventSelector(request, "Deployment"))
	uid := "native-uid"
	request.Reference.Incarnation = &uid
	assert.Equal(t, "involvedObject.name=native-name,involvedObject.kind=Deployment,involvedObject.uid=native-uid", nativeEventSelector(request, "Deployment"))
}
