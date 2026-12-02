//go:build !windows

package main

import "os"

// enableColor is true when the output is a terminal that isn't "dumb".
func enableColor() bool {
	fi, err := os.Stdout.Stat()
	return err == nil && fi.Mode()&os.ModeCharDevice != 0 && os.Getenv("TERM") != "dumb"
}
