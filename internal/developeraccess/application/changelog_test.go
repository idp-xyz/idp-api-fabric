package application

import (
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/developeraccess/ports"
)

func TestAChangeSaysWhatItDoesAndWhereItIs(t *testing.T) {
	for _, c := range []struct {
		classification, code, pointer    string
		category                         ChangeCategory
		path, method, channel, operation string
	}{
		{"BREAKING", "PATH_REMOVED", "/paths/~1parcels~1{id}", Breaking, "/parcels/{id}", "", "", ""},
		{"BREAKING", "PARAMETER_REQUIRED", "/paths/~1parcels/get/parameters", Breaking, "/parcels", "GET", "", ""},
		{"COMPATIBLE", "OPTIONAL_PARAMETER", "/paths/~1parcels/parameters", Added, "/parcels", "", "", ""},
		{"UNKNOWN", "CHANNEL_ADDED", "/channels/parcel.shipped", Added, "", "", "parcel.shipped", ""},
		{"UNKNOWN", "OPERATION_ADDED", "/operations/publish", Added, "", "", "", "publish"},
		{"UNKNOWN", "COMPONENTS_CHANGED", "/components", Other, "", "", "", ""},
		{"RISKY", "PATH_MAY_OVERLAP", "", Other, "", "", "", ""},
	} {
		got := detailOf(ports.ContractChange{Classification: c.classification, Code: c.code, Pointer: c.pointer})
		if got.Category != c.category || got.Path != c.path || got.Method != c.method || got.Channel != c.channel || got.Operation != c.operation {
			t.Errorf("%s at %q: %+v", c.code, c.pointer, got)
		}
	}
}
