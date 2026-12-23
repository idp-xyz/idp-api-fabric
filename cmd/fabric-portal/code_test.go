package main

import (
	"os/exec"
	"testing"
)

// The colouring of source text reads untrusted input, so it is tested apart
// from any page, where Node.js is installed.
func TestPortalCodeTokens(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	out, err := exec.CommandContext(t.Context(), node, "--test", "testdata/code_test.mjs").CombinedOutput()
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
}
