package main

import (
	"example.com/api/store"
	hidden "example.com/lib/plugin"
	"example.com/lib/text"
	"example.com/plugin"
)

func main() {
	store.Open()
	text.Clean()
	plugin.Load()
	hidden.Load()
}
