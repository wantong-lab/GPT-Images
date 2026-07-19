package middleware

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"

	"github.com/gin-contrib/sessions"
	"github.com/gin-contrib/sessions/cookie"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/go-redis/redis/v8"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func imageSecretFixture(t *testing.T, name string, value []byte) string {
	t.Helper()
	directory, err := os.MkdirTemp(".", ".image-secret-")
	require.NoError(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(directory) })
	path := filepath.Join(directory, name)
	path, err = filepath.Abs(path)
	require.NoError(t, err)
	require.NoError(t, os.Chmod(directory, 0o700))
	require.NoError(t, os.WriteFile(path, value, 0o600))
	return path
}

func setupImageHMACTest(t *testing.T) (*redis.Client, []byte, []byte) {
	t.Helper()
	redisAddress := os.Getenv("IMAGE_TEST_REDIS_ADDR")
	if redisAddress == "" {
		t.Skip("IMAGE_TEST_REDIS_ADDR is required for the Redis contract test")
	}
	client := redis.NewClient(&redis.Options{Addr: redisAddress, DB: 14})
	require.NoError(t, client.FlushDB(context.Background()).Err())
	webSecret := []byte(strings.Repeat("w", 32))
	workerSecret := []byte(strings.Repeat("k", 32))
	webPath := imageSecretFixture(t, "web-secret", webSecret)
	workerPath := imageSecretFixture(t, "worker-secret", workerSecret)

	previousRDB := common.RDB
	previousEnabled := common.RedisEnabled
	previousDB := model.DB
	protocolDB, err := gorm.Open(sqlite.Open(fmt.Sprintf("file:%s_hmac?mode=memory&cache=shared", strings.ReplaceAll(t.Name(), "/", "_"))), &gorm.Config{})
	require.NoError(t, err)
	model.DB = protocolDB
	require.NoError(t, protocolDB.AutoMigrate(&model.ImageIntegrationState{}))
	secretRoot := t.TempDir()
	require.NoError(t, os.Chmod(secretRoot, 0o700))
	versionDirectory := filepath.Join(secretRoot, "candidates", "v00000000000000000001")
	require.NoError(t, os.MkdirAll(versionDirectory, 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(versionDirectory, "web.key"), webSecret, 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(versionDirectory, "worker.key"), workerSecret, 0o600))
	previousProtocolRoot, hadProtocolRoot := os.LookupEnv("IMAGE_INTEGRATION_SECRET_DIR")
	require.NoError(t, os.Setenv("IMAGE_INTEGRATION_SECRET_DIR", secretRoot))
	require.NoError(t, protocolDB.Create(&model.ImageIntegrationState{
		ID: 1, CurrentRevision: 1, RevisionHighWater: 1, CurrentKeyVersion: 1,
		CurrentSvelteURL:         "https://images.example.test",
		CurrentWebFingerprint:    "sha256:" + strings.Repeat("a", 64),
		CurrentWorkerFingerprint: "sha256:" + strings.Repeat("b", 64),
		CandidatePhase:           model.ImageIntegrationCandidateNone,
	}).Error)
	previousWebPath, hadWebPath := os.LookupEnv("IMAGE_SSO_HMAC_FILE")
	previousWorkerPath, hadWorkerPath := os.LookupEnv("IMAGE_WORKER_HMAC_FILE")
	previousLimit, hadLimit := os.LookupEnv("IMAGE_INTERNAL_RATE_LIMIT")
	previousDuration, hadDuration := os.LookupEnv("IMAGE_INTERNAL_RATE_LIMIT_DURATION")
	common.RDB = client
	common.RedisEnabled = true
	require.NoError(t, os.Setenv("IMAGE_SSO_HMAC_FILE", webPath))
	require.NoError(t, os.Setenv("IMAGE_WORKER_HMAC_FILE", workerPath))
	require.NoError(t, os.Setenv("IMAGE_INTERNAL_RATE_LIMIT", "600"))
	require.NoError(t, os.Setenv("IMAGE_INTERNAL_RATE_LIMIT_DURATION", "60"))
	t.Cleanup(func() {
		common.RDB = previousRDB
		common.RedisEnabled = previousEnabled
		model.DB = previousDB
		restoreImageEnv(t, "IMAGE_INTEGRATION_SECRET_DIR", previousProtocolRoot, hadProtocolRoot)
		restoreImageEnv(t, "IMAGE_SSO_HMAC_FILE", previousWebPath, hadWebPath)
		restoreImageEnv(t, "IMAGE_WORKER_HMAC_FILE", previousWorkerPath, hadWorkerPath)
		restoreImageEnv(t, "IMAGE_INTERNAL_RATE_LIMIT", previousLimit, hadLimit)
		restoreImageEnv(t, "IMAGE_INTERNAL_RATE_LIMIT_DURATION", previousDuration, hadDuration)
		_ = client.Close()
	})
	return client, webSecret, workerSecret
}

