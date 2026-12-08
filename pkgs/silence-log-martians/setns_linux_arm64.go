//go:build linux && arm64

package main

const (
	sysSetns    = 268
	cloneNewnet = 0x40000000
)
