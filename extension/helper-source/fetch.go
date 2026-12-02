package main

// Direct downloads ("fetch"): plain files, HLS playlists and separate DASH video + audio files the
// extension found on a page. Files are fetched over several connections at once, and the parts are
// kept in <folder>/.haul-tmp/<id>/ so a paused, dropped or restarted download carries on where it stopped.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	maxFetchJobs       = 3
	defaultConnections = 8
	maxConnections     = 16
	minPartSize        = 1 << 20 // don't split files into parts smaller than this
	maxRetries         = 5
)

type fetchJob struct {
	cancel context.CancelFunc
	mu     sync.Mutex
	reason string // "pause" or "cancel" once stopped by the user
}

var (
	fetchMu    sync.Mutex
	fetchJobs  = map[string]*fetchJob{}
	fetchSlots = make(chan struct{}, maxFetchJobs)
	// httpClient has no overall timeout (files can be big); stalls are caught by stallTimeout.
	httpClient = &http.Client{Transport: &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		MaxIdleConnsPerHost:   maxConnections,
		ResponseHeaderTimeout: 30 * time.Second,
		TLSHandshakeTimeout:   20 * time.Second,
	}}
	stallTimeout = 60 * time.Second
	retryDelay   = func(attempt int) time.Duration { return time.Duration(attempt*attempt) * time.Second }
)

var (
	errWebPage = errors.New("That link opens a web page, not a file.")
	errExpired = errors.New("The link expired. Start the download again from the page.")
)

// stopFetch pauses or cancels a direct download. It reports whether id was one.
func stopFetch(id, reason string) bool {
	fetchMu.Lock()
	j := fetchJobs[id]
	fetchMu.Unlock()
	if j == nil {
		return false
	}
	j.mu.Lock()
	if j.reason == "" {
		j.reason = reason
	}
	j.mu.Unlock()
	j.cancel()
	return true
}

func fetchCount() int {
	fetchMu.Lock()
	defer fetchMu.Unlock()
	return len(fetchJobs)
}

func cancelAllFetches() {
	fetchMu.Lock()
	defer fetchMu.Unlock()
	for _, j := range fetchJobs {
		j.mu.Lock()
		if j.reason == "" {
			j.reason = "pause" // keep the parts: the browser closing isn't the user cancelling
		}
		j.mu.Unlock()
		j.cancel()
	}
}

func runFetch(m message) {
	fail := func(msg string) { send(out{"type": "error", "id": m.ID, "message": msg}) }
	if m.ID == "" || strings.ContainsAny(m.ID, `/\.:`) {
		fail("Bad download id.")
		return
	}
	if !isWebURL(m.URL) || (m.AudioURL != "" && !isWebURL(m.AudioURL)) {
		fail("That isn't a web link.")
		return
	}
	dir, err := folderFor(m.Folder)
	if err != nil {
		fail("Can't use the save folder: " + err.Error())
		return
	}

	ctx, cancel := context.WithCancel(context.Background())
	j := &fetchJob{cancel: cancel}
	fetchMu.Lock()
	if fetchJobs[m.ID] != nil {
		fetchMu.Unlock()
		cancel()
		return // already running
	}
	fetchJobs[m.ID] = j
	fetchMu.Unlock()
	defer func() {
		cancel()
		fetchMu.Lock()
		delete(fetchJobs, m.ID)
		fetchMu.Unlock()
	}()

	select {
	case fetchSlots <- struct{}{}:
	default:
		send(out{"type": "queued", "id": m.ID})
		select {
		case fetchSlots <- struct{}{}:
		case <-ctx.Done():
			finishStopped(m, j, dir)
			return
		}
	}
	defer func() { <-fetchSlots }()

	log.Printf("fetch %s %s %s", m.ID, m.Kind, redactURL(m.URL))
	tmp := filepath.Join(dir, ".haul-tmp", m.ID)
	if err := os.MkdirAll(tmp, 0o755); err != nil {
		fail("Can't use the save folder: " + err.Error())
		return
	}
	file, err := doFetch(ctx, m, dir, tmp)
	if ctx.Err() != nil {
		finishStopped(m, j, dir)
		return
	}
	if err != nil {
		log.Printf("fetch %s failed: %v", m.ID, err)
		if errors.Is(err, errExpired) || errors.Is(err, errWebPage) {
			// Parts of an expired or wrong link are no use.
			removeTmp(dir, m.ID)
		}
		fail(err.Error())
		return
	}
	removeTmp(dir, m.ID)
	log.Printf("fetch done %s %s", m.ID, file)
	send(out{"type": "done", "id": m.ID, "file": file, "saved": dir})
}

