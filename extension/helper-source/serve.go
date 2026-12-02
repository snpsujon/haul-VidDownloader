package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Native messaging: each message is a 32-bit native-endian length, then that many bytes of JSON.

type message struct {
	Type        string `json:"type"`
	Req         int    `json:"req,omitempty"`
	ID          string `json:"id,omitempty"`
	URL         string `json:"url,omitempty"`
	Mode        string `json:"mode,omitempty"`
	Quality     string `json:"quality,omitempty"`
	AudioFormat string `json:"audioFormat,omitempty"`
	Folder      string `json:"folder,omitempty"`
	Path        string `json:"path,omitempty"`

	Playlist bool     `json:"playlist,omitempty"` // the whole playlist or channel
	Start    float64  `json:"start,omitempty"`    // clip start, in seconds
	End      float64  `json:"end,omitempty"`      // clip end, in seconds (0: to the end)
	Subs     string   `json:"subs,omitempty"`     // "", "embed" or "file"
	SubLangs string   `json:"subLangs,omitempty"` // like "en" or "bn,en"
	Thumb    string   `json:"thumb,omitempty"`    // "", "embed" or "file"
	Paths    []string `json:"paths,omitempty"`

	Container    string `json:"container,omitempty"`    // video: "mp4" (default), "mkv" or "webm"
	AudioLang    string `json:"audioLang,omitempty"`    // audio track language, like "en" or "es-419"
	SponsorBlock string `json:"sponsorBlock,omitempty"` // "", "remove" or "mark" (as chapters)
	Chapters     bool   `json:"chapters,omitempty"`     // also save each chapter as its own file

	// Direct downloads ("fetch"): see fetch.go.
	AudioURL    string            `json:"audioUrl,omitempty"`    // "dash": the audio-only file
	Kind        string            `json:"kind,omitempty"`        // "file", "hls", "dash" or "auto"
	Name        string            `json:"name,omitempty"`        // suggested file name
	Headers     map[string]string `json:"headers,omitempty"`     // sent with every request; never logged
	Connections int               `json:"connections,omitempty"` // parallel connections per file (1-16)

	// "config": settings that apply to every download.
	LimitKBps int `json:"limitKBps,omitempty"` // speed limit in KB/s, 0 for none
}

// features lists what this helper can do, so the extension and the website know what they can
// send it instead of using the server.
var features = []string{"clip", "subs", "audioLang", "container", "sponsorblock", "chapters", "selfUpdate", "fetch", "speedLimit"}

// SponsorBlock segments Haul removes or marks: sponsors, self-promotion, "like and subscribe"
// reminders and the non-music parts of music videos.
const sponsorCategories = "sponsor,selfpromo,interaction,music_offtopic"

type out map[string]any

var (
	writeMu sync.Mutex
	jobsMu  sync.Mutex
	jobs    = map[string]*job{}
)

type job struct {
	cmd       *exec.Cmd
	cancelled bool
}

