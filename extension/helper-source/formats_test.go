package main

import "testing"

func TestSummarize(t *testing.T) {
	info := ytInfo{Duration: 200, Formats: []ytFormat{
		{ACodec: "mp4a.40.2", VCodec: "none", Ext: "m4a", ABR: 129, Filesize: 3_200_000},
		{ACodec: "opus", VCodec: "none", Ext: "webm", ABR: 140, Filesize: 3_400_000},
		{VCodec: "avc1.640028", ACodec: "mp4a.40.2", Width: 640, Height: 360, TBR: 500}, // combined, no size
		{VCodec: "avc1.4d401f", ACodec: "none", Width: 1280, Height: 720, Filesize: 20_000_000, FPS: 30},
		{VCodec: "vp9", ACodec: "none", Width: 1280, Height: 720, Filesize: 15_000_000, FPS: 30},
		{VCodec: "avc1.640028", ACodec: "none", Width: 1920, Height: 1080, FilesizeApprox: 40_000_000, FPS: 30},
		{VCodec: "vp9", ACodec: "none", Width: 3840, Height: 2160, Filesize: 300_000_000, FPS: 30},
		{VCodec: "images", ACodec: "none", Width: 48, Height: 27}, // storyboard
	}}
	video, audio := summarize(info)
	want := []quality{
		{Res: 2160, Size: 303_200_000, FPS: 30},
		{Res: 1080, Size: 43_200_000, Approx: true, FPS: 30},
		{Res: 720, Size: 23_200_000, FPS: 30},
		{Res: 360, Size: 12_500_000, Approx: true},
	}
	if len(video) != len(want) {
		t.Fatalf("got %+v", video)
	}
	for i := range want {
		if video[i] != want[i] {
			t.Errorf("%d: got %+v, want %+v", i, video[i], want[i])
		}
	}
	if audio["size"] != int64(3_200_000) || audio["mp3"] != int64(6_125_000) {
		t.Errorf("audio %+v", audio)
	}

	// A portrait short: 1080x1920 counts as 1080.
	short := ytInfo{Duration: 30, Formats: []ytFormat{{VCodec: "avc1", ACodec: "mp4a", Width: 1080, Height: 1920, Filesize: 9_000_000}}}
	if v, _ := summarize(short); len(v) != 1 || v[0].Res != 1080 {
		t.Errorf("short: %+v", v)
	}
}