func finishStopped(m message, j *fetchJob, dir string) {
	j.mu.Lock()
	reason := j.reason
	j.mu.Unlock()
	if reason == "cancel" {
		removeTmp(dir, m.ID)
		send(out{"type": "cancelled", "id": m.ID})
		return
	}
	send(out{"type": "paused", "id": m.ID})
}

func removeTmp(dir, id string) {
	os.RemoveAll(filepath.Join(dir, ".haul-tmp", id))
	os.Remove(filepath.Join(dir, ".haul-tmp")) // only succeeds once empty
}

func isWebURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
}

// redactURL keeps query strings (which often hold tokens) out of the log.
func redactURL(s string) string {
	if i := strings.IndexAny(s, "?#"); i >= 0 {
		return s[:i] + "?…"
	}
	return s
}

func doFetch(ctx context.Context, m message, dir, tmp string) (string, error) {
	kind := m.Kind
	if kind == "" || kind == "auto" {
		kind = "file"
		if isHLSURL(m.URL) {
			kind = "hls"
		}
	}
	if kind == "dash" && m.AudioURL == "" {
		kind = "file"
	}
	conns := m.Connections
	if conns <= 0 {
		conns = defaultConnections
	}
	conns = min(conns, maxConnections)

	switch kind {
	case "hls":
		return fetchHLS(ctx, m, dir, tmp, nil)
	case "dash":
		prog := newProgress(m.ID)
		defer prog.stop()
		name := videoName(m.Name)
		send(out{"type": "title", "id": m.ID, "title": name})
		var vPath, aPath string
		var vErr, aErr error
		var wg sync.WaitGroup
		wg.Add(2)
		sub, cancel := context.WithCancel(ctx)
		defer cancel()
		go func() {
			defer wg.Done()
			vPath, _, vErr = segDownload(sub, cleanMediaURL(m.URL), m.Headers, tmp, "video", conns, prog)
			if vErr != nil {
				cancel()
			}
		}()
		go func() {
			defer wg.Done()
			aPath, _, aErr = segDownload(sub, cleanMediaURL(m.AudioURL), m.Headers, tmp, "audio", conns, prog)
			if aErr != nil {
				cancel()
			}
		}()
		wg.Wait()
		if err := firstReal(vErr, aErr); err != nil {
			return "", err
		}
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		prog.stop()
		send(out{"type": "processing", "id": m.ID})
		merged := filepath.Join(tmp, "merged.mp4")
		c := exec.CommandContext(ctx, ffmpegPath(), "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
			"-i", vPath, "-i", aPath, "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-movflags", "+faststart", merged)
		hide(c)
		if b, err := c.CombinedOutput(); err != nil {
			if ctx.Err() != nil {
				return "", ctx.Err()
			}
			log.Printf("merge failed: %s", strings.TrimSpace(string(b)))
			return "", errors.New("FFmpeg couldn't join the video and audio.")
		}
		return moveInto(merged, dir, name)
	default:
		prog := newProgress(m.ID)
		defer prog.stop()
		u := cleanMediaURL(m.URL)
		part, meta, err := segDownload(ctx, u, m.Headers, tmp, "file", conns, prog)
		if errors.Is(err, errIsHLS) {
			prog.stop()
			return fetchHLS(ctx, m, dir, tmp, nil)
		}
		if err != nil {
			return "", err
		}
		name := pickName(m.Name, meta.Disposition, u, meta.ContentType)
		return moveInto(part, dir, name)
	}
}

