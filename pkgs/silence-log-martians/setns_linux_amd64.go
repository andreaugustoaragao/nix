//go:build linux && amd64

package main

const (
	sysSetns    = 308
	cloneNewnet = 0x40000000
)
