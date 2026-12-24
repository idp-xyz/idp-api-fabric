package main

import (
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"testing"
)

// Every file of web/ is served by its name: a module left out of the list
// would leave the page without it.
func TestPortalServesEveryFileOfTheWorkbench(t *testing.T) {
	handler, err := newPortal("http://127.0.0.1:1")
	if err != nil {
		t.Fatal(err)
	}
	files, err := fs.ReadDir(web, "web")
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		if file.Name() == "index.html" || file.IsDir() {
			continue
		}
		got := httptest.NewRecorder()
		handler.ServeHTTP(got, httptest.NewRequest(http.MethodGet, "/"+file.Name(), nil))
		if got.Code != http.StatusOK {
			t.Errorf("GET /%s returned %d", file.Name(), got.Code)
		}
	}
}

// What publishing and the release board decide without a page is tested in
// JavaScript, where Node.js is installed.
func TestPortalPageLogic(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	out, err := exec.CommandContext(t.Context(), node, "--test", "testdata/publish_test.mjs", "testdata/board_test.mjs",
		"testdata/contract_test.mjs", "testdata/asset_test.mjs",
		"testdata/ingress_test.mjs", "testdata/publish_app_test.mjs").CombinedOutput()
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
}
