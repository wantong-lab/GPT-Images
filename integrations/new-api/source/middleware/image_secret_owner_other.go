//go:build !darwin && !linux

package middleware

import "os"

func imageSecretOwnerAllowed(_ os.FileInfo) bool {
	return false
}

func imageSecretFileAllowed(_ os.FileInfo) bool {
	return false
}
