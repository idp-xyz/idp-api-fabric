package main

import (
	"os/exec"
	"testing"
)

// What the map, the activity and the permission views decide without a page is
// tested in JavaScript, where Node.js is installed.
func TestPortalViewLogic(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	out, err := exec.CommandContext(t.Context(), node, "--test", "testdata/views_test.mjs").CombinedOutput()
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
}
