package router

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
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

func setupImageRouteHMACTest(t *testing.T) (*redis.Client, []byte, []byte, string) {
	t.Helper()
	redisAddress := os.Getenv("IMAGE_TEST_REDIS_ADDR")
	if redisAddress == "" {
		t.Skip("IMAGE_TEST_REDIS_ADDR is required for the Redis route contract test")
	}
	client := redis.NewClient(&redis.Options{Addr: redisAddress, DB: 13})
	require.NoError(t, client.FlushDB(context.Background()).Err())

	secretDirectory := t.TempDir()
	require.NoError(t, os.Chmod(secretDirectory, 0o700))
	versionDirectory := filepath.Join(secretDirectory, "candidates", "v00000000000000000001")
	require.NoError(t, os.MkdirAll(versionDirectory, 0o700))
	webPath, err := filepath.Abs(filepath.Join(versionDirectory, "web.key"))
	require.NoError(t, err)
	workerPath, err := filepath.Abs(filepath.Join(versionDirectory, "worker.key"))
	require.NoError(t, err)
	webSecret := []byte(strings.Repeat("w", 32))
	workerSecret := []byte(strings.Repeat("k", 32))
	require.NoError(t, os.WriteFile(webPath, webSecret, 0o600))
	require.NoError(t, os.WriteFile(workerPath, workerSecret, 0o600))

	previousRDB := common.RDB
	previousRedisEnabled := common.RedisEnabled
	previousDB := model.DB
	db, err := gorm.Open(sqlite.Open(fmt.Sprintf("file:%s_hmac?mode=memory&cache=shared", strings.ReplaceAll(t.Name(), "/", "_"))), &gorm.Config{})
	require.NoError(t, err)
	model.DB = db
	require.NoError(t, db.AutoMigrate(&model.ImageIntegrationState{}))
	require.NoError(t, db.Create(&model.ImageIntegrationState{
		ID: 1, InstallationID: "398cddc6-f12d-4134-84ef-468a26598483",
		CurrentRevision: 1, CurrentCandidateVersion: 1, RevisionHighWater: 1, CurrentKeyVersion: 1,
		CurrentSvelteURL:         "https://images.example.test",
		CurrentWebFingerprint:    "sha256:" + strings.Repeat("a", 64),
		CurrentWorkerFingerprint: "sha256:" + strings.Repeat("b", 64),
		CandidatePhase:           model.ImageIntegrationCandidateNone,
	}).Error)
	common.RDB = client
	common.RedisEnabled = true
	t.Setenv("IMAGE_SSO_HMAC_FILE", webPath)
	t.Setenv("IMAGE_WORKER_HMAC_FILE", workerPath)
	t.Setenv("IMAGE_INTERNAL_RATE_LIMIT", "600")
	t.Setenv("IMAGE_INTERNAL_RATE_LIMIT_DURATION", "60")
	t.Setenv("IMAGE_INTEGRATION_SECRET_DIR", secretDirectory)
	t.Cleanup(func() {
		common.RDB = previousRDB
		common.RedisEnabled = previousRedisEnabled
		model.DB = previousDB
		_ = client.FlushDB(context.Background()).Err()
		_ = client.Close()
		clear(webSecret)
		clear(workerSecret)
	})
	return client, webSecret, workerSecret, workerPath
}

func TestImageIntegrationPromotionRouteMethodsMatchPlatformContract(t *testing.T) {
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	SetApiRouter(engine)
	routes := map[string]string{}
	for _, route := range engine.Routes() {
		routes[route.Path] = route.Method
	}
	assert.Equal(t, http.MethodPost, routes["/api/image-internal/v1/integration/probe/web"])
	assert.Equal(t, http.MethodPost, routes["/api/image-internal/v1/integration/probe/worker"])
	assert.Equal(t, http.MethodGet, routes["/api/image-internal/v1/integration/current-manifest"])
	assert.NotContains(t, routes, "/api/image-internal/v1/integration/probes/web")
	assert.NotContains(t, routes, "/api/image-internal/v1/integration/probes/worker")
}

