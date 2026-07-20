package channel

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	appcommon "github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/dto"
	relaycommon "github.com/QuantumNous/new-api/relay/common"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type tokensKingdomRoundTripper func(*http.Request) (*http.Response, error)

func (roundTrip tokensKingdomRoundTripper) RoundTrip(request *http.Request) (*http.Response, error) {
	return roundTrip(request)
}

func tokensKingdomTestRequest(t *testing.T) (*gin.Context, *http.Request, *relaycommon.RelayInfo) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	ctx, _ := gin.CreateTestContext(nil)
	ctx.Set(appcommon.ImageWorkerRelayContextKey, true)
	request, err := http.NewRequest(http.MethodPost, "https://image.tokenskingdom.com/v1/images/edits", nil)
	require.NoError(t, err)
	request.Header.Set("Authorization", "Bearer upstream-secret")
	ctx.Request = request
	count := uint(1)
	info := &relaycommon.RelayInfo{
		RequestId: "img_022920a4-ac9f-4273-b4d8-2dc6d50d69ea",
		Request:   &dto.ImageRequest{N: &count},
		StartTime: time.Date(2026, 7, 20, 6, 0, 0, 0, time.UTC),
	}
	return ctx, request, info
}

func TestTokensKingdomRecoveryAddsTraceAndRecoversExactHistoryResult(t *testing.T) {
	ctx, request, info := tokensKingdomTestRequest(t)
	require.True(t, prepareTokensKingdomImageRecovery(ctx, request, info))
	assert.Equal(t, info.RequestId, request.Header.Get(tokensKingdomRequestIDHeader))
	assert.Equal(t, info.StartTime.Format(time.RFC3339Nano), request.Header.Get(tokensKingdomCreatedAtHeader))

	requests := 0
	client := &http.Client{Transport: tokensKingdomRoundTripper(func(historyRequest *http.Request) (*http.Response, error) {
		requests++
		assert.Equal(t, http.MethodGet, historyRequest.Method)
		assert.Equal(t, tokensKingdomHistoryPath, historyRequest.URL.Path)
		assert.Equal(t, "Bearer upstream-secret", historyRequest.Header.Get("Authorization"))
		body := `{"items":[]}`
		if requests == 2 {
			body = `{"items":[` +
				`{"clientRequestId":"other","url":"https://image.tokenskingdom.com/generated-images/wrong.png"},` +
				`{"clientRequestId":"` + info.RequestId + `","url":"https://image.tokenskingdom.com/generated-images/recovered.png"}` +
				`]}`
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     make(http.Header),
			Body:       io.NopCloser(strings.NewReader(body)),
		}, nil
	})}

	recovered := recoverTokensKingdomImageResponse(ctx.Request.Context(), client, request, info, []time.Duration{0, 0})
	require.NotNil(t, recovered)
	defer recovered.Body.Close()
	assert.Equal(t, http.StatusOK, recovered.StatusCode)
	assert.Equal(t, "application/json", recovered.Header.Get("Content-Type"))
	var payload struct {
		Created int64 `json:"created"`
		Data    []struct {
			URL string `json:"url"`
		} `json:"data"`
	}
	require.NoError(t, appcommon.DecodeJson(recovered.Body, &payload))
	assert.Positive(t, payload.Created)
	require.Len(t, payload.Data, 1)
	assert.Equal(t, "https://image.tokenskingdom.com/generated-images/recovered.png", payload.Data[0].URL)
	assert.Equal(t, 2, requests)
}

func TestTokensKingdomRecoveryRefusesUnboundOrUntrustedResults(t *testing.T) {
	ctx, request, info := tokensKingdomTestRequest(t)

	ctx.Set(appcommon.ImageWorkerRelayContextKey, false)
	assert.False(t, prepareTokensKingdomImageRecovery(ctx, request, info))
	ctx.Set(appcommon.ImageWorkerRelayContextKey, true)
	request.URL.Host = "example.com"
	assert.False(t, prepareTokensKingdomImageRecovery(ctx, request, info))
	request.URL.Host = tokensKingdomHost
	require.True(t, prepareTokensKingdomImageRecovery(ctx, request, info))

	client := &http.Client{Transport: tokensKingdomRoundTripper(func(*http.Request) (*http.Response, error) {
		body := `{"items":[` +
			`{"clientRequestId":"other","url":"https://image.tokenskingdom.com/generated-images/wrong-id.png"},` +
			`{"clientRequestId":"` + info.RequestId + `","url":"https://attacker.example/generated-images/wrong-host.png"}` +
			`]}`
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     make(http.Header),
			Body:       io.NopCloser(strings.NewReader(body)),
		}, nil
	})}

	assert.Nil(t, recoverTokensKingdomImageResponse(ctx.Request.Context(), client, request, info, []time.Duration{0}))
}

func TestTokensKingdomRecoveryStopsWhenContextIsCancelled(t *testing.T) {
	ctx, request, info := tokensKingdomTestRequest(t)
	require.True(t, prepareTokensKingdomImageRecovery(ctx, request, info))
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	client := &http.Client{Transport: tokensKingdomRoundTripper(func(*http.Request) (*http.Response, error) {
		t.Fatal("cancelled recovery must not call history")
		return nil, nil
	})}
	assert.Nil(t, recoverTokensKingdomImageResponse(cancelled, client, request, info, []time.Duration{time.Second}))
}

func TestUnexpectedEOFErrorRecognizesWrappedAndTextualTransportErrors(t *testing.T) {
	assert.True(t, isUnexpectedEOFError(io.ErrUnexpectedEOF))
	assert.True(t, isUnexpectedEOFError(errors.New("upstream returned unexpected EOF")))
	assert.False(t, isUnexpectedEOFError(errors.New("connection reset by peer")))
}
