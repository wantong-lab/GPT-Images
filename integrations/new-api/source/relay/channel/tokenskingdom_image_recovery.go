package channel

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	appcommon "github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/dto"
	relaycommon "github.com/QuantumNous/new-api/relay/common"

	"github.com/gin-gonic/gin"
)

const (
	tokensKingdomHost                 = "image.tokenskingdom.com"
	tokensKingdomRequestIDHeader      = "X-TK-Client-Request-Id"
	tokensKingdomCreatedAtHeader      = "X-TK-Client-Created-At"
	tokensKingdomHistoryPath          = "/api/images/history"
	tokensKingdomMaximumHistoryBytes  = 4 * 1024 * 1024
	tokensKingdomMaximumRecoveredURLs = 10
	tokensKingdomHistoryTimeout       = 5 * time.Second
)

// Successful generations can appear in history well after the response connection closes.
var tokensKingdomRecoveryDelays = []time.Duration{
	0,
	900 * time.Millisecond,
	1500 * time.Millisecond,
	2400 * time.Millisecond,
	3600 * time.Millisecond,
	4800 * time.Millisecond,
	2500 * time.Millisecond,
	5 * time.Second,
	8 * time.Second,
	12 * time.Second,
	16 * time.Second,
}

type tokensKingdomHistoryItem struct {
	ClientRequestID string `json:"clientRequestId"`
	URL             string `json:"url"`
}

type tokensKingdomHistoryResponse struct {
	Items []tokensKingdomHistoryItem `json:"items"`
}

func isTokensKingdomImageRequest(c *gin.Context, req *http.Request, info *relaycommon.RelayInfo) bool {
	if c == nil || req == nil || req.URL == nil || info == nil ||
		!c.GetBool(appcommon.ImageWorkerRelayContextKey) || info.RequestId == "" {
		return false
	}
	if req.URL.Scheme != "https" || !strings.EqualFold(req.URL.Hostname(), tokensKingdomHost) {
		return false
	}
	return req.URL.Path == "/v1/images/generations" || req.URL.Path == "/v1/images/edits"
}

func isUnexpectedEOFError(err error) bool {
	return err != nil && (errors.Is(err, io.ErrUnexpectedEOF) || strings.Contains(strings.ToLower(err.Error()), "unexpected eof"))
}

func prepareTokensKingdomImageRecovery(c *gin.Context, req *http.Request, info *relaycommon.RelayInfo) bool {
	if !isTokensKingdomImageRequest(c, req, info) {
		return false
	}
	req.Header.Set(tokensKingdomRequestIDHeader, info.RequestId)
	createdAt := info.StartTime
	if createdAt.IsZero() {
		createdAt = time.Now()
	}
	req.Header.Set(tokensKingdomCreatedAtHeader, createdAt.UTC().Format(time.RFC3339Nano))
	return true
}

func tokensKingdomExpectedImageCount(info *relaycommon.RelayInfo) int {
	request, ok := info.Request.(*dto.ImageRequest)
	if !ok || request.N == nil || *request.N == 0 {
		return 1
	}
	count := int(*request.N)
	if count > tokensKingdomMaximumRecoveredURLs {
		return tokensKingdomMaximumRecoveredURLs
	}
	return count
}

func waitForTokensKingdomRecovery(ctx context.Context, delay time.Duration) bool {
	if delay <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func validTokensKingdomImageURL(rawURL string, requestURL *url.URL) bool {
	parsed, err := url.Parse(rawURL)
	return err == nil && parsed.IsAbs() && parsed.Scheme == "https" && parsed.User == nil &&
		parsed.Fragment == "" && strings.EqualFold(parsed.Host, requestURL.Host)
}

func loadTokensKingdomHistory(
	ctx context.Context,
	client *http.Client,
	request *http.Request,
) (tokensKingdomHistoryResponse, bool) {
	requestContext, cancel := context.WithTimeout(ctx, tokensKingdomHistoryTimeout)
	defer cancel()
	historyURL := *request.URL
	historyURL.Path = tokensKingdomHistoryPath
	historyURL.RawPath = ""
	historyURL.RawQuery = ""
	historyURL.Fragment = ""
	historyRequest, err := http.NewRequestWithContext(requestContext, http.MethodGet, historyURL.String(), nil)
	if err != nil {
		return tokensKingdomHistoryResponse{}, false
	}
	historyRequest.Header.Set("Accept", "application/json")
	historyRequest.Header.Set("Authorization", request.Header.Get("Authorization"))
	historyRequest.Header.Set("Cache-Control", "no-store")
	response, err := client.Do(historyRequest)
	if err != nil {
		return tokensKingdomHistoryResponse{}, false
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK ||
		response.ContentLength > tokensKingdomMaximumHistoryBytes {
		return tokensKingdomHistoryResponse{}, false
	}
	limited := &io.LimitedReader{R: response.Body, N: tokensKingdomMaximumHistoryBytes + 1}
	var history tokensKingdomHistoryResponse
	if err := appcommon.DecodeJson(limited, &history); err != nil || limited.N <= 0 {
		return tokensKingdomHistoryResponse{}, false
	}
	return history, true
}

func recoveredTokensKingdomURLs(
	history tokensKingdomHistoryResponse,
	requestID string,
	requestURL *url.URL,
	expected int,
) []string {
	urls := make([]string, 0, expected)
	seen := make(map[string]struct{}, expected)
	for _, item := range history.Items {
		if item.ClientRequestID != requestID || !validTokensKingdomImageURL(item.URL, requestURL) {
			continue
		}
		if _, exists := seen[item.URL]; exists {
			continue
		}
		seen[item.URL] = struct{}{}
		urls = append(urls, item.URL)
		if len(urls) == expected {
			return urls
		}
	}
	return nil
}

func syntheticTokensKingdomImageResponse(request *http.Request, urls []string) *http.Response {
	data := make([]map[string]string, len(urls))
	for index, imageURL := range urls {
		data[index] = map[string]string{"url": imageURL}
	}
	body, err := appcommon.Marshal(map[string]any{
		"created": time.Now().Unix(),
		"data":    data,
	})
	if err != nil {
		return nil
	}
	header := make(http.Header)
	header.Set("Content-Type", "application/json")
	header.Set("Content-Length", strconv.Itoa(len(body)))
	return &http.Response{
		Status:        "200 OK",
		StatusCode:    http.StatusOK,
		Header:        header,
		Body:          io.NopCloser(bytes.NewReader(body)),
		ContentLength: int64(len(body)),
		Request:       request,
	}
}

func recoverTokensKingdomImageResponse(
	ctx context.Context,
	client *http.Client,
	request *http.Request,
	info *relaycommon.RelayInfo,
	delays []time.Duration,
) *http.Response {
	if client == nil || request == nil || request.URL == nil || info == nil {
		return nil
	}
	expected := tokensKingdomExpectedImageCount(info)
	for _, delay := range delays {
		if !waitForTokensKingdomRecovery(ctx, delay) {
			return nil
		}
		history, ok := loadTokensKingdomHistory(ctx, client, request)
		if !ok {
			continue
		}
		urls := recoveredTokensKingdomURLs(history, info.RequestId, request.URL, expected)
		if len(urls) == expected {
			return syntheticTokensKingdomImageResponse(request, urls)
		}
	}
	return nil
}