func restoreImageEnv(t *testing.T, name string, value string, existed bool) {
	t.Helper()
	if existed {
		require.NoError(t, os.Setenv(name, value))
		return
	}
	require.NoError(t, os.Unsetenv(name))
}

func signedImageRequest(method string, path string, serviceName string, nonce string, timestamp int64, body []byte, secret []byte) *http.Request {
	timestampRaw := strconv.FormatInt(timestamp, 10)
	revision := "1"
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write([]byte(CanonicalImageRequestWithRevision(method, path, timestampRaw, nonce, revision, body)))
	request := httptest.NewRequest(method, path, bytes.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Image-Service", serviceName)
	request.Header.Set("X-Image-Timestamp", timestampRaw)
	request.Header.Set("X-Image-Nonce", nonce)
	request.Header.Set("X-Image-Integration-Revision", revision)
	request.Header.Set("X-Image-Signature", hex.EncodeToString(mac.Sum(nil)))
	return request
}

func imageHMACTestRouter(serviceName string) *gin.Engine {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.Use(ImageHMACAuth(), ImageInternalRateLimit())
	router.POST("/api/image-internal/v1/users/verify", RequireImageService(serviceName), func(c *gin.Context) {
		c.Status(http.StatusNoContent)
	})
	return router
}

type imageHMACGolden struct {
	Secret     string `json:"secret"`
	Method     string `json:"method"`
	Path       string `json:"path"`
	Timestamp  string `json:"timestamp"`
	Nonce      string `json:"nonce"`
	Revision   string `json:"revision"`
	Body       string `json:"body"`
	BodySHA256 string `json:"body_sha256"`
	Canonical  string `json:"canonical"`
	Signature  string `json:"signature"`
}

func TestCanonicalImageRequestMatchesSharedGoldenFixture(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("testdata", "image_hmac_golden.json"))
	require.NoError(t, err)
	var fixture imageHMACGolden
	require.NoError(t, common.Unmarshal(data, &fixture))

	body := []byte(fixture.Body)
	digest := sha256.Sum256(body)
	assert.Equal(t, fixture.BodySHA256, hex.EncodeToString(digest[:]))
	canonical := CanonicalImageRequestWithRevision(fixture.Method, fixture.Path, fixture.Timestamp, fixture.Nonce, fixture.Revision, body)
	assert.Equal(t, fixture.Canonical, canonical)

	secret := []byte(fixture.Secret)
	mac := hmac.New(sha256.New, secret)
	_, err = mac.Write([]byte(canonical))
	require.NoError(t, err)
	assert.Equal(t, fixture.Signature, hex.EncodeToString(mac.Sum(nil)))
	clear(secret)
}