func TestImageIntegrationCurrentManifestUsesSignedGetContract(t *testing.T) {
	_, webSecret, _, _ := setupImageRouteHMACTest(t)
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	SetApiRouter(engine)
	recorder := httptest.NewRecorder()
	engine.ServeHTTP(recorder, signedImageRouteRequest(
		http.MethodGet,
		"/api/image-internal/v1/integration/current-manifest",
		"web",
		strings.Repeat("7", 43),
		nil,
		webSecret,
	))
	require.Equal(t, http.StatusOK, recorder.Code)
	assert.JSONEq(t, `{
		"current_revision":1,
		"new_api_candidate_version":1,
		"new_api_installation_id":"398cddc6-f12d-4134-84ef-468a26598483",
		"protocol_version":1,
		"svelte_public_url":"https://images.example.test",
		"unresolved_candidate":false,
		"web_key_fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		"worker_key_fingerprint":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	}`, recorder.Body.String())
}

func signedImageRouteRequest(method string, path string, serviceName string, nonce string, body []byte, secret []byte) *http.Request {
	timestamp := strconv.FormatInt(time.Now().Unix(), 10)
	revision := "1"
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write([]byte(middleware.CanonicalImageRequestWithRevision(method, path, timestamp, nonce, revision, body)))
	request := httptest.NewRequest(method, path, bytes.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Image-Service", serviceName)
	request.Header.Set("X-Image-Timestamp", timestamp)
	request.Header.Set("X-Image-Nonce", nonce)
	request.Header.Set("X-Image-Integration-Revision", revision)
	request.Header.Set("X-Image-Signature", hex.EncodeToString(mac.Sum(nil)))
	return request
}

func requireRejectedImageRoute(t *testing.T, recorder *httptest.ResponseRecorder, status int) {
	t.Helper()
	require.Equal(t, status, recorder.Code)
	assert.Equal(t, "no-store", recorder.Header().Get("Cache-Control"))
	assert.JSONEq(t, `{"error":"image integration request rejected"}`, recorder.Body.String())
}

func TestImageInternalRoutesRejectWrongServiceBeforeController(t *testing.T) {
	client, webSecret, workerSecret, _ := setupImageRouteHMACTest(t)
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	SetApiRouter(engine)

	tests := []struct {
		name        string
		path        string
		serviceName string
		secret      []byte
	}{
		{name: "worker cannot prepare SSO", path: "/api/image-internal/v1/sso/prepare", serviceName: "worker", secret: workerSecret},
		{name: "worker cannot exchange SSO", path: "/api/image-internal/v1/sso/exchange", serviceName: "worker", secret: workerSecret},
		{name: "worker cannot verify users", path: "/api/image-internal/v1/users/verify", serviceName: "worker", secret: workerSecret},
		{name: "worker cannot list tokens", path: "/api/image-internal/v1/tokens/list", serviceName: "worker", secret: workerSecret},
		{name: "worker cannot list models", path: "/api/image-internal/v1/tokens/models", serviceName: "worker", secret: workerSecret},
		{name: "web cannot obtain keys", path: "/api/image-internal/v1/tokens/key", serviceName: "web", secret: webSecret},
		{name: "web cannot look up logs", path: "/api/image-internal/v1/logs/lookup", serviceName: "web", secret: webSecret},
	}

	for index, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			nonce := fmt.Sprintf("%043d", index+1)
			recorder := httptest.NewRecorder()
			engine.ServeHTTP(recorder, signedImageRouteRequest(
				http.MethodPost,
				test.path,
				test.serviceName,
				nonce,
				[]byte(`{}`),
				test.secret,
			))
			requireRejectedImageRoute(t, recorder, http.StatusUnauthorized)
			assert.Equal(t, int64(0), client.DBSize(context.Background()).Val(), "authorization must reject before nonce, rate-limit, or controller state")
		})
	}
}

func TestImageInternalRoutesFailClosedWhenServiceSecretsMatch(t *testing.T) {
	client, webSecret, _, workerPath := setupImageRouteHMACTest(t)
	require.NoError(t, os.WriteFile(workerPath, webSecret, 0o600))
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	SetApiRouter(engine)

	tests := []struct {
		name        string
		path        string
		serviceName string
	}{
		{name: "prepare SSO", path: "/api/image-internal/v1/sso/prepare", serviceName: "web"},
		{name: "exchange SSO", path: "/api/image-internal/v1/sso/exchange", serviceName: "web"},
		{name: "verify users", path: "/api/image-internal/v1/users/verify", serviceName: "web"},
		{name: "list tokens", path: "/api/image-internal/v1/tokens/list", serviceName: "web"},
		{name: "list models", path: "/api/image-internal/v1/tokens/models", serviceName: "web"},
		{name: "obtain keys", path: "/api/image-internal/v1/tokens/key", serviceName: "worker"},
		{name: "look up logs", path: "/api/image-internal/v1/logs/lookup", serviceName: "worker"},
	}

	for index, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			nonce := fmt.Sprintf("%043d", index+101)
			recorder := httptest.NewRecorder()
			engine.ServeHTTP(recorder, signedImageRouteRequest(
				http.MethodPost,
				test.path,
				test.serviceName,
				nonce,
				[]byte(`{}`),
				webSecret,
			))
			requireRejectedImageRoute(t, recorder, http.StatusServiceUnavailable)
			assert.Equal(t, int64(0), client.DBSize(context.Background()).Val(), "secret validation must fail before nonce, rate-limit, or controller state")
		})
	}
}