func serve() {
	if f, err := os.OpenFile(filepath.Join(baseDir(), "helper.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
		log.SetOutput(f)
	} else {
		log.SetOutput(io.Discard)
	}
	log.Printf("started %s", version)
	removeOldCopy()

	in := bufio.NewReader(os.Stdin)
	for {
		var n uint32
		if err := binary.Read(in, binary.LittleEndian, &n); err != nil {
			break // the browser closed the port
		}
		if n > 1<<20 {
			log.Printf("message too large: %d", n)
			break
		}
		buf := make([]byte, n)
		if _, err := io.ReadFull(in, buf); err != nil {
			break
		}
		var m message
		if err := json.Unmarshal(buf, &m); err != nil {
			log.Printf("bad message: %v", err)
			continue
		}
		handle(m)
	}
	cancelAll()
}

func send(v out) {
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	writeMu.Lock()
	defer writeMu.Unlock()
	binary.Write(os.Stdout, binary.LittleEndian, uint32(len(b)))
	os.Stdout.Write(b)
}

func handle(m message) {
	switch m.Type {
	case "hello":
		send(out{"req": m.Req, "type": "hello", "version": version, "ready": fileExists(ytdlpPath()) && fileExists(ffmpegPath()),
			"ytdlp": ytdlpVersion(), "ffmpeg": fileExists(ffmpegPath()), "folder": defaultFolder(), "features": features, "build": buildName()})
	case "download":
		go runDownload(m)
	case "formats":
		go runFormats(m)
	case "config":
		speedLimit.set(m.LimitKBps)
		if m.Req != 0 {
			send(out{"req": m.Req, "ok": true})
		}
	case "fetch":
		go runFetch(m)
	case "pause":
		if !stopFetch(m.ID, "pause") {
			send(out{"type": "paused", "id": m.ID}) // not running (finished, or the helper restarted): nothing to stop
		}
	case "cancel":
		if stopFetch(m.ID, "cancel") {
			break
		}
		jobsMu.Lock()
		j := jobs[m.ID]
		if j != nil && j.cmd.Process != nil {
			j.cancelled = true
			j.cmd.Process.Kill()
		}
		jobsMu.Unlock()
		if j == nil && m.ID != "" && !strings.ContainsAny(m.ID, `/\.:`) {
			// A paused direct download: only its parts are left.
			if dir, err := folderFor(m.Folder); err == nil {
				removeTmp(dir, m.ID)
			}
			send(out{"type": "cancelled", "id": m.ID})
		}
	case "reveal":
		if pathExists(m.Path) {
			reveal(m.Path)
		}
	case "open":
		if pathExists(m.Path) {
			openPath(m.Path)
		}
	case "stat":
		exists := make([]bool, len(m.Paths))
		for i, p := range m.Paths {
			exists[i] = pathExists(p)
		}
		send(out{"req": m.Req, "ok": true, "exists": exists})
	case "openFolder":
		dir, err := folderFor(m.Folder)
		if err == nil {
			err = openFolder(dir)
		}
		send(out{"req": m.Req, "ok": err == nil, "error": errText(err)})
	case "selfUpdate":
		go runSelfUpdate(m)
	case "update":
		go func() {
			c := exec.Command(ytdlpPath(), "-U")
			hide(c)
			b, err := c.CombinedOutput()
			cachedVersion = ""
			lines := strings.Split(strings.TrimSpace(string(b)), "\n")
			msg := strings.TrimSpace(lines[len(lines)-1])
			send(out{"req": m.Req, "ok": err == nil, "message": msg, "error": msg})
		}()
	default:
		if m.Req != 0 {
			send(out{"req": m.Req, "ok": false, "error": "unknown message " + m.Type})
		}
	}
}

var cachedVersion string

func ytdlpVersion() string {
	if cachedVersion == "" && fileExists(ytdlpPath()) {
		c := exec.Command(ytdlpPath(), "--version")
		hide(c)
		if b, err := c.Output(); err == nil {
			cachedVersion = strings.TrimSpace(string(b))
		}
	}
	return cachedVersion
}

func folderFor(custom string) (string, error) {
	dir := strings.TrimSpace(custom)
	if dir == "" {
		dir = defaultFolder()
	}
	if !filepath.IsAbs(dir) {
		return "", fmt.Errorf("the save folder must be a full path, like C:\\Users\\you\\Videos")
	}
	return dir, os.MkdirAll(dir, 0o755)
}

var (
	subLangsRe  = regexp.MustCompile(`^[A-Za-z0-9,.*_-]{1,60}$`)
	audioLangRe = regexp.MustCompile(`^[A-Za-z0-9-]{1,20}$`)
)

// container is the video container asked for, or mp4.
func container(m message) string {
	if m.Container == "mkv" || m.Container == "webm" {
		return m.Container
	}
	return "mp4"
}

// splitting is true when each chapter should also be saved on its own (not for clips or playlists).
func splitting(m message) bool {
	return m.Chapters && !m.Playlist && m.Start <= 0 && m.End <= 0
}

// unknownToMP4 rewraps files whose type yt-dlp can't tell (".unknown_video") as MP4.
// FFmpeg can't add tags to a file with that name, so the download would fail at the end.
const unknownToMP4 = "unknown_video>mp4"

// chapterSuffix names the folder chapter files go in, next to the full file.
const chapterSuffix = " (chapters)"

func ytdlpArgs(m message, dir string) []string {
	name := "%(title).150B [%(id).60B]" + clipTag(m) + audioTag(m) + ".%(ext)s"
	if m.Playlist {
		name = "%(playlist_title,playlist_id|Playlist).100B/%(playlist_autonumber)03d - " + name
	}
	a := []string{
		"--newline", "--progress", "--no-simulate", "--no-colors", "--encoding", "utf-8",
		"--no-mtime", "--windows-filenames",
		"--ffmpeg-location", ffmpegPath(),
		"-P", dir,
		"-P", "temp:" + filepath.Join(dir, ".haul-tmp", m.ID),
		"-o", name,
		"--progress-template", "download:HAULP %(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.playlist_autonumber)s|%(info.n_entries)s",
		"--progress-template", "postprocess:HAULPP %(progress.postprocessor)s",
		"--print", "before_dl:HAULT %(title)s",
		"--print", "after_move:HAULF %(filepath)s",
		// Unknown sites give ids like "123?token=...&lang=en-1"; keep "123-1" so file names stay short.
		"--replace-in-metadata", "id", `\?.*?(-\d+)?$`, `\1`,
	}
	if kb := speedLimit.kbps(); kb > 0 {
		a = append(a, "--limit-rate", strconv.Itoa(kb)+"K")
	}
	if m.Playlist {
		a = append(a, "--yes-playlist", "--ignore-errors")
	} else {
		a = append(a, "--no-playlist")
		if m.Start > 0 || m.End > 0 {
			end := "inf"
			if m.End > m.Start {
				end = strconv.FormatFloat(m.End, 'f', 2, 64)
			}
			a = append(a, "--download-sections", "*"+strconv.FormatFloat(m.Start, 'f', 2, 64)+"-"+end, "--force-keyframes-at-cuts")
		}
	}
	if m.Mode != "audio" && (m.Subs == "embed" || m.Subs == "file") {
		langs := m.SubLangs
		if !subLangsRe.MatchString(langs) {
			langs = "en"
		}
		subFmt := "srt"
		if container(m) == "webm" {
			subFmt = "vtt" // WebM only holds WebVTT
		}
		a = append(a, "--write-subs", "--write-auto-subs", "--sub-langs", langs, "--convert-subs", subFmt)
		if m.Subs == "embed" {
			a = append(a, "--embed-subs")
		}
	}
	switch m.Thumb {
	case "embed":
		a = append(a, "--embed-thumbnail", "--convert-thumbnails", "jpg")
	case "file":
		a = append(a, "--write-thumbnail", "--convert-thumbnails", "jpg")
	}
	lang := ""
	if audioLangRe.MatchString(m.AudioLang) {
		lang = "[language=" + m.AudioLang + "]"
	}
	if m.Mode == "audio" {
		f := m.AudioFormat
		if f != "mp3" && f != "m4a" && f != "opus" {
			f = "mp3"
		}
		sel := "ba/b"
		if lang != "" {
			sel = "ba" + lang + "/" + sel
		}
		a = append(a, "-f", sel, "-x", "--audio-format", f, "--audio-quality", "0", "--embed-metadata")
	} else {
		res := "res"
		if _, err := strconv.Atoi(m.Quality); err == nil {
			res = "res:" + m.Quality
		}
		sel := "bv*+ba/b"
		if lang != "" {
			sel = "bv*+ba" + lang + "/" + sel
		}
		switch container(m) {
		case "mkv":
			// MKV holds any codec, so take the best and rewrap single files too.
			a = append(a, "-f", sel, "-S", res, "--merge-output-format", "mkv", "--remux-video", "mkv")
		case "webm":
			// Prefer VP9/AV1 with Opus; sites without them fall back to MKV.
			a = append(a, "-f", sel, "-S", res+",vcodec:vp9,acodec:opus", "--merge-output-format", "webm/mkv", "--remux-video", unknownToMP4)
		default:
			a = append(a, "-f", sel, "-S", res+",vcodec:h264,acodec:aac", "--merge-output-format", "mp4", "--remux-video", unknownToMP4)
		}
		a = append(a, "--embed-metadata")
	}
	switch m.SponsorBlock {
	case "remove":
		a = append(a, "--sponsorblock-remove", sponsorCategories)
	case "mark":
		a = append(a, "--sponsorblock-mark", sponsorCategories)
	}
	if splitting(m) {
		a = append(a, "--split-chapters", "-o", "chapter:%(title).150B [%(id).60B]"+chapterSuffix+"/%(section_number)03d - %(section_title).100B.%(ext)s")
	}
	return append(a, "--", m.URL)
}

// Clips get the cut in their name, like " (clip 1m30s-2m05s)".
func clipTag(m message) string {
	if m.Playlist || (m.Start <= 0 && m.End <= 0) {
		return ""
	}
	end := "end"
	if m.End > m.Start {
		end = clock(m.End)
	}
	return " (clip " + clock(m.Start) + "-" + end + ")"
}

func clock(sec float64) string {
	s := int(sec)
	if s >= 3600 {
		return fmt.Sprintf("%dh%02dm%02ds", s/3600, s%3600/60, s%60)
	}
	return fmt.Sprintf("%dm%02ds", s/60, s%60)
}

// Audio jobs save under a tagged name first. Otherwise yt-dlp sees a video saved earlier under the
// same name as "already downloaded", converts it, and deletes it.
func audioTag(m message) string {
	if m.Mode == "audio" {
		return ".haul-audio"
	}
	return ""
}

var (
	errorPrefix = regexp.MustCompile(`^ERROR:\s*(\[[^\]]+\]\s*)?([A-Za-z0-9_-]+:\s+)?`)
	percentRe   = regexp.MustCompile(`([\d.]+)%`)
)

func runDownload(m message) {
	fail := func(msg string) { send(out{"type": "error", "id": m.ID, "message": msg}) }
	if !strings.HasPrefix(m.URL, "http://") && !strings.HasPrefix(m.URL, "https://") {
		fail("That isn't a web link.")
		return
	}
	dir, err := folderFor(m.Folder)
	if err != nil {
		fail("Can't use the save folder: " + err.Error())
		return
	}

	c := exec.Command(ytdlpPath(), ytdlpArgs(m, dir)...)
	c.Env = append(os.Environ(), "PYTHONIOENCODING=utf-8", "PYTHONUTF8=1")
	hide(c)
	stdout, _ := c.StdoutPipe()
	stderr, _ := c.StderrPipe()
	if err := c.Start(); err != nil {
		fail("Couldn't start yt-dlp: " + err.Error())
		return
	}
	j := &job{cmd: c}
	jobsMu.Lock()
	jobs[m.ID] = j
	jobsMu.Unlock()
	log.Printf("download %s %s %s", m.ID, m.Mode, m.URL)

	var lastErr string
	var failed int
	var errWG sync.WaitGroup
	errWG.Add(1)
	go func() {
		defer errWG.Done()
		sc := bufio.NewScanner(stderr)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if strings.HasPrefix(line, "ERROR:") {
				lastErr = strings.TrimSpace(errorPrefix.ReplaceAllString(line, ""))
				failed++
				log.Printf("%s %s", m.ID, line)
			}
		}
	}()

	var file string
	var saved int
	var lastSent time.Time
	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		switch {
		case strings.HasPrefix(line, "HAULT "):
			send(out{"type": "title", "id": m.ID, "title": strings.TrimPrefix(line, "HAULT ")})
		case strings.HasPrefix(line, "HAULPP "):
			send(out{"type": "processing", "id": m.ID})
		case strings.HasPrefix(line, "HAULP "):
			parts := strings.Split(strings.TrimPrefix(line, "HAULP "), "|")
			if time.Since(lastSent) < 300*time.Millisecond {
				continue
			}
			lastSent = time.Now()
			p := out{"type": "progress", "id": m.ID}
			if mm := percentRe.FindStringSubmatch(parts[0]); mm != nil {
				if f, err := strconv.ParseFloat(mm[1], 64); err == nil {
					p["percent"] = f
				}
			}
			if len(parts) > 1 {
				p["speed"] = clean(parts[1])
			}
			if len(parts) > 2 {
				p["eta"] = clean(parts[2])
			}
			if len(parts) > 4 && m.Playlist {
				if n, err := strconv.Atoi(clean(parts[3])); err == nil {
					p["item"] = n
				}
				if n, err := strconv.Atoi(clean(parts[4])); err == nil {
					p["count"] = n
				}
			}
			send(p)
		case strings.HasPrefix(line, "HAULF "):
			file = untag(m, strings.TrimPrefix(line, "HAULF "))
			saved++
		}
	}
	errWG.Wait()
	err = c.Wait()
	os.RemoveAll(filepath.Join(dir, ".haul-tmp", m.ID))
	os.Remove(filepath.Join(dir, ".haul-tmp")) // only succeeds once empty

	jobsMu.Lock()
	delete(jobs, m.ID)
	cancelled := j.cancelled
	jobsMu.Unlock()

	switch {
	case cancelled:
		send(out{"type": "cancelled", "id": m.ID})
	case m.Playlist && saved > 0:
		// A playlist is done when anything was saved; the file is its folder.
		res := out{"type": "done", "id": m.ID, "file": filepath.Dir(file), "saved": saved}
		if failed > 0 {
			res["note"] = fmt.Sprintf("%d couldn't be saved", failed)
		}
		log.Printf("done %s playlist %d saved, %d failed", m.ID, saved, failed)
		send(res)
	case err != nil || file == "":
		if lastErr == "" {
			lastErr = "yt-dlp stopped without saving anything."
		}
		fail(friendly(lastErr))
	default:
		res := out{"type": "done", "id": m.ID, "file": file}
		if splitting(m) {
			if folder, n := chapterFolder(file); n > 0 {
				res["file"], res["saved"] = folder, n
				res["note"] = fmt.Sprintf("%d chapters, plus the full file", n)
			} else {
				res["note"] = "This video has no chapters, so it was saved as one file."
			}
		}
		log.Printf("done %s %s", m.ID, res["file"])
		send(res)
	}
}

