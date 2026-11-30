package resource

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
)

// The read has one public contract, written in TypeScript: `serviceNeighbors` in ui/extension-points/index.ts is the type a contributor builds against and the manifest's `read` is made from it.
// The provider that answers it is Go. This test reads the TypeScript and holds the operation the provider registers, and the keys of every row it can make, to it, so that neither can change alone.
func TestServiceNeighborsReadIsTheOnePublishedByTheExtensionPointsPackage(t *testing.T) {
	source, err := os.ReadFile(filepath.Join("..", "..", "..", "ui", "extension-points", "index.ts"))
	require.NoError(t, err)
	read := regexp.MustCompile(`(?s)defineRead\(\s*'([^']+)',\s*\{\s*row:\s*\{(.*?)\}`).FindSubmatch(source)
	require.NotNil(t, read, "ui/extension-points/index.ts declares the Service neighbors read")
	fields := map[string]string{}
	for _, field := range regexp.MustCompile(`(\w+):\s*'(\w+)'`).FindAllSubmatch(read[2], -1) {
		fields[string(field[1])] = string(field[2])
	}
	require.NotEmpty(t, fields, "the declared row has fields")

	t.Run("the provider registers the declared operation on a Service", func(t *testing.T) {
		registration := serviceNeighborsRegistration()
		require.Equal(t, string(read[1]), registration.Operation)
		require.Equal(t, neighborServiceType, registration.RootType)
	})

	t.Run("every kind of row has the declared fields and no other, each a string", func(t *testing.T) {
		uid := "service-uid"
		root := resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "service-identity", Type: neighborServiceType, ID: "service"}, Incarnation: &uid}
		s := &neighborSnapshot{root: root, namespace: "space"}
		for kind := range serviceEdgeFields {
			s.edges = append(s.edges, serviceEdge{kind: serviceEdgeKind(kind), name: "neighbor", proof: s.rootID()})
		}
		page := s.page()
		require.Len(t, page.Rows, len(serviceEdgeFields))
		for _, row := range page.Rows {
			require.Len(t, row.Row, len(fields), "%v", row.Row)
			for name, tag := range fields {
				require.Equal(t, "string", tag, "the TypeScript declares %s as %s: the provider answers strings", name, tag)
				require.Contains(t, row.Row, name)
				require.IsType(t, "", row.Row[name])
			}
		}
	})
}
