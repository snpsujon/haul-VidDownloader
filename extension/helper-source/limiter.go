package main

import (
	"context"
	"sync"
	"time"
)

// A speed limit shared by every running direct download ("fetch"), across all of their
// connections. yt-dlp jobs get the same limit through --limit-rate. HLS downloads run inside
// ffmpeg, which has no speed limit, so they aren't limited.

type rateLimiter struct {
	mu     sync.Mutex
	rate   float64 // bytes per second; 0 means no limit
	tokens float64
	last   time.Time
}

var speedLimit = &rateLimiter{}

// set changes the limit, in KB/s (0 turns it off). Running downloads follow it at once.
func (l *rateLimiter) set(kbps int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if kbps < 0 {
		kbps = 0
	}
	l.rate = float64(kbps) * 1024
	l.tokens = 0
	l.last = time.Now()
}

func (l *rateLimiter) kbps() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return int(l.rate / 1024)
}

func (l *rateLimiter) limited() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.rate > 0
}

// wait blocks until n bytes may pass. Bytes already read are paid for later, so the average
// stays at the limit even when one read is bigger than the bucket.
func (l *rateLimiter) wait(ctx context.Context, n int) error {
	for {
		l.mu.Lock()
		if l.rate <= 0 {
			l.mu.Unlock()
			return nil
		}
		now := time.Now()
		if l.last.IsZero() {
			l.last = now
		}
		l.tokens += now.Sub(l.last).Seconds() * l.rate
		l.last = now
		burst := l.rate / 4 // a quarter second's worth
		if burst < 16<<10 {
			burst = 16 << 10
		}
		if l.tokens > burst {
			l.tokens = burst
		}
		if l.tokens > 0 {
			l.tokens -= float64(n)
			l.mu.Unlock()
			return nil
		}
		sleep := time.Duration(-l.tokens / l.rate * float64(time.Second))
		l.mu.Unlock()
		// Wake up often enough to notice a new limit.
		if sleep > 100*time.Millisecond {
			sleep = 100 * time.Millisecond
		}
		if sleep < time.Millisecond {
			sleep = time.Millisecond
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(sleep):
		}
	}
}