// untag renames an audio file saved under its temporary tagged name (see audioTag).
func untag(m message, file string) string {
	tag := audioTag(m)
	if tag == "" || !strings.Contains(filepath.Base(file), tag+".") {
		return file
	}
	final := filepath.Join(filepath.Dir(file), strings.Replace(filepath.Base(file), tag+".", ".", 1))
	if os.Rename(file, final) == nil {
		return final
	}
	return file
}

// chapterFolder finds the folder of chapter files saved next to file, and how many there are.
func chapterFolder(file string) (string, int) {
	base := strings.TrimSuffix(filepath.Base(file), filepath.Ext(file))
	dir := filepath.Join(filepath.Dir(file), base+chapterSuffix)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "", 0
	}
	n := 0
	for _, e := range entries {
		if !e.IsDir() {
			n++
		}
	}
	return dir, n
}

func pathExists(p string) bool {
	if p == "" || !filepath.IsAbs(p) {
		return false
	}
	_, err := os.Stat(p)
	return err == nil
}

// clean drops yt-dlp's placeholders for unknown values.
func clean(s string) string {
	s = strings.TrimSpace(s)
	if s == "NA" || s == "Unknown" || strings.HasPrefix(s, "Unknown") {
		return ""
	}
	return s
}

func friendly(e string) string {
	l := strings.ToLower(e)
	switch {
	case strings.Contains(l, "unsupported url"):
		return "Haul can't find a video on this page."
	case strings.Contains(l, "private video"), strings.Contains(l, "sign in"), strings.Contains(l, "login required"):
		return "This video needs a sign-in, so Haul can't get it."
	case strings.Contains(l, "not available in your country"), strings.Contains(l, "geo"):
		return "This video isn't available in your country."
	case strings.Contains(l, "unable to download webpage"), strings.Contains(l, "getaddrinfo"):
		return "Couldn't reach the site. Check your connection."
	}
	return e
}

