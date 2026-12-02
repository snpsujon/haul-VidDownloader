package main

// Colors and the animated progress bar for the setup window. Colors are used only when the
// output is a terminal that understands them (and NO_COLOR isn't set); otherwise it's plain text.

import (
	"fmt"
	"os"
	"strings"
	"sync"
	"time"
)

var useColor = os.Getenv("NO_COLOR") == "" && enableColor()

const (
	reset   = "\033[0m"
	bold    = "\033[1m"
	dim     = "\033[2m"
	red     = "\033[31m"
	green   = "\033[32m"
	yellow  = "\033[33m"
	cyan    = "\033[36m"
	magenta = "\033[35m"
	blue    = "\033[34m"
)

func paint(code, s string) string {
	if !useColor {
		return s
	}
	return code + s + reset
}

// The logo's lines go from cyan to blue to magenta.
var logoColors = []string{"\033[96m", "\033[36m", "\033[94m", "\033[34m", "\033[95m"}

func banner() {
	lines := strings.Split(strings.Trim(logo, "\n"), "\n")
	fmt.Println()
	for i, l := range lines {
		fmt.Println(paint(bold+logoColors[i%len(logoColors)], l))
	}
	line := " desktop helper v" + version
	fmt.Println(paint(bold, line))
	fmt.Println(paint(dim, " "+strings.Repeat("=", len(line)-1)))
	fmt.Println()
}

func step(s string) { fmt.Println(paint(cyan+bold, "•"), s) }

func success(s string) { fmt.Println(paint(green+bold, "✓ "+s)) }

func failure(s string) { fmt.Println(paint(red+bold, "✗ "+s)) }

// progressBar redraws one line while a download runs, even when no bytes arrive for a while.
type progressBar struct {
	mu          sync.Mutex
	total, done int64
	started     time.Time
	stop        chan struct{}
	wg          sync.WaitGroup
	frame       int
}

var spinner = []string{"|", "/", "-", "\\"}

const barWidth = 24

func startProgress(total int64) *progressBar {
	p := &progressBar{total: total, started: time.Now(), stop: make(chan struct{})}
	p.wg.Add(1)
	go func() {
		defer p.wg.Done()
		t := time.NewTicker(100 * time.Millisecond)
		defer t.Stop()
		for {
			select {
			case <-p.stop:
				return
			case <-t.C:
				p.draw(false)
			}
		}
	}()
	return p
}

func (p *progressBar) add(n int) {
	p.mu.Lock()
	p.done += int64(n)
	p.mu.Unlock()
}

// finish draws the last frame and moves to the next line.
func (p *progressBar) finish(ok bool) {
	close(p.stop)
	p.wg.Wait()
	if ok && p.total > 0 {
		p.done = p.total
	}
	p.draw(true)
	if ok {
		fmt.Print(" ", paint(green+bold, "done"))
	}
	fmt.Println()
}

func (p *progressBar) draw(last bool) {
	p.mu.Lock()
	done, total := p.done, p.total
	p.frame++
	frame := p.frame
	p.mu.Unlock()

	full, empty := "█", "░"
	if !useColor {
		full, empty = "#", "-"
	}
	var bar string
	pct := ""
	if total > 0 {
		filled := int(done * barWidth / total)
		if filled > barWidth {
			filled = barWidth
		}
		bar = paint(cyan, strings.Repeat(full, filled)) + paint(dim, strings.Repeat(empty, barWidth-filled))
		pct = fmt.Sprintf("%3d%%", done*100/total)
	} else {
		// Size unknown: a block that bounces back and forth.
		pos := frame % (2 * (barWidth - 4))
		if pos >= barWidth-4 {
			pos = 2*(barWidth-4) - pos
		}
		bar = paint(dim, strings.Repeat(empty, pos)) + paint(magenta, strings.Repeat(full, 4)) + paint(dim, strings.Repeat(empty, barWidth-4-pos))
		pct = "    "
	}
	spin := paint(yellow+bold, spinner[frame%len(spinner)])
	if last {
		spin = paint(green+bold, "✓")
	}
	speed := ""
	if secs := time.Since(p.started).Seconds(); secs > 0.5 {
		speed = fmt.Sprintf("  %s/s", sizeText(int64(float64(done)/secs)))
	}
	size := sizeText(done)
	if total > 0 {
		size += " of " + sizeText(total)
	}
	fmt.Printf("\r   %s %s %s  %s%s   ", spin, bar, paint(bold, pct), size, paint(dim, speed))
}

func sizeText(n int64) string {
	if n >= 1<<20 {
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	}
	return fmt.Sprintf("%d KB", n>>10)
}