func imageSettingsRequest(t *testing.T, engine *gin.Engine, role int) *httptest.ResponseRecorder {
	t.Helper()
	loginRecorder := httptest.NewRecorder()
	engine.ServeHTTP(loginRecorder, httptest.NewRequest(http.MethodGet, fmt.Sprintf("/image-test-login/%d", role), nil))
	require.Equal(t, http.StatusNoContent, loginRecorder.Code)

	request := httptest.NewRequest(http.MethodGet, "/api/image-integration/settings", nil)
	request.Header.Set("New-Api-User", "77")
	for _, sessionCookie := range loginRecorder.Result().Cookies() {
		request.AddCookie(sessionCookie)
	}
	recorder := httptest.NewRecorder()
	engine.ServeHTTP(recorder, request)
	return recorder
}

func TestImageIntegrationSettingsRequireExactRootRole(t *testing.T) {
	gin.SetMode(gin.TestMode)
	previousGlobalLimit := common.GlobalApiRateLimitEnable
	common.GlobalApiRateLimitEnable = false
	common.OptionMapRWMutex.Lock()
	previousOptions := common.OptionMap
	common.OptionMap = map[string]string{
		"ImageGenerationPublicUrl": "https://images.example.test",
		"SidebarModulesAdmin":      `{"chat":{"image_generation":true}}`,
	}
	common.OptionMapRWMutex.Unlock()
	db, err := gorm.Open(sqlite.Open("file:image_router_role_test?mode=memory&cache=shared"), &gorm.Config{})
	require.NoError(t, err)
	previousDB := model.DB
	model.DB = db
	require.NoError(t, db.AutoMigrate(
		&model.User{},
		&model.ImageIntegrationState{},
		&model.ImageIntegrationCandidate{},
		&model.ImageIntegrationOfferOutbox{},
		&model.ImageIntegrationPromotion{},
		&model.ImageModelReadinessEvent{},
	))
	require.NoError(t, db.Create(&model.ImageIntegrationState{
		ID: 1, CurrentRevision: 1, RevisionHighWater: 1, CurrentKeyVersion: 1,
		CurrentSvelteURL:         "https://images.example.test",
		CurrentWebFingerprint:    "sha256:" + strings.Repeat("a", 64),
		CurrentWorkerFingerprint: "sha256:" + strings.Repeat("b", 64),
		CandidatePhase:           model.ImageIntegrationCandidateNone,
	}).Error)
	require.NoError(t, db.Create(&model.User{
		Id: 77, Username: "settings-user", Password: "unused", AffCode: "aff-settings-user",
		Role: common.RoleRootUser, Status: common.UserStatusEnabled, Group: "default",
	}).Error)
	t.Cleanup(func() {
		common.GlobalApiRateLimitEnable = previousGlobalLimit
		common.OptionMapRWMutex.Lock()
		common.OptionMap = previousOptions
		common.OptionMapRWMutex.Unlock()
		model.DB = previousDB
		sqlDB, sqlErr := db.DB()
		if sqlErr == nil {
			_ = sqlDB.Close()
		}
	})

	engine := gin.New()
	engine.Use(sessions.Sessions("session", cookie.NewStore([]byte("image-router-role-test"))))
	engine.GET("/image-test-login/:role", func(c *gin.Context) {
		role := common.RoleCommonUser
		if c.Param("role") == "10" {
			role = common.RoleAdminUser
		} else if c.Param("role") == "100" {
			role = common.RoleRootUser
		}
		session := sessions.Default(c)
		session.Set("id", 77)
		session.Set("username", "settings-user")
		session.Set("role", role)
		session.Set("status", common.UserStatusEnabled)
		session.Set("group", "default")
		require.NoError(t, session.Save())
		c.Status(http.StatusNoContent)
	})
	SetApiRouter(engine)

	adminRecorder := imageSettingsRequest(t, engine, common.RoleAdminUser)
	require.Equal(t, http.StatusOK, adminRecorder.Code)
	assert.Contains(t, adminRecorder.Body.String(), `"success":false`)
	assert.NotContains(t, adminRecorder.Body.String(), "images.example.test")
	assert.Equal(t, "no-store, no-cache, must-revalidate, private, max-age=0", adminRecorder.Header().Get("Cache-Control"))

	rootRecorder := imageSettingsRequest(t, engine, common.RoleRootUser)
	require.Equal(t, http.StatusOK, rootRecorder.Code)
	assert.Contains(t, rootRecorder.Body.String(), "images.example.test")

	require.NoError(t, db.Model(&model.User{}).Where("id = ?", 77).Update("role", common.RoleCommonUser).Error)
	staleRootRecorder := imageSettingsRequest(t, engine, common.RoleRootUser)
	require.Equal(t, http.StatusForbidden, staleRootRecorder.Code)
	assert.NotContains(t, staleRootRecorder.Body.String(), "images.example.test")
}