func TestImageServiceSecretsMustBeSecureAndDistinct(t *testing.T) {
	webValue := []byte(strings.Repeat("w", 32))
	workerValue := []byte(strings.Repeat("k", 32))

	t.Run("loads both services only when both files are valid", func(t *testing.T) {
		webPath := imageSecretFixture(t, "web-secret", webValue)
		workerPath := imageSecretFixture(t, "worker-secret", workerValue)
		t.Setenv("IMAGE_SSO_HMAC_FILE", webPath)
		t.Setenv("IMAGE_WORKER_HMAC_FILE", workerPath)

		loadedWeb, err := readImageServiceSecret("web")
		require.NoError(t, err)
		assert.Equal(t, webValue, loadedWeb)
		clear(loadedWeb)
		loadedWorker, err := readImageServiceSecret("worker")
		require.NoError(t, err)
		assert.Equal(t, workerValue, loadedWorker)
		clear(loadedWorker)
	})

	t.Run("rejects missing counterpart", func(t *testing.T) {
		webPath := imageSecretFixture(t, "web-secret", webValue)
		t.Setenv("IMAGE_SSO_HMAC_FILE", webPath)
		t.Setenv("IMAGE_WORKER_HMAC_FILE", "")
		_, err := readImageServiceSecret("web")
		require.Error(t, err)
	})

	t.Run("rejects same path", func(t *testing.T) {
		path := imageSecretFixture(t, "shared-secret", webValue)
		t.Setenv("IMAGE_SSO_HMAC_FILE", path)
		t.Setenv("IMAGE_WORKER_HMAC_FILE", path)
		_, err := readImageServiceSecret("web")
		require.Error(t, err)
	})

	t.Run("rejects different files with same content", func(t *testing.T) {
		webPath := imageSecretFixture(t, "web-secret", webValue)
		workerPath := imageSecretFixture(t, "worker-secret", webValue)
		t.Setenv("IMAGE_SSO_HMAC_FILE", webPath)
		t.Setenv("IMAGE_WORKER_HMAC_FILE", workerPath)
		_, err := readImageServiceSecret("worker")
		require.Error(t, err)
	})

	t.Run("rejects same inode through a hard link", func(t *testing.T) {
		webPath := imageSecretFixture(t, "web-secret", webValue)
		hardLinkDirectory, err := os.MkdirTemp(".", ".image-secret-hardlink-")
		require.NoError(t, err)
		require.NoError(t, os.Chmod(hardLinkDirectory, 0o700))
		t.Cleanup(func() { _ = os.RemoveAll(hardLinkDirectory) })
		workerPath, err := filepath.Abs(filepath.Join(hardLinkDirectory, "worker-secret"))
		require.NoError(t, err)
		require.NoError(t, os.Link(webPath, workerPath))
		t.Setenv("IMAGE_SSO_HMAC_FILE", webPath)
		t.Setenv("IMAGE_WORKER_HMAC_FILE", workerPath)
		_, err = readImageServiceSecret("web")
		require.Error(t, err)
	})

	t.Run("rejects symlink", func(t *testing.T) {
		webPath := imageSecretFixture(t, "web-secret", webValue)
		workerPath := imageSecretFixture(t, "worker-secret", workerValue)
		linkDirectory, err := os.MkdirTemp(".", ".image-secret-link-")
		require.NoError(t, err)
		require.NoError(t, os.Chmod(linkDirectory, 0o700))
		t.Cleanup(func() { _ = os.RemoveAll(linkDirectory) })
		linkPath, err := filepath.Abs(filepath.Join(linkDirectory, "web-secret-link"))
		require.NoError(t, err)
		require.NoError(t, os.Symlink(webPath, linkPath))
		t.Setenv("IMAGE_SSO_HMAC_FILE", linkPath)
		t.Setenv("IMAGE_WORKER_HMAC_FILE", workerPath)
		_, err = readImageServiceSecret("web")
		require.Error(t, err)
	})

	t.Run("rejects writable file mode", func(t *testing.T) {
		webPath := imageSecretFixture(t, "web-secret", webValue)
		workerPath := imageSecretFixture(t, "worker-secret", workerValue)
		require.NoError(t, os.Chmod(webPath, 0o622))
		t.Setenv("IMAGE_SSO_HMAC_FILE", webPath)
		t.Setenv("IMAGE_WORKER_HMAC_FILE", workerPath)
		_, err := readImageServiceSecret("web")
		require.Error(t, err)
	})

	t.Run("rejects writable parent directory", func(t *testing.T) {
		webDirectory, err := os.MkdirTemp(".", ".image-secret-parent-")
		require.NoError(t, err)
		t.Cleanup(func() { _ = os.RemoveAll(webDirectory) })
		require.NoError(t, os.Chmod(webDirectory, 0o777))
		webPath, err := filepath.Abs(filepath.Join(webDirectory, "web-secret"))
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(webPath, webValue, 0o600))
		workerPath := imageSecretFixture(t, "worker-secret", workerValue)
		t.Setenv("IMAGE_SSO_HMAC_FILE", webPath)
		t.Setenv("IMAGE_WORKER_HMAC_FILE", workerPath)
		_, err = readImageServiceSecret("web")
		require.Error(t, err)
	})

	t.Run("rejects short secret", func(t *testing.T) {
		webPath := imageSecretFixture(t, "short-secret", []byte("too-short"))
		workerPath := imageSecretFixture(t, "worker-secret", workerValue)
		t.Setenv("IMAGE_SSO_HMAC_FILE", webPath)
		t.Setenv("IMAGE_WORKER_HMAC_FILE", workerPath)
		_, err := readImageServiceSecret("web")
		require.Error(t, err)
	})
}

