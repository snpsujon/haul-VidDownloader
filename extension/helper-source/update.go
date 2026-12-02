package main

// Self-update: the extension asks, the helper fetches the newest build of itself from the Haul
// website, checks it against the SHA-256 the site lists, and swaps it in. The browser starts the
// new file the next time it connects.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// siteURL is where updates come from. HAUL_SITE overrides it, for testing against a local copy.
func siteURL() string {
	if s := strings.TrimRight(os.Getenv("HAUL_SITE"), "/"); s != "" {
		return s
	}
	return "https://stackforge-pro.xyz"
}

// buildName is this helper's name in the site's release list.
func buildName() string {
	switch {
	case runtime.GOOS == "windows":
		return "windows"
	case runtime.GOOS == "darwin":
		return "mac"
	case runtime.GOARCH == "arm64":
		return "linux-arm64"
	default:
		return "linux-x64"
	}
}

type helperRelease struct {
	Helper *struct {
		Version string `json:"version"`
		Builds  map[string]struct {
			URL    string `json:"url"`
			Size   int64  `json:"size"`
			SHA256 string `json:"sha256"`
		} `json:"builds"`
	} `json:"helper"`
}

type available struct {
	Version, URL, SHA256 string
	Size                 int64
}

// latestHelper asks the site which helper is newest. It returns nil when this one is up to date.
func latestHelper(site string) (*available, error) {
	client := &http.Client{Timeout: 30 * time.Second}
	req, _ := http.NewRequest("GET", site+"/api/releases", nil)
	req.Header.Set("User-Agent", "haul-helper/"+version)
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("couldn't reach %s", site)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("%s answered %s", site, resp.Status)
	}
	var r helperRelease
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&r); err != nil {
		return nil, fmt.Errorf("couldn't read the release list")
	}
	if r.Helper == nil || !newerVersion(r.Helper.Version, version) {
		return nil, nil
	}
	b, ok := r.Helper.Builds[buildName()]
	if !ok || b.URL == "" || len(b.SHA256) != 64 {
		return nil, fmt.Errorf("helper %s isn't on the site for this computer yet", r.Helper.Version)
	}
	// Only ever download from the site itself: keep the link's path, not its host.
	u, err := url.Parse(b.URL)
	if err != nil || !strings.HasPrefix(u.Path, "/get/helper") {
		return nil, fmt.Errorf("the site gave an unexpected update link")
	}
	return &available{Version: r.Helper.Version, URL: site + u.Path, SHA256: strings.ToLower(b.SHA256), Size: b.Size}, nil
}

// selfUpdate downloads and installs a newer helper. It returns the new version, or "" if this one
// is already the newest. The running helper keeps working until it exits.
func selfUpdate(site, self string) (string, error) {
	a, err := latestHelper(site)
	if err != nil || a == nil {
		return "", err
	}
	tmp := self + ".new"
	defer os.Remove(tmp)
	if err := fetchChecked(a, tmp); err != nil {
		return "", err
	}
	if err := swapIn(tmp, self); err != nil {
		return "", fmt.Errorf("couldn't replace the helper: %w", err)
	}
	return a.Version, nil
}

// fetchChecked downloads a.URL to dest and makes sure it is the file the site described.
func fetchChecked(a *available, dest string) error {
	client := &http.Client{Timeout: 15 * time.Minute}
	req, _ := http.NewRequest("GET", a.URL, nil)
	req.Header.Set("User-Agent", "haul-helper/"+version)
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("the download failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("the download failed: %s", resp.Status)
	}
	f, err := os.OpenFile(dest, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	h := sha256.New()
	limit := int64(200 << 20)
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(resp.Body, limit))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return fmt.Errorf("the download failed: %w", err)
	}
	if (a.Size > 0 && n != a.Size) || hex.EncodeToString(h.Sum(nil)) != a.SHA256 {
		return fmt.Errorf("the downloaded helper didn't match the site's checksum, so it wasn't installed")
	}
	// The same check the website does: the file must say it is that helper version.
	body, err := os.ReadFile(dest)
	if err != nil || !bytes.Contains(body, []byte("haul-helper/"+a.Version)) {
		return fmt.Errorf("the downloaded file isn't helper %s, so it wasn't installed", a.Version)
	}
	return os.Chmod(dest, 0o755)
}

// swapIn puts the new file in place of the running one. Windows won't overwrite a running
// program but lets it be renamed, so the old one moves aside and is removed on the next start.
func swapIn(newFile, target string) error {
	old := target + ".old"
	os.Remove(old)
	if err := os.Rename(target, old); err != nil {
		return err
	}
	if err := os.Rename(newFile, target); err != nil {
		os.Rename(old, target) // put the working one back
		return err
	}
	return nil
}

// executable is the path of the running helper, with links followed.
func executable() (string, error) {
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	if p, err := filepath.EvalSymlinks(self); err == nil {
		self = p
	}
	return self, nil
}

// removeOldCopy deletes the copy a previous update moved aside, once nothing runs it.
func removeOldCopy() {
	if self, err := executable(); err == nil {
		os.Remove(self + ".old")
	}
}

// newerVersion tells whether version a is newer than b ("0.10.0" is newer than "0.9.1").
func newerVersion(a, b string) bool {
	pa, pb := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(pa) || i < len(pb); i++ {
		var x, y int
		if i < len(pa) {
			x, _ = strconv.Atoi(pa[i])
		}
		if i < len(pb) {
			y, _ = strconv.Atoi(pb[i])
		}
		if x != y {
			return x > y
		}
	}
	return false
}