func cancelAll() {
	cancelAllFetches()
	jobsMu.Lock()
	defer jobsMu.Unlock()
	for _, j := range jobs {
		if j.cmd.Process != nil {
			j.cancelled = true
			j.cmd.Process.Kill()
		}
	}
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

var updating sync.Mutex

// runSelfUpdate installs a newer helper from the website, then exits so the browser starts it.
func runSelfUpdate(m message) {
	if !updating.TryLock() {
		send(out{"req": m.Req, "ok": false, "error": "The helper is already updating."})
		return
	}
	defer updating.Unlock()
	jobsMu.Lock()
	busy := len(jobs)
	jobsMu.Unlock()
	busy += fetchCount()
	if busy > 0 {
		send(out{"req": m.Req, "ok": false, "error": "Wait for the downloads to finish, then update the helper."})
		return
	}
	self, err := executable()
	newVersion := ""
	if err == nil {
		newVersion, err = selfUpdate(siteURL(), self)
	}
	if err != nil {
		log.Printf("self-update failed: %v", err)
		send(out{"req": m.Req, "ok": false, "error": errText(err)})
		return
	}
	if newVersion == "" {
		send(out{"req": m.Req, "ok": true, "updated": false, "version": version})
		return
	}
	log.Printf("updated to %s, restarting", newVersion)
	send(out{"req": m.Req, "ok": true, "updated": true, "version": newVersion})
	// Give the browser a moment to read the answer, then stop. It starts the new helper on its next message.
	time.Sleep(500 * time.Millisecond)
	cancelAll()
	os.Exit(0)
}