func TestImageHMACRejectsReplayAndWrongService(t *testing.T) {
	_, webSecret, workerSecret := setupImageHMACTest(t)
	router := imageHMACTestRouter("web")
	body := []byte(`{"user_id":7}`)
	now := time.Now().Unix()
	nonce := strings.Repeat("a", 43)

	validRecorder := httptest.NewRecorder()
	router.ServeHTTP(validRecorder, signedImageRequest(http.MethodPost, "/api/image-internal/v1/users/verify", "web", nonce, now, body, webSecret))
	require.Equal(t, http.StatusNoContent, validRecorder.Code)

	replayRecorder := httptest.NewRecorder()
	router.ServeHTTP(replayRecorder, signedImageRequest(http.MethodPost, "/api/image-internal/v1/users/verify", "web", nonce, now, body, webSecret))
	require.Equal(t, http.StatusUnauthorized, replayRecorder.Code)

	wrongServiceRecorder := httptest.NewRecorder()
	router.ServeHTTP(wrongServiceRecorder, signedImageRequest(http.MethodPost, "/api/image-internal/v1/users/verify", "worker", strings.Repeat("b", 43), now, body, workerSecret))
	require.Equal(t, http.StatusUnauthorized, wrongServiceRecorder.Code)
}

func TestImageHMACFailureDoesNotConsumeNonce(t *testing.T) {
	_, webSecret, _ := setupImageHMACTest(t)
	router := imageHMACTestRouter("web")
	body := []byte(`{"user_id":7}`)
	now := time.Now().Unix()
	nonce := strings.Repeat("c", 43)

	badRequest := signedImageRequest(http.MethodPost, "/api/image-internal/v1/users/verify", "web", nonce, now, body, webSecret)
	badRequest.Header.Set("X-Image-Signature", strings.Repeat("0", 64))
	badRecorder := httptest.NewRecorder()
	router.ServeHTTP(badRecorder, badRequest)
	require.Equal(t, http.StatusUnauthorized, badRecorder.Code)

	validRecorder := httptest.NewRecorder()
	router.ServeHTTP(validRecorder, signedImageRequest(http.MethodPost, "/api/image-internal/v1/users/verify", "web", nonce, now, body, webSecret))
	require.Equal(t, http.StatusNoContent, validRecorder.Code)
}

