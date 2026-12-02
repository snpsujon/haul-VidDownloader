package main

import (
	"context"
	"sync"
	"testing"
	"time"
)

func pump(l *rateLimiter, workers int, d time.Duration) int64 {
	ctx, cancel := context.WithTimeout(context.Background(), d)
	defer cancel()
	var mu sync.Mutex
	var total int64
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for ctx.Err() == nil {
				if l.wait(ctx, 8<<10) != nil {
					return
				}
				mu.Lock()
				total += 8 << 10
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	return total
}

func TestLimiterRate(t *testing.T) {
	l := &rateLimiter{}
	l.set(512) // 512 KB/s shared by 4 connections
	got := float64(pump(l, 4, 1500*time.Millisecond)) / 1.5
	want := 512.0 * 1024
	if got < want*0.7 || got > want*1.35 {
		t.Fatalf("rate %.0f B/s, want about %.0f", got, want)
	}
}

func TestLimiterOff(t *testing.T) {
	l := &rateLimiter{}
	start := time.Now()
	for i := 0; i < 10000; i++ {
		if err := l.wait(context.Background(), 1<<20); err != nil {
			t.Fatal(err)
		}
	}
	if time.Since(start) > 200*time.Millisecond {
		t.Fatal("no limit should not wait")
	}
}

func TestLimiterChange(t *testing.T) {
	l := &rateLimiter{}
	l.set(256)
	slow := float64(pump(l, 2, time.Second))
	l.set(1024)
	fast := float64(pump(l, 2, time.Second))
	if fast < slow*2.5 {
		t.Fatalf("raising the limit should speed up: %.0f then %.0f", slow, fast)
	}
	l.set(0)
	if !(pump(l, 1, 100*time.Millisecond) > 50<<20) {
		t.Fatal("turning the limit off should stop waiting")
	}
}

func TestLimiterCancel(t *testing.T) {
	l := &rateLimiter{}
	l.set(1)
	ctx, cancel := context.WithCancel(context.Background())
	l.wait(ctx, 1<<20) // takes the bucket into debt
	go func() { time.Sleep(50 * time.Millisecond); cancel() }()
	if err := l.wait(ctx, 1<<20); err == nil {
		t.Fatal("expected the wait to stop when cancelled")
	}
}

func TestYtdlpLimitRate(t *testing.T) {
	defer speedLimit.set(0)
	has := func() bool {
		for i, a := range ytdlpArgs(message{ID: "x", URL: "https://example.com/v"}, "/tmp") {
			if a == "--limit-rate" {
				return ytdlpArgs(message{ID: "x"}, "/tmp")[i+1] == "2048K"
			}
		}
		return false
	}
	if has() {
		t.Fatal("no limit by default")
	}
	speedLimit.set(2048)
	if !has() {
		t.Fatal("expected --limit-rate 2048K")
	}
}
