package operate

import (
	"context"
	"slices"
	"strconv"
	"strings"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/chart/common"
	chart "helm.sh/helm/v4/pkg/chart/v2"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// toRead has the process read a chart, and make no revision.
const toRead = "read"

const (
	maxContent      = 1 << 20
	maxDependencies = 256
)

// Contents is what a person reads of a chart before there is a release of it.
type Contents struct {
	Values, Readme string
	Dependencies   []Dependency
	// Large names what of it has more than 1 MiB, and is left out.
	Large []string
}

// Dependency is a subchart that a chart names.
type Dependency struct{ Name, Version, Repository, Condition string }

// ReadChart answers the contents of a package. It is opened in a process of its own.
func ReadChart(ctx context.Context, data []byte) (Contents, error) {
	out, err := alone(ctx, &task{Do: toRead, Package: data})
	if err != nil {
		return Contents{}, err
	}
	return out.Contents, nil
}

func alone(ctx context.Context, t *task) (*made, error) {
	out, _, at, err := confineTask(ctx, t, func(context.Context, []byte) ([]byte, error) { return nil, beyond("The chart asks for the cluster.") })
	switch {
	case err != nil:
		return nil, err
	case at != nil:
		return nil, sdk.NewError("RESOURCE_LIMIT", at.text)
	}
	for _, c := range out.Checks {
		if c.ID == "limits" {
			return nil, sdk.NewError("RESOURCE_LIMIT", c.Text)
		}
		if c.State == fail {
			return nil, sdk.NewError("UNSUPPORTED", c.Text)
		}
	}
	return out, nil
}

// open answers the package of the task when a person can read all of it.
func (m *maker) open() *chart.Chart {
	m.reach("package")
	c, problem := load(m.Package)
	if problem != "" {
		m.say(check{id: "chart", state: fail, text: problem})
		return nil
	}
	m.Package = nil
	if text := tooLargeToOpen(c); text != "" {
		m.say(check{id: "limits", state: fail, text: text})
		return nil
	}
	return c
}

// tooLargeToOpen looks at the chart with every subchart in it.
func tooLargeToOpen(c *chart.Chart) string {
	number, size := 0, 0
	var visit func(*chart.Chart) string
	visit = func(c *chart.Chart) string {
		for _, file := range c.Raw {
			if isAbout(file.Name) && len(file.Data) > maxChartFile {
				return "A chart in the package has a " + file.Name + " of more than 1 MiB."
			}
			size += len(file.Data)
		}
		if number += entries(c.Values); number > maxEntries {
			return "The values of the chart have more than " + strconv.Itoa(maxEntries) + " entries."
		}
		if size > chartLimits.Output {
			return "The package has more than " + strconv.Itoa(chartLimits.Output>>20) + " MiB of files."
		}
		for _, d := range c.Dependencies() {
			if text := visit(d); text != "" {
				return text
			}
		}
		return ""
	}
	return visit(c)
}

func (m *maker) read() {
	c := m.open()
	if c == nil {
		return
	}
	take := func(name string, data []byte) string {
		if len(data) > maxContent {
			m.Contents.Large = append(m.Contents.Large, name)
			return ""
		}
		return string(data)
	}
	if at := slices.IndexFunc(c.Raw, func(f *common.File) bool { return f.Name == "values.yaml" }); at >= 0 {
		m.Contents.Values = take("values.yaml", c.Raw[at].Data)
	}
	if at := slices.IndexFunc(c.Files, func(f *common.File) bool {
		return slices.Contains([]string{"readme.md", "readme.txt", "readme"}, strings.ToLower(f.Name))
	}); at >= 0 {
		m.Contents.Readme = manifests.Plain(take("README", c.Files[at].Data))
	}
	for _, d := range c.Metadata.Dependencies {
		if d == nil {
			continue
		}
		if len(m.Contents.Dependencies) == maxDependencies {
			m.Contents.Large = append(m.Contents.Large, "dependencies")
			break
		}
		m.Contents.Dependencies = append(m.Contents.Dependencies, Dependency{d.Name, d.Version, d.Repository, d.Condition})
	}
}
