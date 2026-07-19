package relay

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	relaycommon "github.com/QuantumNous/new-api/relay/common"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestImageWorkerRelayDropsNotForwardedMarkerAtDispatchBoundary(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)
	ctx.Set(common.ImageWorkerRelayContextKey, true)
	ctx.Header(common.ImageRelayStateHeader, common.ImageRelayStateNotForwarded)

	markImageWorkerRelayDispatched(ctx)

	assert.Empty(t, recorder.Header().Get(common.ImageRelayStateHeader))
	assert.True(t, ctx.GetBool(common.ImageWorkerDispatchedKey))
}

func TestOrdinaryImageRelayCannotMutateRelayStateHeader(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)
	ctx.Header(common.ImageRelayStateHeader, "ordinary-value")

	markImageWorkerRelayDispatched(ctx)

	assert.Equal(t, "ordinary-value", recorder.Header().Get(common.ImageRelayStateHeader))
	assert.False(t, ctx.GetBool(common.ImageWorkerDispatchedKey))
}

func TestImageWorkerResponseBodyFailsAtHardLimit(t *testing.T) {
	body := &imageWorkerResponseBody{
		body:      io.NopCloser(strings.NewReader("12345")),
		limit:     3,
		remaining: 3,
	}
	data, err := io.ReadAll(body)
	var maximumError *http.MaxBytesError
	require.True(t, errors.As(err, &maximumError))
	assert.Equal(t, []byte("123"), data)
	assert.Equal(t, int64(3), maximumError.Limit)
}

func TestImageWorkerResponseRejectsOversizedContentLengthBeforeRead(t *testing.T) {
	gin.SetMode(gin.TestMode)
	ctx, _ := gin.CreateTestContext(httptest.NewRecorder())
	ctx.Set(common.ImageWorkerRelayContextKey, true)
	response := &http.Response{
		Body:          io.NopCloser(strings.NewReader("unused")),
		ContentLength: imageWorkerMaxResponseBytes + 1,
	}
	err := protectImageWorkerResponse(ctx, &relaycommon.RelayInfo{}, response)
	var maximumError *http.MaxBytesError
	require.True(t, errors.As(err, &maximumError))
	assert.Equal(t, imageWorkerMaxResponseBytes, maximumError.Limit)
}
