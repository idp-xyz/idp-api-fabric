package main

import (
	"os"
	"os/exec"
	"testing"
)

// What the tables, the time ranges and the audit filters decide without a page,
// where Node.js is installed. The second zone has days of 23 and 25 hours.
func TestPortalPartLogic(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	for _, zone := range []string{"Asia/Shanghai", "America/New_York"} {
		run := exec.CommandContext(t.Context(), node, "--test", "testdata/parts_test.mjs")
		run.Env = append(os.Environ(), "TZ="+zone)
		if out, err := run.CombinedOutput(); err != nil {
			t.Fatalf("TZ=%s: %v\n%s", zone, err, out)
		}
	}
}
