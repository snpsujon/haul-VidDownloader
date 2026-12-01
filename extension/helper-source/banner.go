package main

import (
	"fmt"
	"strings"
)

// The logo shown when the helper is run by hand. Plain ASCII so every terminal shows it.
// Never print it while serving: the browser reads stdout as messages.
const logo = `
  _   _    _   _   _ _
 | | | |  / \ | | | | |
 | |_| | / _ \| | | | |
 |  _  |/ ___ \ |_| | |___
 |_| |_/_/   \_\___/|_____|
`

func banner() {
	fmt.Print(logo)
	line := " desktop helper v" + version
	fmt.Println(line)
	fmt.Println(" " + strings.Repeat("=", len(line)-1))
	fmt.Println()
}
