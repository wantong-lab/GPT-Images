package channel

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	common2 "github.com/QuantumNous/new-api/common"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestImageWorkerOutboundRequestFollowsGinCancellation(t *testing.T) {
	gin.SetMode(gin.TestMode)
	parent, cancel := context.WithCancel(context.Background())
	ctx, _ := gin.CreateTestContext(httptest.NewRecorder())
	ctx.Request = httptest.NewRequest(http.MethodPost, "/v1/images/generations", nil).WithContext(parent)
	ctx.Set(common2.ImageWorkerRelayContextKey, true)

	request, err := http.NewRequest(http.MethodPost, "https://upstream.example/v1/images/generations", strings.NewReader(`{}`))
	require.NoError(t, err)
	request = bindImageWorkerRequestContext(ctx, request)
	cancel()
	assert.True(t, errors.Is(request.Context().Err(), context.Canceled))
}

func TestOrdinaryRelayRequestKeepsExistingContextBehavior(t *testing.T) {
	gin.SetMode(gin.TestMode)
	parent, cancel := context.WithCancel(context.Background())
	ctx, _ := gin.CreateTestContext(httptest.NewRecorder())
	ctx.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil).WithContext(parent)

	request, err := http.NewRequest(http.MethodPost, "https://upstream.example/v1/chat/completions", strings.NewReader(`{}`))
	require.NoError(t, err)
	request = bindImageWorkerRequestContext(ctx, request)
	cancel()
	assert.NoError(t, request.Context().Err())
}