// firstReal returns the first error that isn't just the other half being stopped because of it.
func firstReal(errs ...error) error {
	var stopped error
	for _, e := range errs {
		if e == nil {
			continue
		}
		if errors.Is(e, context.Canceled) {
			stopped = e
			continue
		}
		return e
	}
	return stopped
}

func isHLSURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && strings.HasSuffix(strings.ToLower(u.Path), ".m3u8")
}

// cleanMediaURL drops bytestart/byteend, which Facebook and Instagram add to their CDN links to ask
// for one slice of the file. Without them the server sends the whole file.
func cleanMediaURL(s string) string {
	u, err := url.Parse(s)
	if err != nil {
		return s
	}
	q := u.Query()
	if !q.Has("bytestart") && !q.Has("byteend") {
		return s
	}
	q.Del("bytestart")
	q.Del("byteend")
	u.RawQuery = q.Encode()
	return u.String()
}

// moveInto moves a finished file into dir under a name no other file there has.
func moveInto(src, dir, name string) (string, error) {
	for i := 0; i < 5; i++ {
		dst := uniquePath(dir, name)
		if err := os.Rename(src, dst); err == nil {
			return dst, nil
		} else if i == 4 {
			return "", fmt.Errorf("couldn't save the file: %v", err)
		}
		time.Sleep(200 * time.Millisecond) // antivirus scanners sometimes hold new files for a moment
	}
	return "", errors.New("couldn't save the file")
}

func uniquePath(dir, name string) string {
	p := filepath.Join(dir, name)
	if _, err := os.Stat(p); err != nil {
		return p
	}
	ext := filepath.Ext(name)
	base := strings.TrimSuffix(name, ext)
	for n := 2; ; n++ {
		p = filepath.Join(dir, fmt.Sprintf("%s (%d)%s", base, n, ext))
		if _, err := os.Stat(p); err != nil {
			return p
		}
	}
}

// ---- File names ----

