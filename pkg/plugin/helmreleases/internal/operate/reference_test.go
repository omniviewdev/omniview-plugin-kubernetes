package operate

import "testing"

// The part of an address that can be a token comes masked, with a hash that names the source.
func TestAReferenceCanBeMasked(t *testing.T) {
	for text, good := range map[string]bool{
		"oci://ghcr.test/org/web": true, "oci://ghcr.test/***/charts~0123456789ab/web": true, "oci://ghcr.test/***~0123456789ab/web": true,
		"oci://ghcr.test/**/web": false, "oci://ghcr.test/a***/web": false, "oci://ghcr.test/charts~0123/web": false, "oci://***/web": false,
	} {
		if referenceText.MatchString(text) != good {
			t.Error(text)
		}
	}
}
