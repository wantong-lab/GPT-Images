package middleware

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"

	"github.com/gin-contrib/sessions"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

const (
	ImageServiceContextKey             = "image_service"
	ImageIntegrationRevisionContextKey = "image_integration_revision"
	ImageUserContextKey                = "image_user"
	imageInternalBodyLimit             = 1024 * 1024
	imageInternalNonceTTL              = 60 * time.Second
	imageInternalRequestTimeout        = 2 * time.Second
	imageInternalTimestampWindow       = 30 * time.Second
	imageWorkerRelayBindingTTL         = 35 * time.Minute
	imageWorkerBillingOutboxTTL        = 7 * 24 * time.Hour
	imageSecretMaxBytes                = 4096
	imageSecretMinBytes                = 32
)

var imageNoncePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43,128}$`)

const imageSSOAuthorizePath = "/api/image-sso/authorize"

const imageRegisterWorkerRelayBindingScript = `
local state = redis.call('HGET', KEYS[1], 'state')
if not state then
  redis.call('HSET', KEYS[1],
    'state', 'ready',
    'user_id', ARGV[1],
    'token_id', ARGV[2],
    'job_id', ARGV[3],
    'attempt_id', ARGV[4],
    'request_id', ARGV[5])
  redis.call('EXPIRE', KEYS[1], ARGV[6])
  return 1
end
if state ~= 'ready' then
  return 0
end
if redis.call('HGET', KEYS[1], 'user_id') ~= ARGV[1]
  or redis.call('HGET', KEYS[1], 'token_id') ~= ARGV[2]
  or redis.call('HGET', KEYS[1], 'job_id') ~= ARGV[3]
  or redis.call('HGET', KEYS[1], 'attempt_id') ~= ARGV[4]
  or redis.call('HGET', KEYS[1], 'request_id') ~= ARGV[5] then
  return 0
end
redis.call('EXPIRE', KEYS[1], ARGV[6])
return 1
`

const imageConsumeWorkerRelayBindingScript = `
if redis.call('HGET', KEYS[1], 'state') ~= 'ready' then
  return 0
end
if redis.call('HGET', KEYS[1], 'user_id') ~= ARGV[1]
  or redis.call('HGET', KEYS[1], 'token_id') ~= ARGV[2]
  or redis.call('HGET', KEYS[1], 'job_id') ~= ARGV[3]
  or redis.call('HGET', KEYS[1], 'attempt_id') ~= ARGV[4]
  or redis.call('HGET', KEYS[1], 'request_id') ~= ARGV[5] then
  return 0
end
redis.call('HSET', KEYS[1], 'state', 'consumed')
redis.call('EXPIRE', KEYS[1], ARGV[6])
return 1
`

const imageCompleteWorkerBillingScript = `
local state = redis.call('HGET', KEYS[1], 'state')
if state ~= 'consumed' and state ~= 'completed' then
  return 0
end
if redis.call('HGET', KEYS[1], 'user_id') ~= ARGV[1]
  or redis.call('HGET', KEYS[1], 'token_id') ~= ARGV[2]
  or redis.call('HGET', KEYS[1], 'request_id') ~= ARGV[3] then
  return 0
end
if state == 'completed' then
  if redis.call('HGET', KEYS[1], 'completed_at') ~= ARGV[4]
    or redis.call('HGET', KEYS[1], 'net_quota') ~= ARGV[5]
    or redis.call('HGET', KEYS[1], 'model_name') ~= ARGV[6] then
    return 0
  end
else
  redis.call('HSET', KEYS[1],
    'state', 'completed',
    'completed_at', ARGV[4],
    'net_quota', ARGV[5],
    'model_name', ARGV[6])
end
redis.call('EXPIRE', KEYS[1], ARGV[7])
return 1
`

const imageLoadWorkerBillingScript = `
if redis.call('HGET', KEYS[1], 'state') ~= 'completed' then
  return {'missing'}
