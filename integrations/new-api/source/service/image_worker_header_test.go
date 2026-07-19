package service

import (
	"testing"

	"github.com/QuantumNous/new-api/common"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
)

func TestImageRelayStateHeaderIsNeverCopiedFromUpstream(t *testing.T) {
	assert.False(t, ShouldCopyUpstreamHeader(nil, common.ImageRelayStateHeader, []string{common.ImageRelayStateNotForwarded}))
	assert.False(t, ShouldCopyUpstreamHeader(nil, "x-image-relay-state", []string{common.ImageRelayStateNotForwarded}))
	assert.True(t, ShouldCopyUpstreamHeader(nil, "X-Test-Header", []string{"safe"}))
}

func TestUpstreamRequestIDStillUsesDedicatedContextField(t *testing.T) {
	ctx, _ := gin.CreateTestContext(nil)
	assert.False(t, ShouldCopyUpstreamHeader(ctx, common.RequestIdKey, []string{"upstream-id"}))
	assert.Equal(t, "upstream-id", ctx.GetString(common.UpstreamRequestIdKey))
}
