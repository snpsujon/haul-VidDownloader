//go:build windows

package main

import (
	"os"
	"syscall"
	"unsafe"
)

// enableColor turns on ANSI colors in the Windows console (Windows 10 and later).
// It fails on older consoles and when the output isn't a console, and then nothing is colored.
func enableColor() bool {
	k := syscall.NewLazyDLL("kernel32.dll")
	get, set := k.NewProc("GetConsoleMode"), k.NewProc("SetConsoleMode")
	h := syscall.Handle(os.Stdout.Fd())
	var mode uint32
	if r, _, _ := get.Call(uintptr(h), uintptr(unsafe.Pointer(&mode))); r == 0 {
		return false
	}
	const virtualTerminalProcessing = 0x0004
	r, _, _ := set.Call(uintptr(h), uintptr(mode|virtualTerminalProcessing))
	return r != 0
}