end
if redis.call('HGET', KEYS[1], 'user_id') ~= ARGV[1]
  or redis.call('HGET', KEYS[1], 'token_id') ~= ARGV[2]
  or redis.call('HGET', KEYS[1], 'request_id') ~= ARGV[3] then
  return {'mismatch'}
end
return {
  'ok',
  redis.call('HGET', KEYS[1], 'completed_at'),
  redis.call('HGET', KEYS[1], 'net_quota'),
  redis.call('HGET', KEYS[1], 'model_name') or ''
}
`

type ImageWorkerRelayBinding struct {
	UserID    int
	TokenID   int
	JobID     string
	AttemptID string
	RequestID string
}

var imageServicePaths = map[string]map[string]struct{}{
	"web": {
		"/api/image-internal/v1/sso/prepare":                  {},
		"/api/image-internal/v1/sso/exchange":                 {},
		"/api/image-internal/v1/users/verify":                 {},
		"/api/image-internal/v1/tokens/list":                  {},
		"/api/image-internal/v1/tokens/models":                {},
		"/api/image-internal/v1/integration/probe/web":        {},
		"/api/image-internal/v1/integration/prepare":          {},
		"/api/image-internal/v1/integration/commit":           {},
		"/api/image-internal/v1/integration/status":           {},
		"/api/image-internal/v1/integration/ack":              {},
		"/api/image-internal/v1/integration/current-manifest": {},
		"/api/image-internal/v1/integration/model-readiness":  {},
	},
	"worker": {
		"/api/image-internal/v1/tokens/key":               {},
		"/api/image-internal/v1/logs/lookup":              {},
		"/api/image-internal/v1/integration/probe/worker": {},
	},
}

func ImageSessionAuth() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Header("Cache-Control", "no-store, no-cache, must-revalidate, private, max-age=0")
		c.Header("Pragma", "no-cache")
		c.Header("Referrer-Policy", "no-referrer")
		session := sessions.Default(c)
		userID, ok := session.Get("id").(int)
		if !ok || userID <= 0 {
			loginPath := "/login"
			if common.GetTheme() == "default" {
				loginPath = "/sign-in"
			}
			target, _ := url.Parse(loginPath)
			query := target.Query()
			query.Set("redirect", imageSSOAuthorizePath)
			target.RawQuery = query.Encode()
			c.Redirect(http.StatusFound, target.String())
			c.Abort()
			return
		}
		user, err := model.GetImageIntegrationUser(userID)
		if errors.Is(err, gorm.ErrRecordNotFound) || (err == nil && !imageUserIsActive(user)) {
			c.JSON(http.StatusForbidden, gin.H{"error": "identity rejected"})
			c.Abort()
			return
		}
		if err != nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"error": "identity service unavailable"})
			c.Abort()
			return
		}
		c.Set(ImageUserContextKey, user)
		c.Set("id", user.Id)
		c.Set("username", user.Username)
		c.Set("role", user.Role)
		c.Set("status", user.Status)
		c.Set("group", user.Group)
		c.Next()
	}
}

func imageUserIsActive(user *model.User) bool {
	if user == nil || user.Status != common.UserStatusEnabled || strings.TrimSpace(user.Username) == "" {
		return false
	}
	return user.Role == common.RoleCommonUser || user.Role == common.RoleAdminUser || user.Role == common.RoleRootUser
}

func CanonicalImageRequest(method string, path string, timestamp string, nonce string, body []byte) string {
	bodyHash := sha256.Sum256(body)
	return strings.ToUpper(method) + "\n" + path + "\n" + timestamp + "\n" + nonce + "\n" + hex.EncodeToString(bodyHash[:])
}

func CanonicalImageRequestWithRevision(method string, path string, timestamp string, nonce string, revision string, body []byte) string {
	bodyHash := sha256.Sum256(body)
	return strings.ToUpper(method) + "\n" + path + "\n" + timestamp + "\n" + nonce + "\n" + revision + "\n" + hex.EncodeToString(bodyHash[:])
}

func ImageHMACAuth() gin.HandlerFunc {
	return func(c *gin.Context) {
		if !common.RedisEnabled || common.RDB == nil {
			abortImageService(c, http.StatusServiceUnavailable)
			return
		}

		body, err := readImageRequestBody(c)
		if err != nil {
			status := http.StatusBadRequest
			if _, ok := err.(*http.MaxBytesError); ok {
				status = http.StatusRequestEntityTooLarge
			}
			abortImageService(c, status)
			return
		}

		serviceName := c.GetHeader("X-Image-Service")
		timestampRaw := c.GetHeader("X-Image-Timestamp")
		nonce := c.GetHeader("X-Image-Nonce")
		revisionRaw := c.GetHeader("X-Image-Integration-Revision")
		signatureRaw := c.GetHeader("X-Image-Signature")
		if !imageServiceAllowsPath(serviceName, c.Request.URL.Path) || !imageNoncePattern.MatchString(nonce) {
			abortImageService(c, http.StatusUnauthorized)
			return
		}
		timestamp, err := strconv.ParseInt(timestampRaw, 10, 64)
		if err != nil || timestamp <= 0 {
			abortImageService(c, http.StatusUnauthorized)
			return
		}
		now := time.Now().Unix()
		windowSeconds := int64(imageInternalTimestampWindow / time.Second)
		if timestamp < now-windowSeconds || timestamp > now+windowSeconds {
			abortImageService(c, http.StatusUnauthorized)
			return
		}
		revision, err := strconv.ParseInt(revisionRaw, 10, 64)
		if err != nil || revision <= 0 || strconv.FormatInt(revision, 10) != revisionRaw {
			abortImageService(c, http.StatusUnauthorized)
			return
		}

		secretPath, err := model.ImageIntegrationAuthentication(serviceName, c.Request.URL.Path, revision)
		if errors.Is(err, model.ErrImageIntegrationConflict) {
			abortImageService(c, http.StatusConflict)
			return
		}
		if err != nil {
			abortImageService(c, http.StatusServiceUnavailable)
			return
		}
		secret, err := readImageIntegrationRevisionSecret(secretPath, serviceName)
		if err != nil {
			abortImageService(c, http.StatusServiceUnavailable)
			return
		}
		mac := hmac.New(sha256.New, secret)
		_, _ = mac.Write([]byte(CanonicalImageRequestWithRevision(c.Request.Method, c.Request.URL.Path, timestampRaw, nonce, revisionRaw, body)))
		expected := mac.Sum(nil)
		clear(secret)

		provided, err := hex.DecodeString(signatureRaw)
		if err != nil || len(provided) != sha256.Size || !hmac.Equal(expected, provided) {
			abortImageService(c, http.StatusUnauthorized)
			return
		}

		nonceHash := sha256.Sum256([]byte(nonce))
		ctx, cancel := contextWithImageTimeout(c)
		accepted, err := common.RDB.SetNX(
			ctx,
			"image-service:nonce:"+hex.EncodeToString(nonceHash[:]),
			"1",
			imageInternalNonceTTL,
		).Result()
		cancel()
		if err != nil {
			abortImageService(c, http.StatusServiceUnavailable)
			return
		}
		if !accepted {
			abortImageService(c, http.StatusUnauthorized)
			return
		}

		c.Set(ImageServiceContextKey, serviceName)
		c.Set(ImageIntegrationRevisionContextKey, revision)
		c.Next()
	}
}

func readImageIntegrationRevisionSecret(secretPath string, serviceName string) ([]byte, error) {
	if serviceName != "web" && serviceName != "worker" {
		return nil, errors.New("service secret is unavailable")
	}
	directory := filepath.Dir(secretPath)
	webPath := filepath.Join(directory, "web.key")
	workerPath := filepath.Join(directory, "worker.key")
	if filepath.Clean(secretPath) != map[string]string{"web": webPath, "worker": workerPath}[serviceName] {
		return nil, errors.New("service secret is unavailable")
	}
	webSecret, webInfo, err := readImageSecretFile(webPath)
	if err != nil {
		return nil, err
	}
	workerSecret, workerInfo, err := readImageSecretFile(workerPath)
	if err != nil {
		clear(webSecret)
		return nil, err
	}
	if os.SameFile(webInfo, workerInfo) || hmac.Equal(webSecret, workerSecret) {
		clear(webSecret)
		clear(workerSecret)
		return nil, errors.New("service secret is unavailable")
	}
	if serviceName == "web" {
		clear(workerSecret)
		return webSecret, nil
	}
	clear(webSecret)
	return workerSecret, nil
}

func readImageIntegrationCurrentSecret(serviceName string) ([]byte, error) {
	secretPath, err := model.ImageIntegrationCurrentKeyPath(serviceName)
	if err != nil {
		return nil, err
	}
	return readImageIntegrationRevisionSecret(secretPath, serviceName)
}

func RequireImageService(expected string) gin.HandlerFunc {
	return func(c *gin.Context) {
		if c.GetString(ImageServiceContextKey) != expected {
			abortImageService(c, http.StatusUnauthorized)
			return
		}
		c.Next()
	}
}

func imageServiceAllowsPath(serviceName string, path string) bool {
	paths, ok := imageServicePaths[serviceName]
	if !ok {
		return false
	}
	_, ok = paths[path]
	return ok
}

func validImageWorkerUUID(value string) bool {
	parsed, err := uuid.Parse(value)
	return err == nil && parsed != uuid.Nil && parsed.String() == value && parsed.Variant() == uuid.RFC4122 &&
		(parsed.Version() == uuid.Version(4) || parsed.Version() == uuid.Version(7))
}

func validImageWorkerRequestID(value string) bool {
	return strings.HasPrefix(value, "img_") && validImageWorkerUUID(strings.TrimPrefix(value, "img_"))
}

func IsValidImageWorkerRelayBinding(binding ImageWorkerRelayBinding) bool {
	return binding.UserID > 0 && binding.TokenID > 0 && validImageWorkerUUID(binding.JobID) &&
		validImageWorkerUUID(binding.AttemptID) && validImageWorkerRequestID(binding.RequestID)
}

func imageWorkerRelayRedisKey(requestID string) string {
	digest := sha256.Sum256([]byte(requestID))
	return "image-worker:relay:" + hex.EncodeToString(digest[:])
}

func evalImageWorkerRelayBinding(ctx context.Context, script string, binding ImageWorkerRelayBinding) (bool, error) {
	if !common.RedisEnabled || common.RDB == nil || !IsValidImageWorkerRelayBinding(binding) {
		return false, errors.New("image worker relay binding is unavailable")
	}
	requestContext, cancel := context.WithTimeout(ctx, imageInternalRequestTimeout)
	defer cancel()
	result, err := common.RDB.Eval(
		requestContext,
		script,
		[]string{imageWorkerRelayRedisKey(binding.RequestID)},
		strconv.Itoa(binding.UserID),
		strconv.Itoa(binding.TokenID),
		binding.JobID,
		binding.AttemptID,
		binding.RequestID,
		int(imageWorkerRelayBindingTTL/time.Second),
	).Int64()
	if err != nil {
		return false, err
	}
	return result == 1, nil
}

func RegisterImageWorkerRelayBinding(ctx context.Context, binding ImageWorkerRelayBinding) (bool, error) {
	return evalImageWorkerRelayBinding(ctx, imageRegisterWorkerRelayBindingScript, binding)
}

func consumeImageWorkerRelayBinding(ctx context.Context, binding ImageWorkerRelayBinding) (bool, error) {
	return evalImageWorkerRelayBinding(ctx, imageConsumeWorkerRelayBindingScript, binding)
}

func validImageWorkerBillingSummary(summary common.ImageWorkerBillingSummary) bool {
	return summary.CompletedAt > 0 && summary.NetQuota >= 0 && summary.NetQuota <= math.MaxInt32 && len(summary.ModelName) <= 255
}

func CompleteImageWorkerBilling(
	ctx context.Context,
	requestID string,
	userID int,
	tokenID int,
	summary common.ImageWorkerBillingSummary,
) (bool, error) {
	if !common.RedisEnabled || common.RDB == nil || !validImageWorkerRequestID(requestID) ||
		userID <= 0 || tokenID <= 0 || !validImageWorkerBillingSummary(summary) {
		return false, errors.New("image worker billing outbox is unavailable")
	}
	requestContext, cancel := context.WithTimeout(ctx, imageInternalRequestTimeout)
	defer cancel()
	result, err := common.RDB.Eval(
		requestContext,
		imageCompleteWorkerBillingScript,
		[]string{imageWorkerRelayRedisKey(requestID)},
		strconv.Itoa(userID),
		strconv.Itoa(tokenID),
		requestID,
		strconv.FormatInt(summary.CompletedAt, 10),
		strconv.FormatInt(summary.NetQuota, 10),
		summary.ModelName,
		int(imageWorkerBillingOutboxTTL/time.Second),
	).Int64()
	if err != nil {
		return false, err
	}
	return result == 1, nil
}

func LoadImageWorkerBilling(
	ctx context.Context,
	requestID string,
	userID int,
	tokenID int,
) (common.ImageWorkerBillingSummary, bool, error) {
	if !common.RedisEnabled || common.RDB == nil || !validImageWorkerRequestID(requestID) || userID <= 0 || tokenID <= 0 {
		return common.ImageWorkerBillingSummary{}, false, errors.New("image worker billing outbox is unavailable")
	}
	requestContext, cancel := context.WithTimeout(ctx, imageInternalRequestTimeout)
	defer cancel()
	values, err := common.RDB.Eval(
		requestContext,
		imageLoadWorkerBillingScript,
		[]string{imageWorkerRelayRedisKey(requestID)},
		strconv.Itoa(userID),
		strconv.Itoa(tokenID),
		requestID,
	).StringSlice()
	if err != nil {
		return common.ImageWorkerBillingSummary{}, false, err
	}
	if len(values) == 1 && values[0] == "missing" {
		return common.ImageWorkerBillingSummary{}, false, nil
	}
	if len(values) != 4 || values[0] != "ok" {
		return common.ImageWorkerBillingSummary{}, false, errors.New("image worker billing outbox identity mismatch")
	}
	completedAt, completedAtErr := strconv.ParseInt(values[1], 10, 64)
	netQuota, netQuotaErr := strconv.ParseInt(values[2], 10, 64)
	summary := common.ImageWorkerBillingSummary{
		CompletedAt: completedAt,
		ModelName:   values[3],
		NetQuota:    netQuota,
	}
	if completedAtErr != nil || netQuotaErr != nil || !validImageWorkerBillingSummary(summary) {
		return common.ImageWorkerBillingSummary{}, false, errors.New("invalid image worker billing outbox")
	}
	return summary, true, nil
}

func imageWorkerRelayPath(path string) bool {
	return path == "/v1/images/generations" || path == "/v1/images/edits"
}

func imageWorkerRelayHeaders(c *gin.Context) (ImageWorkerRelayBinding, bool) {
	binding := ImageWorkerRelayBinding{
		UserID:    c.GetInt("id"),
		TokenID:   c.GetInt("token_id"),
		JobID:     c.GetHeader(common.ImageWorkerJobIdHeader),
		AttemptID: c.GetHeader(common.ImageWorkerAttemptIdHeader),
		RequestID: c.GetHeader(common.ImageWorkerRequestIdHeader),
	}
	present := binding.JobID != "" || binding.AttemptID != "" || binding.RequestID != ""
	return binding, present
}

func clearImageWorkerRelayHeaders(c *gin.Context) {
	c.Request.Header.Del(common.ImageWorkerJobIdHeader)
	c.Request.Header.Del(common.ImageWorkerAttemptIdHeader)
	c.Request.Header.Del(common.ImageWorkerRequestIdHeader)
}

func abortImageWorkerRelay(c *gin.Context, status int) {
	c.Header("Cache-Control", "no-store")
	c.JSON(status, gin.H{"error": gin.H{
		"code":    "image_worker_relay_rejected",
		"message": "image worker relay request rejected",
		"type":    "new_api_error",
	}})
	c.Abort()
}

// ImageWorkerRelayBinding consumes a pre-registered Worker attempt after
// TokenAuth has established the authoritative user and Token identities.
// Requests without the dedicated headers retain the ordinary image API path.
func ImageWorkerRelayBindingAuth() gin.HandlerFunc {
	return func(c *gin.Context) {
		binding, present := imageWorkerRelayHeaders(c)
		if !present {
			c.Next()
			return
		}
		if !imageWorkerRelayPath(c.Request.URL.Path) || !IsValidImageWorkerRelayBinding(binding) {
			clearImageWorkerRelayHeaders(c)
			abortImageWorkerRelay(c, http.StatusUnauthorized)
			return
		}
		consumed, err := consumeImageWorkerRelayBinding(c.Request.Context(), binding)
		if err != nil {
			clearImageWorkerRelayHeaders(c)
			abortImageWorkerRelay(c, http.StatusServiceUnavailable)
			return
		}
		if !consumed {
			clearImageWorkerRelayHeaders(c)
			abortImageWorkerRelay(c, http.StatusUnauthorized)
			return
		}

		clearImageWorkerRelayHeaders(c)
		c.Set(common.ImageWorkerRelayContextKey, true)
		c.Set(common.RequestIdKey, binding.RequestID)
		requestContext := context.WithValue(c.Request.Context(), common.RequestIdKey, binding.RequestID)
		c.Request = c.Request.WithContext(requestContext)
		c.Header(common.RequestIdKey, binding.RequestID)
		// Keep this marker on every controlled failure until ImageHelper enters
		// adaptor.DoRequest. At that boundary the request may have reached an
		// upstream and the marker is removed permanently.
		c.Header(common.ImageRelayStateHeader, common.ImageRelayStateNotForwarded)
		c.Next()
	}
}

func ImageInternalRateLimit() gin.HandlerFunc {
	return func(c *gin.Context) {
		if !common.RedisEnabled || common.RDB == nil {
			abortImageService(c, http.StatusServiceUnavailable)
			return
		}
		serviceName := c.GetString(ImageServiceContextKey)
		if serviceName != "web" && serviceName != "worker" {
			abortImageService(c, http.StatusUnauthorized)
			return
		}
		limit := common.GetEnvOrDefault("IMAGE_INTERNAL_RATE_LIMIT", 600)
		duration := common.GetEnvOrDefault("IMAGE_INTERNAL_RATE_LIMIT_DURATION", 60)
		if limit <= 0 || duration <= 0 {
			abortImageService(c, http.StatusServiceUnavailable)
			return
		}
		bucket := time.Now().Unix() / int64(duration)
		key := fmt.Sprintf("image-service:rate:%s:%d", serviceName, bucket)
		ctx, cancel := contextWithImageTimeout(c)
		result, err := common.RDB.Eval(ctx, `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return count
