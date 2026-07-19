//go:build darwin || linux

package middleware

import (
	"os"
	"syscall"
)

func imageSecretOwnerAllowed(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return false
	}
	effectiveUserID := uint32(os.Geteuid())
	return stat.Uid == 0 || stat.Uid == effectiveUserID
}

func imageSecretFileAllowed(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && imageSecretOwnerAllowed(info) && stat.Nlink == 1
}