var (
	badNameChars = regexp.MustCompile(`[<>:"/\\|?*\x00-\x1f]+`)
	reservedName = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$`)
)

var extByType = map[string]string{
	"video/mp4": ".mp4", "video/webm": ".webm", "video/x-matroska": ".mkv", "video/quicktime": ".mov",
	"video/mp2t": ".ts", "video/x-flv": ".flv", "audio/mp4": ".m4a", "audio/mpeg": ".mp3", "audio/webm": ".webm",
	"audio/ogg": ".ogg", "audio/aac": ".aac", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/flac": ".flac",
	"application/pdf": ".pdf", "application/zip": ".zip", "application/x-zip-compressed": ".zip",
	"application/x-rar-compressed": ".rar", "application/vnd.rar": ".rar", "application/x-7z-compressed": ".7z",
	"application/gzip": ".gz", "application/x-msdownload": ".exe", "application/x-msi": ".msi",
	"application/vnd.android.package-archive": ".apk", "application/x-apple-diskimage": ".dmg",
	"image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp", "image/svg+xml": ".svg",
	"text/plain": ".txt", "application/json": ".json", "text/csv": ".csv",
	"application/msword": ".doc", "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
	"application/vnd.ms-excel": ".xls", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
}

// sanitizeName makes s safe as a Windows, macOS and Linux file name ("" if nothing is left).
func sanitizeName(s string) string {
	s = badNameChars.ReplaceAllString(s, "_")
	s = strings.Trim(s, " .")
	if len(s) > 150 {
		ext := filepath.Ext(s)
		if len(ext) > 10 {
			ext = ""
		}
		cut := 150 - len(ext)
		for cut > 0 && !utf8Start(s[cut]) {
			cut--
		}
		s = strings.TrimRight(s[:cut], " .") + ext
	}
	if reservedName.MatchString(s) {
		s = "_" + s
	}
	return s
}

func utf8Start(b byte) bool { return b&0xC0 != 0x80 }

// pickName chooses a file name: the one asked for, else the server's, else the link's, with an
// extension from the content type when it has none.
func pickName(asked, disposition, rawURL, contentType string) string {
	name := sanitizeName(asked)
	if name == "" && disposition != "" {
		if _, params, err := mime.ParseMediaType(disposition); err == nil {
			name = sanitizeName(params["filename"])
		}
	}
	if name == "" {
		if u, err := url.Parse(rawURL); err == nil {
			if base, err := url.PathUnescape(path.Base(u.Path)); err == nil && base != "/" && base != "." {
				name = sanitizeName(base)
			}
		}
	}
	if name == "" {
		name = "download"
	}
	if filepath.Ext(name) == "" || len(filepath.Ext(name)) > 6 {
		ct, _, _ := mime.ParseMediaType(contentType)
		if ext, ok := extByType[ct]; ok {
			name += ext
		} else if exts, _ := mime.ExtensionsByType(ct); len(exts) > 0 && ct != "application/octet-stream" {
			name += exts[0]
		}
	}
	return name
}

// videoName is the name for a merged or HLS video: the asked name with .mp4.
func videoName(asked string) string {
	name := sanitizeName(asked)
	if name == "" {
		name = "video"
	}
	if ext := strings.ToLower(filepath.Ext(name)); ext != "" && len(ext) <= 6 {
		name = strings.TrimSuffix(name, filepath.Ext(name))
	}
	return sanitizeName(name) + ".mp4"
}

// ---- Segmented download ----

type part struct {
	Start int64 `json:"start"`
	End   int64 `json:"end"` // inclusive; -1 when the size is unknown
	Done  int64 `json:"done"`
}

type fetchState struct {
	URL          string  `json:"url"`
	Size         int64   `json:"size"`
	ETag         string  `json:"etag,omitempty"`
	LastModified string  `json:"lastModified,omitempty"`
	Ranges       bool    `json:"ranges"`
	ContentType  string  `json:"contentType,omitempty"`
	Disposition  string  `json:"disposition,omitempty"`
	Parts        []*part `json:"parts"`
}

type fileMeta struct {
	ContentType string
	Disposition string
	Size        int64
}

var errIsHLS = errors.New("hls playlist")

func newRequest(ctx context.Context, u string, headers map[string]string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	for k, v := range headers {
		if k == "" || strings.ContainsAny(k, "\r\n:") || strings.ContainsAny(v, "\r\n") {
			continue
		}
		req.Header.Set(k, v)
	}
	if req.Header.Get("User-Agent") == "" {
		req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36")
	}
	req.Header.Set("Accept-Encoding", "identity") // byte ranges must be of the file itself
	return req, nil
}

func statusError(code int, resumed bool) error {
	if (code == 403 || code == 410) && resumed {
		return errExpired
	}
	switch code {
	case 401, 403:
		return errors.New("The site refused the download (it may need you to be signed in, or the link expired).")
	case 404:
		return errors.New("The file isn't there any more (the site answered 404).")
	case 410:
		return errExpired
	}
	return fmt.Errorf("The site answered with an error (%d).", code)
}

// probe asks for the first byte to learn the size and whether the server can send parts.
func probe(ctx context.Context, u string, headers map[string]string, resumed bool) (*fetchState, error) {
	req, err := newRequest(ctx, u, headers)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Range", "bytes=0-0")
	res, err := httpClient.Do(req)
	if err != nil {
		return nil, netError(err)
	}
	defer res.Body.Close()
	io.CopyN(io.Discard, res.Body, 64<<10)
	st := &fetchState{
		URL: u, Size: -1,
		ETag: res.Header.Get("ETag"), LastModified: res.Header.Get("Last-Modified"),
		ContentType: res.Header.Get("Content-Type"), Disposition: res.Header.Get("Content-Disposition"),
	}
	switch res.StatusCode {
	case http.StatusPartialContent:
		st.Ranges = true
		if cr := res.Header.Get("Content-Range"); cr != "" {
			if i := strings.LastIndex(cr, "/"); i >= 0 {
				if n, err := strconv.ParseInt(strings.TrimSpace(cr[i+1:]), 10, 64); err == nil {
					st.Size = n
				}
			}
		}
		if st.Size < 0 {
			st.Ranges = false
		}
	case http.StatusOK:
		st.Size = res.ContentLength
	case http.StatusRequestedRangeNotSatisfiable:
		st.Size = 0 // empty file
	default:
		return nil, statusError(res.StatusCode, resumed)
	}
	ct, _, _ := mime.ParseMediaType(st.ContentType)
	if ct == "application/vnd.apple.mpegurl" || ct == "application/x-mpegurl" || ct == "audio/mpegurl" || ct == "audio/x-mpegurl" {
		return st, errIsHLS
	}
	if ct == "text/html" || ct == "application/xhtml+xml" {
		return st, errWebPage
	}
	return st, nil
}

func netError(err error) error {
	if errors.Is(err, context.Canceled) {
		return err
	}
	log.Printf("network: %v", err)
	return errors.New("Couldn't reach the site. Check your connection.")
}

func (st *fetchState) same(o *fetchState) bool {
	return st.Size == o.Size && st.Ranges == o.Ranges && st.ETag == o.ETag && st.LastModified == o.LastModified && len(st.Parts) > 0
}

func loadState(p string) *fetchState {
	b, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	var st fetchState
	if json.Unmarshal(b, &st) != nil {
		return nil
	}
	return &st
}

func (st *fetchState) save(p string) {
	snap := *st
	snap.Parts = make([]*part, len(st.Parts))
	for i, pt := range st.Parts {
		snap.Parts[i] = &part{Start: pt.Start, End: pt.End, Done: atomic.LoadInt64(&pt.Done)}
	}
	b, _ := json.Marshal(&snap)
	tmp := p + ".new"
	if os.WriteFile(tmp, b, 0o644) == nil {
		os.Rename(tmp, p)
	}
}

func splitParts(size int64, n int) []*part {
	if size <= 0 {
		return []*part{{Start: 0, End: -1}}
	}
	if max := int((size + minPartSize - 1) / minPartSize); n > max {
		n = max
	}
	n = max(n, 1)
	each := size / int64(n)
	parts := make([]*part, n)
	for i := range parts {
		start := int64(i) * each
		end := start + each - 1
		if i == n-1 {
			end = size - 1
		}
		parts[i] = &part{Start: start, End: end}
	}
	return parts
}

// segDownload fetches u into <tmp>/<tag>.part over up to conns connections and returns its path.
func segDownload(ctx context.Context, u string, headers map[string]string, tmp, tag string, conns int, prog *progress) (string, fileMeta, error) {
	statePath := filepath.Join(tmp, tag+".state.json")
	partPath := filepath.Join(tmp, tag+".part")
	old := loadState(statePath)
	resumed := old != nil
	st, err := probe(ctx, u, headers, resumed)
	if err != nil {
		return "", fileMeta{}, err
	}
	meta := fileMeta{ContentType: st.ContentType, Disposition: st.Disposition, Size: st.Size}
	if old != nil && old.Ranges && st.same(old) {
		st.Parts = old.Parts
	} else {
		if old != nil {
			log.Printf("%s: file changed on the server or can't resume; starting over", tag)
		}
		if st.Ranges {
			st.Parts = splitParts(st.Size, conns)
		} else {
			st.Parts = []*part{{Start: 0, End: st.Size - 1}}
			if st.Size <= 0 {
				st.Parts[0].End = -1
			}
		}
		os.Remove(partPath)
	}
	f, err := os.OpenFile(partPath, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return "", meta, fmt.Errorf("couldn't write the file: %v", err)
	}
	defer f.Close()
	if st.Size > 0 {
		if fi, _ := f.Stat(); fi != nil && fi.Size() != st.Size {
			if err := f.Truncate(st.Size); err != nil {
				return "", meta, fmt.Errorf("not enough room for the file: %v", err)
			}
		}
	}
	if !st.Ranges {
		// Without ranges a dropped download has to start over.
		st.Parts[0].Done = 0
		f.Truncate(0)
		if st.Size > 0 {
			f.Truncate(st.Size)
		}
	}
	var already int64
	for _, p := range st.Parts {
		already += p.Done
	}
	prog.addTotal(st.Size, already)
	st.save(statePath)

	saverDone := make(chan struct{})
	go func() {
		t := time.NewTicker(time.Second)
		defer t.Stop()
		for {
			select {
			case <-t.C:
				st.save(statePath)
			case <-saverDone:
				return
			}
		}
	}()

	sub, cancel := context.WithCancel(ctx)
	defer cancel()
	errs := make(chan error, len(st.Parts))
	for _, p := range st.Parts {
		go func(p *part) {
			err := fetchPart(sub, u, headers, f, p, st.Ranges, prog)
			if err != nil {
				cancel()
			}
			errs <- err
		}(p)
	}
	var all []error
	for range st.Parts {
		all = append(all, <-errs)
	}
	close(saverDone)
	st.save(statePath)
	if err := firstReal(all...); err != nil {
		if ctx.Err() != nil {
			return "", meta, ctx.Err()
		}
		return "", meta, err
	}
	if st.Size < 0 {
		// The size wasn't known up front: the file is as long as what arrived.
		f.Truncate(atomic.LoadInt64(&st.Parts[0].Done))
	}
	f.Close()
	return partPath, meta, nil
}

func fetchPart(ctx context.Context, u string, headers map[string]string, f *os.File, p *part, ranges bool, prog *progress) error {
	failures := 0
	for {
		done := atomic.LoadInt64(&p.Done)
		if p.End >= 0 && p.Start+done > p.End {
			return nil
		}
		err, progressed := fetchPartOnce(ctx, u, headers, f, p, ranges, prog)
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		var fatal *fatalError
		if errors.As(err, &fatal) {
			return fatal.err
		}
		if progressed {
			failures = 0
		}
		failures++
		if failures > maxRetries {
			return err
		}
		if !ranges {
			// Can't continue mid-file: start this download over.
			prog.addDone(-atomic.SwapInt64(&p.Done, 0))
		}
		log.Printf("part retry %d: %v", failures, err)
		select {
		case <-time.After(retryDelay(failures)):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

type fatalError struct{ err error }

func (e *fatalError) Error() string { return e.err.Error() }

func fetchPartOnce(ctx context.Context, u string, headers map[string]string, f *os.File, p *part, ranges bool, prog *progress) (error, bool) {
	req, err := newRequest(ctx, u, headers)
	if err != nil {
		return &fatalError{err}, false
	}
	done := atomic.LoadInt64(&p.Done)
	if ranges {
		end := ""
		if p.End >= 0 {
			end = strconv.FormatInt(p.End, 10)
		}
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-%s", p.Start+done, end))
	}
	// A stalled connection is cancelled after stallTimeout without data.
	sub, cancel := context.WithCancel(ctx)
	defer cancel()
	req = req.WithContext(sub)
	res, err := httpClient.Do(req)
	if err != nil {
		return netError(err), false
	}
	defer res.Body.Close()
	switch {
	case ranges && res.StatusCode == http.StatusPartialContent:
	case !ranges && res.StatusCode == http.StatusOK:
	case res.StatusCode == 403 || res.StatusCode == 404 || res.StatusCode == 410 || res.StatusCode == 401:
		return &fatalError{statusError(res.StatusCode, true)}, false
	case ranges && res.StatusCode == http.StatusOK:
		return &fatalError{errors.New("The site stopped allowing resumed downloads. Start the download again.")}, false
	default:
		return statusError(res.StatusCode, true), false
	}

	stall := time.AfterFunc(stallTimeout, cancel)
	defer stall.Stop()
	buf := make([]byte, 128<<10)
	off := p.Start + done
	progressed := false
	for {
		limit := len(buf)
		if p.End >= 0 {
			if left := p.End - off + 1; left < int64(limit) {
				limit = int(left)
			}
			if limit <= 0 {
				return nil, progressed
			}
		}
		if speedLimit.limited() && limit > 32<<10 {
			limit = 32 << 10 // small reads keep a limited speed smooth
		}
		n, rerr := res.Body.Read(buf[:limit])
		if n > 0 {
			if werr := speedLimit.wait(ctx, n); werr != nil {
				return werr, progressed
			}
			stall.Reset(stallTimeout)
			if _, werr := f.WriteAt(buf[:n], off); werr != nil {
				return &fatalError{fmt.Errorf("couldn't write the file: %v", werr)}, progressed
			}
			off += int64(n)
			atomic.AddInt64(&p.Done, int64(n))
			prog.addDone(int64(n))
			progressed = true
		}
		if rerr == io.EOF {
			if p.End >= 0 && off <= p.End {
				return errors.New("the connection closed early"), progressed
			}
			return nil, progressed
		}
		if rerr != nil {
			if ctx.Err() != nil {
				return ctx.Err(), progressed
			}
			return rerr, progressed
		}
	}
}

// ---- Progress ----

type progress struct {
	id    string
	total int64 // -1 when some size is unknown
	done  int64
	once  sync.Once
	quit  chan struct{}
	mu    sync.Mutex
	known bool
}

func newProgress(id string) *progress {
	p := &progress{id: id, quit: make(chan struct{})}
	if id != "" {
		go p.loop()
	}
	return p
}

func (p *progress) addTotal(size, already int64) {
	p.mu.Lock()
	if size < 0 || p.total < 0 {
		p.total = -1
	} else {
		p.total += size
	}
	p.known = true
	p.mu.Unlock()
	atomic.AddInt64(&p.done, already)
}

func (p *progress) addDone(n int64) {
	if p != nil {
		atomic.AddInt64(&p.done, n)
	}
}

func (p *progress) stop() { p.once.Do(func() { close(p.quit) }) }

func (p *progress) loop() {
	t := time.NewTicker(500 * time.Millisecond)
	defer t.Stop()
	last := atomic.LoadInt64(&p.done)
	lastAt := time.Now()
	var speed float64
	for {
		select {
		case <-p.quit:
			return
		case now := <-t.C:
			d := atomic.LoadInt64(&p.done)
			inst := float64(d-last) / now.Sub(lastAt).Seconds()
			if speed == 0 {
				speed = inst
			} else {
				speed = 0.7*speed + 0.3*inst
			}
			last, lastAt = d, now
			p.mu.Lock()
			total, known := p.total, p.known
			p.mu.Unlock()
			if !known {
				continue
			}
			msg := out{"type": "progress", "id": p.id, "speed": humanBytes(speed) + "/s"}
			if total > 0 {
				msg["percent"] = float64(int(float64(d)/float64(total)*1000)) / 10
				msg["size"] = humanBytes(float64(total))
				if speed > 1 {
					msg["eta"] = clockETA(float64(total-d) / speed)
				}
			} else {
				msg["size"] = humanBytes(float64(d))
			}
			send(msg)
		}
	}
}

func humanBytes(n float64) string {
	units := []string{"B", "KiB", "MiB", "GiB", "TiB"}
	i := 0
	for n >= 1024 && i < len(units)-1 {
		n /= 1024
		i++
	}
	if i == 0 {
		return fmt.Sprintf("%.0f%s", n, units[i])
	}
	return fmt.Sprintf("%.1f%s", n, units[i])
}

func clockETA(sec float64) string {
	s := int(sec + 0.5)
	if s < 3600 {
		return fmt.Sprintf("%02d:%02d", s/60, s%60)
	}
	return fmt.Sprintf("%d:%02d:%02d", s/3600, s/60%60, s%60)
}

// ---- HLS (FFmpeg reads the playlist and its segments) ----

var durationRe = regexp.MustCompile(`Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)`)

func ffmpegHeaderArgs(headers map[string]string) []string {
	var a []string
	var lines []string
	for k, v := range headers {
		if k == "" || strings.ContainsAny(k, "\r\n:") || strings.ContainsAny(v, "\r\n") {
			continue
		}
		if strings.EqualFold(k, "User-Agent") {
			a = append(a, "-user_agent", v)
			continue
		}
		lines = append(lines, k+": "+v+"\r\n")
	}
	if len(lines) > 0 {
		a = append(a, "-headers", strings.Join(lines, ""))
	}
	return a
}

// fetchHLS saves an HLS stream as one MP4. HLS can't be resumed: a paused one starts over.
func fetchHLS(ctx context.Context, m message, dir, tmp string, _ *progress) (string, error) {
	name := videoName(m.Name)
	send(out{"type": "title", "id": m.ID, "title": name})
	outPath := filepath.Join(tmp, "hls.mp4")
	args := []string{"-hide_banner", "-nostdin", "-loglevel", "info", "-y"}
	args = append(args, ffmpegHeaderArgs(m.Headers)...)
	args = append(args, "-i", m.URL, "-map", "0:v:0?", "-map", "0:a:0?", "-c", "copy", "-bsf:a", "aac_adtstoasc",
		"-movflags", "+faststart", "-progress", "pipe:1", "-nostats", outPath)
	c := exec.CommandContext(ctx, ffmpegPath(), args...)
	hide(c)
	stdout, _ := c.StdoutPipe()
	stderr, _ := c.StderrPipe()
	if err := c.Start(); err != nil {
		return "", errors.New("Couldn't start FFmpeg: " + err.Error())
	}
	var duration atomic.Value
	duration.Store(0.0)
	var lastErr string
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		sc := bufio.NewScanner(stderr)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if mm := durationRe.FindStringSubmatch(line); mm != nil && duration.Load().(float64) == 0 {
				h, _ := strconv.ParseFloat(mm[1], 64)
				mi, _ := strconv.ParseFloat(mm[2], 64)
				s, _ := strconv.ParseFloat(mm[3], 64)
				duration.Store(h*3600 + mi*60 + s)
			}
			l := strings.ToLower(line)
			if strings.Contains(l, "error") || strings.Contains(l, "forbidden") || strings.Contains(l, "denied") {
				lastErr = line
			}
		}
	}()
	var size, lastSize int64
	var outTime float64
	lastAt := time.Now()
	sc := bufio.NewScanner(stdout)
	for sc.Scan() {
		k, v, ok := strings.Cut(strings.TrimSpace(sc.Text()), "=")
		if !ok {
			continue
		}
		switch k {
		case "total_size":
			size, _ = strconv.ParseInt(v, 10, 64)
		case "out_time_us":
			if us, err := strconv.ParseFloat(v, 64); err == nil {
				outTime = us / 1e6
			}
		case "progress":
			now := time.Now()
			msg := out{"type": "progress", "id": m.ID, "size": humanBytes(float64(size))}
			if el := now.Sub(lastAt).Seconds(); el > 0 && size >= lastSize {
				speed := float64(size-lastSize) / el
				msg["speed"] = humanBytes(speed) + "/s"
			}
			if d := duration.Load().(float64); d > 0 && outTime > 0 {
				pct := min(outTime/d*100, 99.9)
				msg["percent"] = float64(int(pct*10)) / 10
			}
			lastSize, lastAt = size, now
			send(msg)
		}
	}
	wg.Wait()
	if err := c.Wait(); err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		log.Printf("hls failed: %s", redactHeaders(lastErr))
		if strings.Contains(lastErr, "403") || strings.Contains(strings.ToLower(lastErr), "forbidden") {
			return "", errors.New("The site refused the stream (it may need you to be signed in, or the link expired).")
		}
		if strings.Contains(strings.ToLower(lastErr), "drm") || strings.Contains(strings.ToLower(lastErr), "encrypt") {
			return "", errors.New("This stream is protected, so Haul can't save it.")
		}
		return "", errors.New("FFmpeg couldn't save this stream.")
	}
	return moveInto(outPath, dir, name)
}

// redactHeaders cuts anything that looks like a cookie or token out of an FFmpeg message.
func redactHeaders(s string) string {
	if i := strings.Index(strings.ToLower(s), "cookie"); i >= 0 {
		return s[:i] + "…"
	}
	return s
}