`, []string{key}, duration+1).Int64()
		cancel()
		if err != nil {
			abortImageService(c, http.StatusServiceUnavailable)
			return
		}
		if result > int64(limit) {
			abortImageService(c, http.StatusTooManyRequests)
			return
		}
		c.Next()
	}
}

func contextWithImageTimeout(c *gin.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(c.Request.Context(), imageInternalRequestTimeout)
}

func readImageRequestBody(c *gin.Context) ([]byte, error) {
	body := http.MaxBytesReader(c.Writer, c.Request.Body, imageInternalBodyLimit)
	data, err := io.ReadAll(body)
	_ = body.Close()
	if err != nil {
		return nil, err
	}
	c.Request.Body = io.NopCloser(bytes.NewReader(data))
	return data, nil
}

func readImageServiceSecret(serviceName string) ([]byte, error) {
	if serviceName != "web" && serviceName != "worker" {
		return nil, errors.New("service secret is unavailable")
	}

	webPath := os.Getenv("IMAGE_SSO_HMAC_FILE")
	workerPath := os.Getenv("IMAGE_WORKER_HMAC_FILE")
	if webPath == "" || workerPath == "" ||
		!filepath.IsAbs(webPath) || !filepath.IsAbs(workerPath) ||
		filepath.Clean(webPath) == filepath.Clean(workerPath) {
		return nil, errors.New("service secret is unavailable")
	}

	webSecret, webInfo, err := readImageSecretFile(webPath)
	if err != nil {
		return nil, err
	}
	workerSecret, workerInfo, err := readImageSecretFile(workerPath)
	if err != nil {
		clear(webSecret)
		return nil, err
	}
	if os.SameFile(webInfo, workerInfo) || hmac.Equal(webSecret, workerSecret) {
		clear(webSecret)
		clear(workerSecret)
		return nil, errors.New("service secret is unavailable")
	}

	if serviceName == "web" {
		clear(workerSecret)
		return webSecret, nil
	}
	clear(webSecret)
	return workerSecret, nil
}

func readImageSecretFile(path string) ([]byte, os.FileInfo, error) {
	pathInfo, err := os.Lstat(path)
	if err != nil || pathInfo.Mode()&os.ModeSymlink != 0 || !pathInfo.Mode().IsRegular() {
		return nil, nil, errors.New("service secret is unavailable")
	}
	if pathInfo.Size() < imageSecretMinBytes || pathInfo.Size() > imageSecretMaxBytes || pathInfo.Mode().Perm()&0o022 != 0 {
		return nil, nil, errors.New("service secret is unavailable")
	}

	file, err := os.Open(path)
	if err != nil {
		return nil, nil, errors.New("service secret is unavailable")
	}
	defer file.Close()
	openedInfo, err := file.Stat()
	if err != nil || !openedInfo.Mode().IsRegular() || !os.SameFile(pathInfo, openedInfo) ||
		openedInfo.Size() < imageSecretMinBytes || openedInfo.Size() > imageSecretMaxBytes ||
		openedInfo.Mode().Perm()&0o022 != 0 {
		return nil, nil, errors.New("service secret is unavailable")
	}
	if !imageSecretFileAllowed(openedInfo) {
		return nil, nil, errors.New("service secret is unavailable")
	}
	if !imageSecretDirectoriesAllowed(filepath.Dir(path)) {
		return nil, nil, errors.New("service secret is unavailable")
	}
	secret, err := io.ReadAll(io.LimitReader(file, imageSecretMaxBytes+1))
	if err != nil || len(secret) < imageSecretMinBytes || len(secret) > imageSecretMaxBytes {
		clear(secret)
		return nil, nil, errors.New("service secret is unavailable")
	}
	return secret, openedInfo, nil
}

func imageSecretDirectoriesAllowed(path string) bool {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || !filepath.IsAbs(resolved) {
		return false
	}
	info, err := os.Lstat(resolved)
	return err == nil && info.IsDir() && info.Mode().Perm()&0o022 == 0 && imageSecretOwnerAllowed(info)
}

func abortImageService(c *gin.Context, status int) {
	c.Header("Cache-Control", "no-store")
	c.JSON(status, gin.H{"error": "image integration request rejected"})
	c.Abort()
}