func TestImageLogoutRoutesBypassOnlyUnavailableRedisGlobalLimiter(t *testing.T) {
	gin.SetMode(gin.TestMode)
	closedClient := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1"})
	require.NoError(t, closedClient.Close())
	previousRDB := common.RDB
	previousRedisEnabled := common.RedisEnabled
	previousGlobalLimit := common.GlobalApiRateLimitEnable
	common.RDB = closedClient
	common.RedisEnabled = true
	common.GlobalApiRateLimitEnable = true
	common.OptionMapRWMutex.Lock()
	previousOptions := common.OptionMap
	common.OptionMap = map[string]string{"ImageGenerationPublicUrl": "https://images.example.test"}
	common.OptionMapRWMutex.Unlock()
	t.Cleanup(func() {
		common.RDB = previousRDB
		common.RedisEnabled = previousRedisEnabled
		common.GlobalApiRateLimitEnable = previousGlobalLimit
		common.OptionMapRWMutex.Lock()
		common.OptionMap = previousOptions
		common.OptionMapRWMutex.Unlock()
	})

	engine := gin.New()
	engine.Use(sessions.Sessions("session", cookie.NewStore([]byte("image-logout-route-test"))))
	engine.GET("/image-test-login", func(c *gin.Context) {
		session := sessions.Default(c)
		session.Set("id", 77)
		session.Set("image_session_binding_ref", strings.Repeat("a", 64))
		require.NoError(t, session.Save())
		c.Status(http.StatusNoContent)
	})
	engine.GET("/image-test-session", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"id": sessions.Default(c).Get("id")})
	})
	SetApiRouter(engine)

	for _, testCase := range []struct {
		name       string
		path       string
		wantStatus int
	}{
		{name: "New API logout", path: "/api/user/logout", wantStatus: http.StatusOK},
		{name: "image logout", path: "/api/image-sso/logout", wantStatus: http.StatusFound},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			loginRecorder := httptest.NewRecorder()
			engine.ServeHTTP(loginRecorder, httptest.NewRequest(http.MethodGet, "/image-test-login", nil))
			require.Equal(t, http.StatusNoContent, loginRecorder.Code)
			require.NotEmpty(t, loginRecorder.Result().Cookies())

			logoutRequest := httptest.NewRequest(http.MethodGet, testCase.path, nil)
			for _, sessionCookie := range loginRecorder.Result().Cookies() {
				logoutRequest.AddCookie(sessionCookie)
			}
			logoutRecorder := httptest.NewRecorder()
			engine.ServeHTTP(logoutRecorder, logoutRequest)
			require.Equal(t, testCase.wantStatus, logoutRecorder.Code)
			if testCase.path == "/api/user/logout" {
				assert.JSONEq(t, `{"message":"","success":true}`, logoutRecorder.Body.String())
			}

			sessionRequest := httptest.NewRequest(http.MethodGet, "/image-test-session", nil)
			for _, sessionCookie := range logoutRecorder.Result().Cookies() {
				sessionRequest.AddCookie(sessionCookie)
			}
			sessionRecorder := httptest.NewRecorder()
			engine.ServeHTTP(sessionRecorder, sessionRequest)
			assert.JSONEq(t, `{"id":null}`, sessionRecorder.Body.String())
		})
	}

	controlRecorder := httptest.NewRecorder()
	engine.ServeHTTP(controlRecorder, httptest.NewRequest(http.MethodGet, "/api/status", nil))
	assert.Equal(t, http.StatusInternalServerError, controlRecorder.Code, "all non-exempt API routes must remain fail closed")
}
