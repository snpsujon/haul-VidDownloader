package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakeSite serves a release list and one helper file, like the Haul website.
func fakeSite(t *testing.T, ver string, body []byte, sum string, path string) *httptest.Server {
	t.Helper()
	if sum == "" {
		h := sha256.Sum256(body)
		sum = hex.EncodeToString(h[:])
	}
	mux := http.NewServeMux()
	var srv *httptest.Server
	mux.HandleFunc("/api/releases", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"helper": map[string]any{
			"version": ver,
			"builds": map[string]any{buildName(): map[string]any{
				"url": "https://elsewhere.example" + path, "size": len(body), "sha256": sum}},
		}})
	})
	mux.HandleFunc("/get/helper/", func(w http.ResponseWriter, r *http.Request) { w.Write(body) })
	mux.HandleFunc("/get/helper", func(w http.ResponseWriter, r *http.Request) { w.Write(body) })
	srv = httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func target(t *testing.T) string {
	p := filepath.Join(t.TempDir(), "haul-helper")
	os.WriteFile(p, []byte("old helper"), 0o755)
	return p
}

func TestSelfUpdateInstallsNewerHelper(t *testing.T) {
	body := []byte("binary haul-helper/99.0.0 stuff")
	site := fakeSite(t, "99.0.0", body, "", "/get/helper/x")
	p := target(t)
	v, err := selfUpdate(site.URL, p)
	if err != nil || v != "99.0.0" {
		t.Fatalf("got %q, %v", v, err)
	}
	if b, _ := os.ReadFile(p); string(b) != string(body) {
		t.Fatalf("not swapped in: %q", b)
	}
	if b, _ := os.ReadFile(p + ".old"); string(b) != "old helper" {
		t.Fatalf("old copy missing: %q", b)
	}
}

func TestSelfUpdateSkipsWhenCurrent(t *testing.T) {
	site := fakeSite(t, version, []byte("x"), "", "/get/helper")
	p := target(t)
	if v, err := selfUpdate(site.URL, p); err != nil || v != "" {
		t.Fatalf("got %q, %v", v, err)
	}
}

func TestSelfUpdateRefusesBadFiles(t *testing.T) {
	cases := map[string]*httptest.Server{
		"checksum":      fakeSite(t, "99.0.0", []byte("haul-helper/99.0.0"), strings.Repeat("0", 64), "/get/helper"),
		"wrong program": fakeSite(t, "99.0.0", []byte("not the helper"), "", "/get/helper"),
		"odd link":      fakeSite(t, "99.0.0", []byte("haul-helper/99.0.0"), "", "/files/evil"),
	}
	for name, site := range cases {
		p := target(t)
		if _, err := selfUpdate(site.URL, p); err == nil {
			t.Errorf("%s: expected an error", name)
		}
		if b, _ := os.ReadFile(p); string(b) != "old helper" {
			t.Errorf("%s: helper was replaced", name)
		}
		if _, err := os.Stat(p + ".new"); err == nil {
			t.Errorf("%s: left a .new file", name)
		}
	}
}

func TestNewerVersion(t *testing.T) {
	for _, c := range []struct {
		a, b string
		want bool
	}{{"0.8.0", "0.7.1", true}, {"0.10.0", "0.9.9", true}, {"0.7.1", "0.7.1", false}, {"0.7.0", "0.7.1", false}, {"", "0.1.0", false}} {
		if got := newerVersion(c.a, c.b); got != c.want {
			t.Errorf("newerVersion(%q, %q) = %v", c.a, c.b, got)
		}
	}
}
