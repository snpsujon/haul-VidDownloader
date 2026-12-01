package main

import (
	"strings"
	"testing"
)

func argsOf(m message) string { return strings.Join(ytdlpArgs(m, "/tmp/x"), " ") }

func TestContainerAndLanguage(t *testing.T) {
	a := argsOf(message{ID: "1", URL: "https://e.com/v", Quality: "720", Container: "webm", AudioLang: "es"})
	for _, want := range []string{"bv*+ba[language=es]/bv*+ba/b", "res:720,vcodec:vp9,acodec:opus", "--merge-output-format webm/mkv"} {
		if !strings.Contains(a, want) {
			t.Errorf("missing %q in %s", want, a)
		}
	}
	a = argsOf(message{ID: "1", URL: "https://e.com/v", Container: "mkv"})
	if !strings.Contains(a, "--remux-video mkv") {
		t.Errorf("mkv: %s", a)
	}
	a = argsOf(message{ID: "1", URL: "https://e.com/v", Mode: "audio", AudioLang: "bad lang;"})
	if strings.Contains(a, "language=") {
		t.Errorf("bad language passed through: %s", a)
	}
}

func TestSponsorBlockAndChapters(t *testing.T) {
	a := argsOf(message{ID: "1", URL: "https://e.com/v", SponsorBlock: "remove", Chapters: true})
	if !strings.Contains(a, "--sponsorblock-remove "+sponsorCategories) || !strings.Contains(a, "--split-chapters") {
		t.Errorf("got %s", a)
	}
	// No splitting for clips.
	a = argsOf(message{ID: "1", URL: "https://e.com/v", Chapters: true, Start: 10})
	if strings.Contains(a, "--split-chapters") {
		t.Errorf("clip split: %s", a)
	}
	a = argsOf(message{ID: "1", URL: "https://e.com/v", Subs: "embed", Container: "webm"})
	if !strings.Contains(a, "--convert-subs vtt") {
		t.Errorf("webm subs: %s", a)
	}
}

func TestUnknownSiteNames(t *testing.T) {
	a := argsOf(message{ID: "1", URL: "https://e.com/v?a=1"})
	for _, want := range []string{"[%(id).60B]", "--replace-in-metadata id", "--remux-video unknown_video>mp4"} {
		if !strings.Contains(a, want) {
			t.Errorf("missing %q in %s", want, a)
		}
	}
	// MKV already rewraps everything; only one --remux-video may be given.
	a = argsOf(message{ID: "1", URL: "https://e.com/v", Container: "mkv"})
	if strings.Count(a, "--remux-video") != 1 {
		t.Errorf("mkv remux: %s", a)
	}
}

func TestLogoIsPlainASCII(t *testing.T) {
	for _, r := range logo {
		if r > 126 {
			t.Fatalf("logo has a non-ASCII character %q", r)
		}
	}
}
