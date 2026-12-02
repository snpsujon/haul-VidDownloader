package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func testData(n int) []byte {
	b := make([]byte, n)
	rand.Read(b)
	return b
}

// rangeServer serves data with Range support; slow makes each response sleep a little per chunk.
func rangeServer(t *testing.T, data []byte, ranges bool, hits *int64, slow time.Duration) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt64(hits, 1)
		if r.URL.Query().Has("bytestart") {
			http.Error(w, "slice", 400)
			return
		}
		w.Header().Set("Content-Type", "video/mp4")
		w.Header().Set("ETag", `"v1"`)
		start, end := 0, len(data)-1
		if rg := r.Header.Get("Range"); ranges && rg != "" {
			spec := strings.TrimPrefix(rg, "bytes=")
			a, b, _ := strings.Cut(spec, "-")
			start, _ = strconv.Atoi(a)
			if b != "" {
				end, _ = strconv.Atoi(b)
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(data)))
			w.Header().Set("Content-Length", strconv.Itoa(end-start+1))
			w.WriteHeader(http.StatusPartialContent)
		} else {
			w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		}
		chunk := data[start : end+1]
		for len(chunk) > 0 {
			n := min(len(chunk), 64<<10)
			if _, err := w.Write(chunk[:n]); err != nil {
				return
			}
			chunk = chunk[n:]
			if slow > 0 {
				w.(http.Flusher).Flush()
				time.Sleep(slow)
			}
		}
	}))
}

func TestSegDownloadMultiPart(t *testing.T) {
	data := testData(5<<20 + 123)
	var hits int64
	srv := rangeServer(t, data, true, &hits, 0)
	defer srv.Close()
	tmp := t.TempDir()
	p, meta, err := segDownload(context.Background(), srv.URL+"/clip.mp4", map[string]string{"Cookie": "a=b"}, tmp, "file", 4, newProgress(""))
	if err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(p)
	if !bytes.Equal(got, data) {
		t.Fatalf("content differs: %d vs %d bytes", len(got), len(data))
	}
	if meta.ContentType != "video/mp4" {
		t.Fatalf("content type %q", meta.ContentType)
	}
	if hits < 5 { // probe + 4 parts
		t.Fatalf("expected parallel parts, got %d requests", hits)
	}
}

func TestSegDownloadNoRanges(t *testing.T) {
	data := testData(3<<20 + 7)
	var hits int64
	srv := rangeServer(t, data, false, &hits, 0)
	defer srv.Close()
	tmp := t.TempDir()
	p, _, err := segDownload(context.Background(), srv.URL+"/a.bin", nil, tmp, "file", 8, newProgress(""))
	if err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(p)
	if !bytes.Equal(got, data) {
		t.Fatal("content differs")
	}
	if hits != 2 { // probe + one connection
		t.Fatalf("want 2 requests, got %d", hits)
	}
}

func TestSegDownloadResume(t *testing.T) {
	data := testData(4 << 20)
	var hits int64
	srv := rangeServer(t, data, true, &hits, 30*time.Millisecond)
	defer srv.Close()
	tmp := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(150*time.Millisecond, cancel)
	_, _, err := segDownload(ctx, srv.URL+"/v.mp4", nil, tmp, "file", 4, newProgress(""))
	if err == nil {
		t.Fatal("expected the paused download to stop early")
	}
	st := loadState(filepath.Join(tmp, "file.state.json"))
	if st == nil {
		t.Fatal("no state saved")
	}
	var done int64
	for _, p := range st.Parts {
		done += p.Done
	}
	if done == 0 || done >= int64(len(data)) {
		t.Fatalf("unexpected saved progress %d", done)
	}
	prog := newProgress("")
	p, _, err := segDownload(context.Background(), srv.URL+"/v.mp4", nil, tmp, "file", 4, prog)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(p)
	if !bytes.Equal(got, data) {
		t.Fatal("resumed content differs")
	}
}

func TestWebPageRefused(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write([]byte("<html></html>"))
	}))
	defer srv.Close()
	_, _, err := segDownload(context.Background(), srv.URL+"/page", nil, t.TempDir(), "file", 4, newProgress(""))
	if err != errWebPage {
		t.Fatalf("want web page error, got %v", err)
	}
}

func TestCleanMediaURL(t *testing.T) {
	in := "https://video.xx.fbcdn.net/v/t42/abc.mp4?_nc_cat=1&bytestart=0&byteend=81234&oh=xyz"
	got := cleanMediaURL(in)
	if strings.Contains(got, "bytestart") || strings.Contains(got, "byteend") || !strings.Contains(got, "oh=xyz") || !strings.Contains(got, "_nc_cat=1") {
		t.Fatalf("got %s", got)
	}
	plain := "https://example.com/a.mp4?x=1"
	if cleanMediaURL(plain) != plain {
		t.Fatal("changed a link without slice params")
	}
}

func TestPickName(t *testing.T) {
	cases := []struct{ asked, disp, url, ct, want string }{
		{"My: video?", "", "https://x/a.mp4", "video/mp4", "My_ video_.mp4"},
		{"", `attachment; filename="report.pdf"`, "https://x/dl?id=3", "application/pdf", "report.pdf"},
		{"", `attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.docx`, "https://x/dl", "", "résumé.docx"},
		{"", "", "https://x/files/setup%20v2.exe?t=1", "application/octet-stream", "setup v2.exe"},
		{"", "", "https://x/download", "application/zip", "download.zip"},
		{"", "", "https://x/", "", "download"},
		{"CON", "", "", "", "_CON"},
	}
	for _, c := range cases {
		if got := pickName(c.asked, c.disp, c.url, c.ct); got != c.want {
			t.Errorf("pickName(%q,%q,%q,%q) = %q, want %q", c.asked, c.disp, c.url, c.ct, got, c.want)
		}
	}
	if got := videoName("Clip.webm"); got != "Clip.mp4" {
		t.Errorf("videoName = %q", got)
	}
}

func TestUniquePath(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "a.mp4"), nil, 0o644)
	os.WriteFile(filepath.Join(dir, "a (2).mp4"), nil, 0o644)
	if got := filepath.Base(uniquePath(dir, "a.mp4")); got != "a (3).mp4" {
		t.Fatalf("got %s", got)
	}
}

func TestFFmpegHeaderArgs(t *testing.T) {
	a := ffmpegHeaderArgs(map[string]string{"User-Agent": "UA", "Referer": "https://r/", "Bad\nKey": "x"})
	joined := strings.Join(a, "|")
	if !strings.Contains(joined, "-user_agent|UA") || !strings.Contains(joined, "Referer: https://r/\r\n") || strings.Contains(joined, "Bad") {
		t.Fatalf("got %q", joined)
	}
}