func TestImageHMACRejectsStaleAndOversizedRequests(t *testing.T) {
	_, webSecret, _ := setupImageHMACTest(t)
	router := imageHMACTestRouter("web")
	path := "/api/image-internal/v1/users/verify"

	staleRecorder := httptest.NewRecorder()
	router.ServeHTTP(staleRecorder, signedImageRequest(
		http.MethodPost,
		path,
		"web",
		strings.Repeat("f", 43),
		time.Now().Add(-31*time.Second).Unix(),
		[]byte(`{"user_id":7}`),
		webSecret,
	))
	require.Equal(t, http.StatusUnauthorized, staleRecorder.Code)

	oversizedRecorder := httptest.NewRecorder()
	oversizedBody := bytes.Repeat([]byte("x"), imageInternalBodyLimit+1)
	router.ServeHTTP(oversizedRecorder, signedImageRequest(
		http.MethodPost,
		path,
		"web",
		strings.Repeat("g", 43),
		time.Now().Unix(),
		oversizedBody,
		webSecret,
	))
	require.Equal(t, http.StatusRequestEntityTooLarge, oversizedRecorder.Code)
}

func TestImageHMACFailsClosedWithoutRedis(t *testing.T) {
	previousRDB := common.RDB
	previousEnabled := common.RedisEnabled
	common.RDB = nil
	common.RedisEnabled = false
	t.Cleanup(func() {
		common.RDB = previousRDB
		common.RedisEnabled = previousEnabled
	})
	router := imageHMACTestRouter("web")
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/api/image-internal/v1/users/verify", strings.NewReader(`{}`)))
	require.Equal(t, http.StatusServiceUnavailable, recorder.Code)
}

func TestImageInternalRateLimitIsIndependentAndRedisBacked(t *testing.T) {
	_, webSecret, _ := setupImageHMACTest(t)
	require.NoError(t, os.Setenv("IMAGE_INTERNAL_RATE_LIMIT", "1"))
	router := imageHMACTestRouter("web")
	body := []byte(`{"user_id":7}`)
	now := time.Now().Unix()

	firstRecorder := httptest.NewRecorder()
	router.ServeHTTP(firstRecorder, signedImageRequest(http.MethodPost, "/api/image-internal/v1/users/verify", "web", strings.Repeat("d", 43), now, body, webSecret))
	require.Equal(t, http.StatusNoContent, firstRecorder.Code)

	secondRecorder := httptest.NewRecorder()
	router.ServeHTTP(secondRecorder, signedImageRequest(http.MethodPost, "/api/image-internal/v1/users/verify", "web", strings.Repeat("e", 43), now, body, webSecret))
	require.Equal(t, http.StatusTooManyRequests, secondRecorder.Code)
}

func TestImageSessionAuthUsesLiveDatabaseWithoutUserHeader(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dsn := fmt.Sprintf("file:%s?mode=memory&cache=shared", strings.ReplaceAll(t.Name(), "/", "_"))
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{})
	require.NoError(t, err)
	previousDB := model.DB
	model.DB = db
	t.Cleanup(func() {
		model.DB = previousDB
		sqlDB, sqlErr := db.DB()
		if sqlErr == nil {
			_ = sqlDB.Close()
		}
	})
	require.NoError(t, db.AutoMigrate(&model.User{}))
	user := &model.User{
		Id: 701, Username: "live-session-user", Password: "unused", AffCode: "aff-live-session",
		Role: common.RoleCommonUser, Status: common.UserStatusEnabled, Group: "default",
	}
	require.NoError(t, db.Create(user).Error)

	router := gin.New()
	router.Use(sessions.Sessions("session", cookie.NewStore([]byte("image-session-auth-test"))))
	router.GET("/login", func(c *gin.Context) {
		session := sessions.Default(c)
		session.Set("id", user.Id)
		session.Set("role", common.RoleRootUser)
		session.Set("status", common.UserStatusEnabled)
		require.NoError(t, session.Save())
		c.Status(http.StatusNoContent)
	})
	router.GET("/protected", ImageSessionAuth(), func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"role": c.GetInt("role")})
	})

	loginRecorder := httptest.NewRecorder()
	router.ServeHTTP(loginRecorder, httptest.NewRequest(http.MethodGet, "/login", nil))
	require.Equal(t, http.StatusNoContent, loginRecorder.Code)
	cookies := loginRecorder.Result().Cookies()

	protectedRequest := httptest.NewRequest(http.MethodGet, "/protected", nil)
	for _, sessionCookie := range cookies {
		protectedRequest.AddCookie(sessionCookie)
	}
	protectedRecorder := httptest.NewRecorder()
	router.ServeHTTP(protectedRecorder, protectedRequest)
	require.Equal(t, http.StatusOK, protectedRecorder.Code)
	assert.JSONEq(t, `{"role":1}`, protectedRecorder.Body.String())

	require.NoError(t, db.Model(&model.User{}).Where("id = ?", user.Id).Update("status", common.UserStatusDisabled).Error)
	disabledRequest := httptest.NewRequest(http.MethodGet, "/protected", nil)
	for _, sessionCookie := range cookies {
		disabledRequest.AddCookie(sessionCookie)
	}
	disabledRecorder := httptest.NewRecorder()
	router.ServeHTTP(disabledRecorder, disabledRequest)
	require.Equal(t, http.StatusForbidden, disabledRecorder.Code)
}

