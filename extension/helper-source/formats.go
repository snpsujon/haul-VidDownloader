package main

import (
	"context"
	"encoding/json"
	"math"
	"os/exec"
	"sort"
	"strings"
	"time"
)

// "formats" asks yt-dlp which qualities a video really has, so the extension can offer only those,
// each with its size. Sizes are what yt-dlp reports, or an estimate from the bitrate and length.

type ytFormat struct {
	Height         int     `json:"height"`
	Width          int     `json:"width"`
	VCodec         string  `json:"vcodec"`
	ACodec         string  `json:"acodec"`
	Ext            string  `json:"ext"`
	FPS            float64 `json:"fps"`
	TBR            float64 `json:"tbr"`
	ABR            float64 `json:"abr"`
	Filesize       float64 `json:"filesize"`
	FilesizeApprox float64 `json:"filesize_approx"`
}

type ytInfo struct {
	Title    string     `json:"title"`
	Duration float64    `json:"duration"`
	IsLive   bool       `json:"is_live"`
	Formats  []ytFormat `json:"formats"`
	Entries  []ytInfo   `json:"entries"` // a page with several videos
	ytFormat            // a site with a single file has no formats list, only these fields
}

type quality struct {
	Res    int   `json:"res"`    // the smaller side, like 1080, which is what the download asks for
	Size   int64 `json:"size"`   // bytes, 0 if unknown
	Approx bool  `json:"approx"` // the size is an estimate
	FPS    int   `json:"fps,omitempty"`
}

// Two probes at a time at most; a page full of videos shouldn't start a dozen yt-dlp processes.
var probeSlots = make(chan struct{}, 2)

func runFormats(m message) {
	probeSlots <- struct{}{}
	defer func() { <-probeSlots }()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := exec.CommandContext(ctx, ytdlpPath(), "-J", "--no-playlist", "--no-warnings", "--no-colors", "--encoding", "utf-8", "--", m.URL)
	hide(c)
	b, err := c.Output()
	if err != nil {
		msg := "Couldn't read this video's qualities."
		if ee, ok := err.(*exec.ExitError); ok {
			if line := lastLine(string(ee.Stderr)); line != "" {
				msg = friendly(line)
			}
		}
		send(out{"req": m.Req, "ok": false, "error": msg})
		return
	}
	var info ytInfo
	if err := json.Unmarshal(b, &info); err != nil {
		send(out{"req": m.Req, "ok": false, "error": "Couldn't read this video's qualities."})
		return
	}
	if len(info.Formats) == 0 && len(info.Entries) > 0 {
		info = info.Entries[0]
	}
	video, audio := summarize(info)
	send(out{"req": m.Req, "ok": true, "title": info.Title, "duration": info.Duration, "live": info.IsLive,
		"video": video, "audio": audio})
}

func lastLine(s string) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	return strings.TrimSpace(lines[len(lines)-1])
}

func hasVideo(f ytFormat) bool { return f.VCodec != "none" && (f.Height > 0 || f.Width > 0) }
func hasAudio(f ytFormat) bool { return f.ACodec != "none" && f.ACodec != "" }

// size is the format's size in bytes and whether it's an estimate.
func size(f ytFormat, duration float64) (int64, bool) {
	switch {
	case f.Filesize > 0:
		return int64(f.Filesize), false
	case f.FilesizeApprox > 0:
		return int64(f.FilesizeApprox), true
	case f.TBR > 0 && duration > 0:
		return int64(f.TBR * 1000 / 8 * duration), true
	}
	return 0, true
}

// summarize turns yt-dlp's format list into one entry per resolution, best first, plus the size of
// the best audio track (which is what audio downloads and video-only formats use).
func summarize(info ytInfo) ([]quality, map[string]any) {
	formats := info.Formats
	if len(formats) == 0 {
		formats = []ytFormat{info.ytFormat}
	}
	d := info.Duration

	// Best audio, preferring AAC like the download does.
	var bestAudio *ytFormat
	for i := range formats {
		f := &formats[i]
		if hasVideo(*f) || !hasAudio(*f) {
			continue
		}
		if bestAudio == nil || betterAudio(*f, *bestAudio) {
			bestAudio = f
		}
	}
	var audioSize int64
	audioApprox := true
	if bestAudio != nil {
		audioSize, audioApprox = size(*bestAudio, d)
	}

	// Per resolution, the format the download would pick: H.264 first, then the higher bitrate.
	best := map[int]ytFormat{}
	for _, f := range formats {
		if !hasVideo(f) {
			continue
		}
		res := f.Height
		if f.Width > 0 && (res == 0 || f.Width < res) {
			res = f.Width
		}
		if res < 100 {
			continue
		}
		if cur, ok := best[res]; !ok || betterVideo(f, cur) {
			best[res] = f
		}
	}
	var video []quality
	for res, f := range best {
		s, approx := size(f, d)
		if !hasAudio(f) && s > 0 {
			if audioSize > 0 {
				s += audioSize
				approx = approx || audioApprox
			} else if bestAudio != nil {
				approx = true
			}
		}
		video = append(video, quality{Res: res, Size: s, Approx: approx, FPS: int(math.Round(f.FPS))})
	}
	sort.Slice(video, func(i, j int) bool { return video[i].Res > video[j].Res })

	audio := map[string]any{}
	if bestAudio != nil || len(video) > 0 {
		audio["size"] = audioSize
		audio["approx"] = audioApprox
		// MP3 is re-encoded at about 245 kbit/s, so its size follows the length, not the source.
		if d > 0 {
			audio["mp3"] = int64(245 * 1000 / 8 * d)
		}
	}
	return video, audio
}

func isH264(f ytFormat) bool {
	return strings.HasPrefix(f.VCodec, "avc") || strings.HasPrefix(f.VCodec, "h264")
}

func betterVideo(a, b ytFormat) bool {
	if isH264(a) != isH264(b) {
		return isH264(a)
	}
	if a.FPS != b.FPS {
		return a.FPS > b.FPS
	}
	return a.TBR > b.TBR
}

func betterAudio(a, b ytFormat) bool {
	aac := func(f ytFormat) bool { return strings.HasPrefix(f.ACodec, "mp4a") || f.Ext == "m4a" }
	if aac(a) != aac(b) {
		return aac(a)
	}
	return math.Max(a.ABR, a.TBR) > math.Max(b.ABR, b.TBR)
}
