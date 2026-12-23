package main

import (
	"os/exec"
	"testing"
)

// What the pages of who uses an API decide without a page, where Node.js is
// installed.
func TestPortalUsageLogic(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	if out, err := exec.CommandContext(t.Context(), node, "--test", "testdata/usage_test.mjs").CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
}