func TestImageSessionAuthRedirectsAnonymousBrowserToThemeLoginWithFixedReturn(t *testing.T) {
	gin.SetMode(gin.TestMode)
	previousTheme := common.GetTheme()
	t.Cleanup(func() { common.SetTheme(previousTheme) })

	tests := []struct {
		name     string
		theme    string
		wantPath string
	}{
		{name: "classic", theme: "classic", wantPath: "/login"},
		{name: "default", theme: "default", wantPath: "/sign-in"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			common.SetTheme(test.theme)
			router := gin.New()
			router.Use(sessions.Sessions("session", cookie.NewStore([]byte("image-session-auth-test"))))
			router.GET(imageSSOAuthorizePath, ImageSessionAuth(), func(c *gin.Context) {
				c.Status(http.StatusNoContent)
			})

			recorder := httptest.NewRecorder()
			request := httptest.NewRequest(
				http.MethodGet,
				imageSSOAuthorizePath+"?redirect=https%3A%2F%2Fattacker.example&request=secret",
				nil,
			)
			router.ServeHTTP(recorder, request)

			require.Equal(t, http.StatusFound, recorder.Code)
			target, err := url.Parse(recorder.Header().Get("Location"))
			require.NoError(t, err)
			assert.Equal(t, test.wantPath, target.Path)
			assert.Equal(t, imageSSOAuthorizePath, target.Query().Get("redirect"))
			assert.Len(t, target.Query(), 1)
			assert.Contains(t, recorder.Header().Get("Cache-Control"), "no-store")
			assert.Equal(t, "no-referrer", recorder.Header().Get("Referrer-Policy"))
		})
	}
}

func testImageWorkerRelayBinding() ImageWorkerRelayBinding {
	return ImageWorkerRelayBinding{
		UserID:    7,
		TokenID:   42,
		JobID:     "0198b4cc-f390-7e10-8d4f-04ecf16f3d17",
		AttemptID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d18",
		RequestID: "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d19",
	}
}

func imageWorkerRelayRequest(path string, binding ImageWorkerRelayBinding) *http.Request {
	request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"model":"gpt-image-1"}`))
	request.Header.Set(common.ImageWorkerJobIdHeader, binding.JobID)
	request.Header.Set(common.ImageWorkerAttemptIdHeader, binding.AttemptID)
	request.Header.Set(common.ImageWorkerRequestIdHeader, binding.RequestID)
	return request
}

func imageWorkerRelayRouter(t *testing.T, handler gin.HandlerFunc) *gin.Engine {
	t.Helper()
	router := gin.New()
	router.Use(RequestId())
	router.Use(func(c *gin.Context) {
		c.Set("id", 7)
		c.Set("token_id", 42)
		c.Next()
	})
	router.Use(ImageWorkerRelayBindingAuth())
	router.POST("/v1/images/generations", handler)
	router.POST("/v1/images/edits", handler)
	router.POST("/v1/chat/completions", handler)
	return router
}

func TestImageWorkerRelayBindingIsIdempotentBeforeUseAndConsumedOnce(t *testing.T) {
	client, _, _ := setupImageHMACTest(t)
	binding := testImageWorkerRelayBinding()

	registered, err := RegisterImageWorkerRelayBinding(context.Background(), binding)
	require.NoError(t, err)
	require.True(t, registered)
	registered, err = RegisterImageWorkerRelayBinding(context.Background(), binding)
	require.NoError(t, err)
	require.True(t, registered)

	mismatched := binding
	mismatched.AttemptID = "0198b4cc-f390-7e10-8d4f-04ecf16f3d20"
	registered, err = RegisterImageWorkerRelayBinding(context.Background(), mismatched)
	require.NoError(t, err)
	assert.False(t, registered)

	called := 0
	router := imageWorkerRelayRouter(t, func(c *gin.Context) {
		called++
		assert.True(t, c.GetBool(common.ImageWorkerRelayContextKey))
		assert.Equal(t, binding.RequestID, c.GetString(common.RequestIdKey))
		assert.Equal(t, binding.RequestID, c.Request.Context().Value(common.RequestIdKey))
		assert.Empty(t, c.GetHeader(common.ImageWorkerJobIdHeader))
		assert.Empty(t, c.GetHeader(common.ImageWorkerAttemptIdHeader))
		assert.Empty(t, c.GetHeader(common.ImageWorkerRequestIdHeader))
		assert.Equal(t, common.ImageRelayStateNotForwarded, c.Writer.Header().Get(common.ImageRelayStateHeader))
		c.Status(http.StatusNoContent)
	})

	first := httptest.NewRecorder()
	router.ServeHTTP(first, imageWorkerRelayRequest("/v1/images/generations", binding))
	require.Equal(t, http.StatusNoContent, first.Code)
	assert.Equal(t, binding.RequestID, first.Header().Get(common.RequestIdKey))
	assert.Equal(t, common.ImageRelayStateNotForwarded, first.Header().Get(common.ImageRelayStateHeader))
	assert.Equal(t, 1, called)

	second := httptest.NewRecorder()
	router.ServeHTTP(second, imageWorkerRelayRequest("/v1/images/generations", binding))
	require.Equal(t, http.StatusUnauthorized, second.Code)
	assert.NotEqual(t, binding.RequestID, second.Header().Get(common.RequestIdKey))
	assert.Empty(t, second.Header().Get(common.ImageRelayStateHeader))
	assert.Equal(t, 1, called)

	keys, err := client.Keys(context.Background(), "image-worker:relay:*").Result()
	require.NoError(t, err)
	require.Len(t, keys, 1)
	assert.Equal(t, "consumed", client.HGet(context.Background(), keys[0], "state").Val())
}

func TestImageWorkerBillingOutboxIsRecoverableAndImmutable(t *testing.T) {
	client, _, _ := setupImageHMACTest(t)
	binding := testImageWorkerRelayBinding()
	registered, err := RegisterImageWorkerRelayBinding(context.Background(), binding)
	require.NoError(t, err)
	require.True(t, registered)
	consumed, err := consumeImageWorkerRelayBinding(context.Background(), binding)
	require.NoError(t, err)
	require.True(t, consumed)

	summary := common.ImageWorkerBillingSummary{
		CompletedAt: 1_700_000_000,
		ModelName:   "gpt-image-1",
		NetQuota:    123,
	}
	completed, err := CompleteImageWorkerBilling(
		context.Background(),
		binding.RequestID,
		binding.UserID,
		binding.TokenID,
		summary,
	)
	require.NoError(t, err)
	require.True(t, completed)

	loaded, found, err := LoadImageWorkerBilling(
		context.Background(),
		binding.RequestID,
		binding.UserID,
		binding.TokenID,
	)
	require.NoError(t, err)
	require.True(t, found)
	assert.Equal(t, summary, loaded)
	key := imageWorkerRelayRedisKey(binding.RequestID)
	assert.Greater(t, client.TTL(context.Background(), key).Val(), 6*24*time.Hour)

	completed, err = CompleteImageWorkerBilling(
		context.Background(),
		binding.RequestID,
		binding.UserID,
		binding.TokenID,
		summary,
	)
	require.NoError(t, err)
	assert.True(t, completed)
	changed := summary
	changed.NetQuota++
	completed, err = CompleteImageWorkerBilling(
		context.Background(),
		binding.RequestID,
		binding.UserID,
		binding.TokenID,
		changed,
	)
	require.NoError(t, err)
	assert.False(t, completed)

	_, _, err = LoadImageWorkerBilling(
		context.Background(),
		binding.RequestID,
		binding.UserID+1,
		binding.TokenID,
	)
	require.Error(t, err)
}

func TestImageWorkerRelayBindingRejectsPartialAndWrongPathWithoutConsuming(t *testing.T) {
	setupImageHMACTest(t)
	binding := testImageWorkerRelayBinding()
	registered, err := RegisterImageWorkerRelayBinding(context.Background(), binding)
	require.NoError(t, err)
	require.True(t, registered)

	router := imageWorkerRelayRouter(t, func(c *gin.Context) { c.Status(http.StatusNoContent) })
	wrongPath := httptest.NewRecorder()
	router.ServeHTTP(wrongPath, imageWorkerRelayRequest("/v1/chat/completions", binding))
	require.Equal(t, http.StatusUnauthorized, wrongPath.Code)

	partialRequest := httptest.NewRequest(http.MethodPost, "/v1/images/generations", nil)
	partialRequest.Header.Set(common.ImageWorkerRequestIdHeader, binding.RequestID)
	partial := httptest.NewRecorder()
	router.ServeHTTP(partial, partialRequest)
	require.Equal(t, http.StatusUnauthorized, partial.Code)

	valid := httptest.NewRecorder()
	router.ServeHTTP(valid, imageWorkerRelayRequest("/v1/images/edits", binding))
	require.Equal(t, http.StatusNoContent, valid.Code)
}

func TestOrdinaryImageRelayDoesNotRequireWorkerBinding(t *testing.T) {
	setupImageHMACTest(t)
	router := imageWorkerRelayRouter(t, func(c *gin.Context) {
		assert.False(t, c.GetBool(common.ImageWorkerRelayContextKey))
		assert.Empty(t, c.Writer.Header().Get(common.ImageRelayStateHeader))
		c.Status(http.StatusNoContent)
	})
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/v1/images/generations", nil))
	require.Equal(t, http.StatusNoContent, recorder.Code)
	assert.NotEmpty(t, recorder.Header().Get(common.RequestIdKey))
	assert.Empty(t, recorder.Header().Get(common.ImageRelayStateHeader))
}

func TestImageWorkerPreDispatchMarkerIsIndependentOfErrorStatus(t *testing.T) {
	statuses := []int{
		http.StatusRequestTimeout,
		http.StatusTooManyRequests,
		http.StatusBadGateway,
		http.StatusServiceUnavailable,
	}
	for index, status := range statuses {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			setupImageHMACTest(t)
			binding := testImageWorkerRelayBinding()
			binding.AttemptID = fmt.Sprintf("0198b4cc-f390-7e10-8d4f-04ecf16f3d%02x", 32+index)
			binding.RequestID = "img_" + binding.AttemptID
			registered, err := RegisterImageWorkerRelayBinding(context.Background(), binding)
			require.NoError(t, err)
			require.True(t, registered)

			router := imageWorkerRelayRouter(t, func(c *gin.Context) {
				c.JSON(status, gin.H{"error": "controlled pre-dispatch failure"})
			})
			recorder := httptest.NewRecorder()
			router.ServeHTTP(recorder, imageWorkerRelayRequest("/v1/images/generations", binding))
			require.Equal(t, status, recorder.Code)
			assert.Equal(t, common.ImageRelayStateNotForwarded, recorder.Header().Get(common.ImageRelayStateHeader))
			assert.Equal(t, binding.RequestID, recorder.Header().Get(common.RequestIdKey))
		})
	}
}
