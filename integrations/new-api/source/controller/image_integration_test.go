package controller

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/dto"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/model_setting"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/QuantumNous/new-api/types"

	"github.com/gin-contrib/sessions"
	"github.com/gin-contrib/sessions/cookie"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/go-redis/redis/v8"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupImageIntegrationTestDB(t *testing.T) (*gorm.DB, *gorm.DB) {
	t.Helper()
	initModelListColumnNames(t)
	gin.SetMode(gin.TestMode)
	common.SetDatabaseTypes(common.DatabaseTypeSQLite, common.DatabaseTypeSQLite)

	mainDSN := fmt.Sprintf("file:%s_main?mode=memory&cache=shared", strings.ReplaceAll(t.Name(), "/", "_"))
	logDSN := fmt.Sprintf("file:%s_log?mode=memory&cache=shared", strings.ReplaceAll(t.Name(), "/", "_"))
	mainDB, err := gorm.Open(sqlite.Open(mainDSN), &gorm.Config{})
	require.NoError(t, err)
	logDB, err := gorm.Open(sqlite.Open(logDSN), &gorm.Config{})
	require.NoError(t, err)
	model.DB = mainDB
	model.LOG_DB = logDB
	previousRegister := registerImageWorkerRelayBinding
	previousLoadBilling := loadImageWorkerBillingOutbox
	previousCompleteBilling := completeImageWorkerBillingOutbox
	registerImageWorkerRelayBinding = func(context.Context, middleware.ImageWorkerRelayBinding) (bool, error) {
		return true, nil
	}
	loadImageWorkerBillingOutbox = func(context.Context, string, int, int) (common.ImageWorkerBillingSummary, bool, error) {
		return common.ImageWorkerBillingSummary{}, false, nil
	}
	completeImageWorkerBillingOutbox = func(context.Context, string, int, int, common.ImageWorkerBillingSummary) (bool, error) {
		return true, nil
	}
	require.NoError(t, mainDB.AutoMigrate(
		&model.Channel{},
		&model.User{},
		&model.Token{},
		&model.Ability{},
		&model.Option{},
		&model.ImageBillingCompletion{},
		&model.ImageBillingOperation{},
		&model.SubscriptionPlan{},
		&model.UserSubscription{},
		&model.SubscriptionPreConsumeRecord{},
		&model.Option{},
		&model.ImageIntegrationState{},
		&model.ImageIntegrationCandidate{},
		&model.ImageIntegrationOfferOutbox{},
		&model.ImageIntegrationPromotion{},
		&model.ImageModelReadinessEvent{},
	))
	require.NoError(t, logDB.AutoMigrate(&model.Log{}))
	require.NoError(t, mainDB.Create(&model.User{
		Id: 1, Username: "image-root", Password: "unused", AffCode: "aff-image-root",
		Role: common.RoleRootUser, Status: common.UserStatusEnabled, Group: "default",
	}).Error)
	secretRoot := t.TempDir()
	require.NoError(t, os.Chmod(secretRoot, 0o700))
	previousSecretRoot, hadSecretRoot := os.LookupEnv("IMAGE_INTEGRATION_SECRET_DIR")
	require.NoError(t, os.Setenv("IMAGE_INTEGRATION_SECRET_DIR", secretRoot))
	now := common.GetTimestamp()
	require.NoError(t, mainDB.Create(&model.ImageIntegrationState{
		ID: 1, CurrentRevision: 1, RevisionHighWater: 1, CurrentKeyVersion: 1, KeyHighWater: 1,
		CurrentSvelteURL:         "https://images.example.test",
		CurrentWebFingerprint:    "sha256:" + strings.Repeat("a", 64),
		CurrentWorkerFingerprint: "sha256:" + strings.Repeat("b", 64),
		CandidatePhase:           model.ImageIntegrationCandidateNone,
		ModelIntegrationRevision: 1, ModelCatalogVersion: 1, ModelEnabledCount: 1,
		ModelReady: true, ModelGeneratedAt: now, ModelValidUntil: now + 600,
	}).Error)

	common.OptionMapRWMutex.Lock()
	previousOptions := common.OptionMap
	common.OptionMap = map[string]string{
		"ImageGenerationPublicUrl": "https://images.example.test",
		"ServerAddress":            "https://api.example.test",
		"SidebarModulesAdmin":      `{"chat":{"enabled":true,"image_generation":true},"console":{"enabled":true}}`,
	}
	common.OptionMapRWMutex.Unlock()
	t.Cleanup(func() {
		registerImageWorkerRelayBinding = previousRegister
		loadImageWorkerBillingOutbox = previousLoadBilling
		completeImageWorkerBillingOutbox = previousCompleteBilling
		common.OptionMapRWMutex.Lock()
		common.OptionMap = previousOptions
		common.OptionMapRWMutex.Unlock()
		restoreControllerImageEnv(t, "IMAGE_INTEGRATION_SECRET_DIR", previousSecretRoot, hadSecretRoot)
		for _, db := range []*gorm.DB{mainDB, logDB} {
			sqlDB, sqlErr := db.DB()
			if sqlErr == nil {
				_ = sqlDB.Close()
			}
		}
	})
	return mainDB, logDB
}

func restoreControllerImageEnv(t *testing.T, name string, value string, existed bool) {
	t.Helper()
	if existed {
		require.NoError(t, os.Setenv(name, value))
		return
	}
	require.NoError(t, os.Unsetenv(name))
}

func resetImageIntegrationForFirstPairing(t *testing.T) {
	t.Helper()
	require.NoError(t, model.DB.Where("1 = 1").Delete(&model.ImageIntegrationState{}).Error)
	require.NoError(t, model.DB.Create(&model.ImageIntegrationState{
		ID: 1, CandidatePhase: model.ImageIntegrationCandidateNone,
	}).Error)
}

func imageTestServiceKey(seed byte) string {
	return base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{seed}, 32))
}

func imageJSONRequest(t *testing.T, method string, path string, payload interface{}) (*gin.Context, *httptest.ResponseRecorder) {
	t.Helper()
	body, err := common.Marshal(payload)
	require.NoError(t, err)
	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)
	ctx.Request = httptest.NewRequest(method, path, bytes.NewReader(body))
	ctx.Request.Header.Set("Content-Type", "application/json")
	ctx.Set("id", 1)
	return ctx, recorder
}

func imageWorkerKeyRequest(t *testing.T, payload imageTokenKeyRequest) (*gin.Context, *httptest.ResponseRecorder) {
	t.Helper()
	if payload.AttemptID == "" {
		payload.AttemptID = "0198b4cc-f390-7e10-8d4f-04ecf16f3d18"
	}
	if payload.RequestID == "" {
		payload.RequestID = "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d19"
	}
	ctx, recorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/tokens/key", payload)
	ctx.Set(middleware.ImageServiceContextKey, "worker")
	return ctx, recorder
}

func observeImageTokenKeyReads(t *testing.T, db *gorm.DB) *atomic.Int64 {
	t.Helper()
	const callbackName = "image-test:observe-token-key-read"
	var reads atomic.Int64
	require.NoError(t, db.Callback().Query().Before("gorm:query").Register(callbackName, func(tx *gorm.DB) {
		for _, selection := range tx.Statement.Selects {
			if strings.Contains(selection, "image_token_key") {
				reads.Add(1)
				return
			}
		}
	}))
	t.Cleanup(func() {
		require.NoError(t, db.Callback().Query().Remove(callbackName))
	})
	return &reads
}

func createActiveImageUser(t *testing.T, db *gorm.DB, userID int) *model.User {
	t.Helper()
	user := &model.User{
		Id:       userID,
		Username: fmt.Sprintf("image-user-%d", userID),
		Password: "not-used-in-test",
		AffCode:  fmt.Sprintf("aff-%d", userID),
		Role:     common.RoleCommonUser,
		Status:   common.UserStatusEnabled,
		Group:    "default",
	}
	require.NoError(t, db.Create(user).Error)
	return user
}

func setupImageIntegrationRedis(t *testing.T) *redis.Client {
	t.Helper()
	redisAddress := os.Getenv("IMAGE_TEST_REDIS_ADDR")
	if redisAddress == "" {
		t.Skip("IMAGE_TEST_REDIS_ADDR is required for the Redis contract test")
	}
	client := redis.NewClient(&redis.Options{Addr: redisAddress, DB: 15})
	require.NoError(t, client.FlushDB(context.Background()).Err())
	previousRDB := common.RDB
	previousRedisEnabled := common.RedisEnabled
	common.RDB = client
	common.RedisEnabled = true
	t.Cleanup(func() {
		common.RDB = previousRDB
		common.RedisEnabled = previousRedisEnabled
		_ = client.Close()
	})
	return client
}

func imageIntegrationSessionCookie(t *testing.T, recorder *httptest.ResponseRecorder) *http.Cookie {
	t.Helper()
	for _, sessionCookie := range recorder.Result().Cookies() {
		if sessionCookie.Name == "session" {
			return sessionCookie
		}
	}
	t.Fatal("session cookie is missing")
	return nil
}

type imageIntegrationProtocolGolden struct {
	CandidateOffer struct {
		Secret     string                            `json:"secret"`
		Method     string                            `json:"method"`
		Path       string                            `json:"path"`
		Timestamp  string                            `json:"timestamp"`
		Nonce      string                            `json:"nonce"`
		Revision   string                            `json:"revision"`
		Manifest   model.ImageCandidateOfferManifest `json:"manifest"`
		Body       string                            `json:"body"`
		BodySHA256 string                            `json:"body_sha256"`
		Canonical  string                            `json:"canonical"`
		Signature  string                            `json:"signature"`
	} `json:"candidate_offer"`
	Promotion      imagePromotionRequest        `json:"promotion"`
	PrepareReceipt imagePromotionReceiptRequest `json:"prepare_receipt"`
}

func loadImageIntegrationProtocolGolden(t *testing.T) imageIntegrationProtocolGolden {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "image_integration_protocol_golden.json"))
	require.NoError(t, err)
	var fixture imageIntegrationProtocolGolden
	require.NoError(t, json.Unmarshal(data, &fixture))
	return fixture
}

func TestImagePromotionWireContractMatchesSvelte(t *testing.T) {
	fixture := loadImageIntegrationProtocolGolden(t)
	manifest, err := json.Marshal(fixture.CandidateOffer.Manifest)
	require.NoError(t, err)
	assert.Equal(t, fixture.CandidateOffer.Body, string(manifest))
	bodyDigest := sha256.Sum256(manifest)
	assert.Equal(t, fixture.CandidateOffer.BodySHA256, hex.EncodeToString(bodyDigest[:]))
	canonical := middleware.CanonicalImageRequestWithRevision(
		fixture.CandidateOffer.Method,
		fixture.CandidateOffer.Path,
		fixture.CandidateOffer.Timestamp,
		fixture.CandidateOffer.Nonce,
		fixture.CandidateOffer.Revision,
		manifest,
	)
	assert.Equal(t, fixture.CandidateOffer.Canonical, canonical)
	mac := hmac.New(sha256.New, []byte(fixture.CandidateOffer.Secret))
	_, _ = mac.Write([]byte(canonical))
	assert.Equal(t, fixture.CandidateOffer.Signature, hex.EncodeToString(mac.Sum(nil)))

	request := fixture.Promotion
	digest, err := imagePromotionCandidateDigest(request)
	require.NoError(t, err)
	assert.Equal(t, request.CandidateDigest, digest)
	request.ExpiresAt = time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339)
	request.CandidateDigest = ""
	digest, err = imagePromotionCandidateDigest(request)
	require.NoError(t, err)
	request.CandidateDigest = digest
	input, err := promotionInput(request)
	require.NoError(t, err)
	assert.Equal(t, int64(8), input.IntegrationRevision)
	assert.Equal(t, "sha256:"+digest, input.CandidateDigest)

	promotion := &model.ImageIntegrationPromotion{
		PromotionID: request.PromotionID, Revision: request.Revision,
		CandidateDigest: "sha256:" + digest,
		PrepareReceipt:  fixture.PrepareReceipt.ReceiptID,
	}
	receipt := imageProtocolReceipt(promotion, "prepared")
	assert.Equal(t, digest, receipt["candidate_digest"])
	assert.Equal(t, request.PromotionID, receipt["promotion_id"])
	assert.Equal(t, digest, receipt["candidate_digest"])
	protocolReceipt := fixture.PrepareReceipt
	protocolReceipt.CandidateDigest = digest
	protocolReceipt.ReceiptDigest = receipt["receipt_digest"].(string)
	assert.True(t, validImageProtocolReceipt(protocolReceipt, request, "prepared"))
}

func TestImageIntegrationSettingsPreserveUnknownModules(t *testing.T) {
	setupImageIntegrationTestDB(t)
	resetImageIntegrationForFirstPairing(t)
	ctx, recorder := imageJSONRequest(t, http.MethodPut, "/api/image-integration/settings", gin.H{
		"image_generation_enabled":    false,
		"image_generation_public_url": "https://images-new.example.test/",
		"expected_current_revision":   0,
		"expected_candidate_version":  0,
		"web_service_key":             imageTestServiceKey('w'),
		"worker_service_key":          imageTestServiceKey('k'),
	})

	UpdateImageIntegrationSettings(ctx)

	require.Equal(t, http.StatusAccepted, recorder.Code)
	common.OptionMapRWMutex.RLock()
	publicURL := common.OptionMap["ImageGenerationPublicUrl"]
	sidebarRaw := common.OptionMap["SidebarModulesAdmin"]
	common.OptionMapRWMutex.RUnlock()
	assert.Equal(t, "https://images.example.test", publicURL, "candidate must not replace the current option before ACK")
	var sidebar map[string]interface{}
	require.NoError(t, common.UnmarshalJsonStr(sidebarRaw, &sidebar))
	assert.Equal(t, true, sidebar["console"].(map[string]interface{})["enabled"])
	assert.Equal(t, false, sidebar["chat"].(map[string]interface{})["image_generation"])

	var stored []model.Option
	require.NoError(t, model.DB.Order("key").Find(&stored).Error)
	require.Len(t, stored, 1)
	var candidate model.ImageIntegrationCandidate
	require.NoError(t, model.DB.First(&candidate).Error)
	assert.Equal(t, "https://images-new.example.test", candidate.SveltePublicURL)
	assert.NotEmpty(t, candidate.WebFingerprint)
	assert.NotEmpty(t, candidate.WorkerFingerprint)
	assert.NotContains(t, recorder.Body.String(), imageTestServiceKey('w'))
}

func TestGenericSidebarUpdatePreservesDedicatedImageSwitch(t *testing.T) {
	setupImageIntegrationTestDB(t)
	require.NoError(t, model.UpdateSidebarModulesAdminPreservingImage(
		`{"chat":{"enabled":false,"image_generation":false},"console":{"enabled":false}}`,
	))

	common.OptionMapRWMutex.RLock()
	sidebarRaw := common.OptionMap["SidebarModulesAdmin"]
	common.OptionMapRWMutex.RUnlock()
	var sidebar map[string]interface{}
	require.NoError(t, common.UnmarshalJsonStr(sidebarRaw, &sidebar))
	assert.Equal(t, true, sidebar["chat"].(map[string]interface{})["image_generation"])
	assert.Equal(t, false, sidebar["chat"].(map[string]interface{})["enabled"])
	assert.Equal(t, false, sidebar["console"].(map[string]interface{})["enabled"])
}

func TestGenericOptionEndpointCannotWriteImagePublicURL(t *testing.T) {
	setupImageIntegrationTestDB(t)
	ctx, recorder := imageJSONRequest(t, http.MethodPut, "/api/option/", OptionUpdateRequest{
		Key:   "ImageGenerationPublicUrl",
		Value: "https://attacker.example",
	})

	UpdateOption(ctx)

	require.Equal(t, http.StatusOK, recorder.Code)
	assert.JSONEq(t, `{"success":false,"message":"文生图地址只允许通过专用设置接口修改"}`, recorder.Body.String())
	common.OptionMapRWMutex.RLock()
	publicURL := common.OptionMap["ImageGenerationPublicUrl"]
	common.OptionMapRWMutex.RUnlock()
	assert.Equal(t, "https://images.example.test", publicURL)
}

func TestGenericOptionsNeverExposeImagePublicURL(t *testing.T) {
	setupImageIntegrationTestDB(t)
	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/option/", nil)

	GetOptions(ctx)

	require.Equal(t, http.StatusOK, recorder.Code)
	assert.NotContains(t, recorder.Body.String(), "ImageGenerationPublicUrl")
	assert.NotContains(t, recorder.Body.String(), "https://images.example.test")
}

func TestImageSSOLogoutRejectsReturnQuery(t *testing.T) {
	setupImageIntegrationTestDB(t)
	router := gin.New()
	router.Use(sessions.Sessions("session", cookie.NewStore([]byte(strings.Repeat("s", 32)))))
	router.GET("/login", func(c *gin.Context) {
		session := sessions.Default(c)
		session.Set("id", 1)
		require.NoError(t, session.Save())
		c.Status(http.StatusNoContent)
	})
	router.GET("/api/image-sso/logout", ImageSSOLogout)
	router.GET("/session", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"id": sessions.Default(c).Get("id")})
	})

	loginRecorder := httptest.NewRecorder()
	router.ServeHTTP(loginRecorder, httptest.NewRequest(http.MethodGet, "/login", nil))
	require.Equal(t, http.StatusNoContent, loginRecorder.Code)

	logoutRequest := httptest.NewRequest(http.MethodGet, "/api/image-sso/logout?return_to=https://attacker.example", nil)
	for _, sessionCookie := range loginRecorder.Result().Cookies() {
		logoutRequest.AddCookie(sessionCookie)
	}
	logoutRecorder := httptest.NewRecorder()
	router.ServeHTTP(logoutRecorder, logoutRequest)
	require.Equal(t, http.StatusBadRequest, logoutRecorder.Code)
	assert.Equal(t, `"storage"`, logoutRecorder.Header().Get("Clear-Site-Data"))
	require.NotEmpty(t, logoutRecorder.Result().Cookies())

	sessionRequest := httptest.NewRequest(http.MethodGet, "/session", nil)
	for _, sessionCookie := range logoutRecorder.Result().Cookies() {
		sessionRequest.AddCookie(sessionCookie)
	}
	sessionRecorder := httptest.NewRecorder()
	router.ServeHTTP(sessionRecorder, sessionRequest)
	require.Equal(t, http.StatusOK, sessionRecorder.Code)
	assert.JSONEq(t, `{"id":null}`, sessionRecorder.Body.String())
}

func TestImageSSOLogoutRedirectsToConfiguredSvelteOrigin(t *testing.T) {
	setupImageIntegrationTestDB(t)
	for name, sidebar := range map[string]string{
		"module disabled": `{"chat":{"enabled":true,"image_generation":false}}`,
		"sidebar corrupt": `{corrupt-sidebar`,
	} {
		t.Run(name, func(t *testing.T) {
			common.OptionMapRWMutex.Lock()
			common.OptionMap["SidebarModulesAdmin"] = sidebar
			common.OptionMapRWMutex.Unlock()

			router := gin.New()
			router.Use(sessions.Sessions("session", cookie.NewStore([]byte(strings.Repeat("s", 32)))))
			router.GET("/login", func(c *gin.Context) {
				session := sessions.Default(c)
				session.Set("id", 1)
				require.NoError(t, session.Save())
				c.Status(http.StatusNoContent)
			})
			router.GET("/api/image-sso/logout", ImageSSOLogout)
			router.GET("/session", func(c *gin.Context) {
				c.JSON(http.StatusOK, gin.H{"id": sessions.Default(c).Get("id")})
			})

			loginRecorder := httptest.NewRecorder()
			router.ServeHTTP(loginRecorder, httptest.NewRequest(http.MethodGet, "/login", nil))
			require.Equal(t, http.StatusNoContent, loginRecorder.Code)
			require.NotEmpty(t, loginRecorder.Result().Cookies())

			logoutRequest := httptest.NewRequest(http.MethodGet, "/api/image-sso/logout", nil)
			for _, sessionCookie := range loginRecorder.Result().Cookies() {
				logoutRequest.AddCookie(sessionCookie)
			}
			logoutRecorder := httptest.NewRecorder()
			router.ServeHTTP(logoutRecorder, logoutRequest)
			require.Equal(t, http.StatusFound, logoutRecorder.Code)
			assert.Equal(t, `"storage"`, logoutRecorder.Header().Get("Clear-Site-Data"))
			assert.Equal(t, "https://images.example.test/auth/logout/complete", logoutRecorder.Header().Get("Location"))
			require.NotEmpty(t, logoutRecorder.Result().Cookies())

			sessionRequest := httptest.NewRequest(http.MethodGet, "/session", nil)
			for _, sessionCookie := range logoutRecorder.Result().Cookies() {
				sessionRequest.AddCookie(sessionCookie)
			}
			sessionRecorder := httptest.NewRecorder()
			router.ServeHTTP(sessionRecorder, sessionRequest)
			require.Equal(t, http.StatusOK, sessionRecorder.Code)
			assert.JSONEq(t, `{"id":null}`, sessionRecorder.Body.String())
		})
	}
}

func TestImageIntegrationSettingsRejectUnsafePublicURL(t *testing.T) {
	setupImageIntegrationTestDB(t)
	unsafeURLs := []string{
		"http://images.example.test",
		"https://user:password@images.example.test",
		"https://images.example.test/path",
		"https://images.example.test?next=evil",
		"https://images.example.test/#fragment",
	}
	for _, unsafeURL := range unsafeURLs {
		t.Run(unsafeURL, func(t *testing.T) {
			ctx, recorder := imageJSONRequest(t, http.MethodPut, "/api/image-integration/settings", imageIntegrationSettings{
				ImageGenerationEnabled:   true,
				ImageGenerationPublicURL: unsafeURL,
			})
			UpdateImageIntegrationSettings(ctx)
			require.Equal(t, http.StatusBadRequest, recorder.Code)
		})
	}
}

func TestImageIntegrationRejectsUnknownAndTrailingJSON(t *testing.T) {
	setupImageIntegrationTestDB(t)
	for _, body := range []string{
		`{"user_id":101,"target_user_id":102}`,
		`{"user_id":101}{"user_id":102}`,
	} {
		recorder := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(recorder)
		ctx.Request = httptest.NewRequest(http.MethodPost, "/api/image-internal/v1/users/verify", strings.NewReader(body))
		ImageVerifyUser(ctx)
		require.Equal(t, http.StatusBadRequest, recorder.Code)
	}
}

func TestImageIntegrationRejectsCorruptSidebarConfiguration(t *testing.T) {
	setupImageIntegrationTestDB(t)
	resetImageIntegrationForFirstPairing(t)
	common.OptionMapRWMutex.Lock()
	common.OptionMap["SidebarModulesAdmin"] = `{"chat":true}`
	common.OptionMapRWMutex.Unlock()
	ctx, recorder := imageJSONRequest(t, http.MethodPut, "/api/image-integration/settings", gin.H{
		"image_generation_enabled":    true,
		"image_generation_public_url": "https://images.example.test",
		"expected_current_revision":   0,
		"expected_candidate_version":  0,
		"web_service_key":             imageTestServiceKey('w'),
		"worker_service_key":          imageTestServiceKey('k'),
	})

	UpdateImageIntegrationSettings(ctx)

	require.Equal(t, http.StatusConflict, recorder.Code)
}

func TestImageTokenMetadataNeverReturnsRawKey(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	user := createActiveImageUser(t, mainDB, 101)
	require.NoError(t, mainDB.Create(&[]model.Token{
		{Id: 1, UserId: user.Id, Key: "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKL", Name: "enabled", Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: 10},
		{Id: 2, UserId: user.Id, Key: "secret-expired-token-key-abcdefghijklmnopqrstuvwxyz", Name: "expired", Status: common.TokenStatusEnabled, ExpiredTime: common.GetTimestamp() - 1, RemainQuota: 10},
		{Id: 3, UserId: user.Id, Key: "secret-exhausted-token-key-abcdefghijklmnopqr", Name: "exhausted", Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: 0},
		{Id: 4, UserId: user.Id, Key: "secret-negative-quota-key-abcdefghijklmnopqr", Name: "negative", Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: -50},
	}).Error)
	ctx, recorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/tokens/list", imageUserRequest{UserID: user.Id})

	ImageListTokens(ctx)

	require.Equal(t, http.StatusOK, recorder.Code)
	assert.NotContains(t, recorder.Body.String(), "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKL")
	var response struct {
		Tokens []imageTokenMetadata `json:"tokens"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	require.Len(t, response.Tokens, 4)
	statuses := map[string]string{}
	remaining := map[string]int{}
	for _, token := range response.Tokens {
		statuses[token.Name] = token.Status
		remaining[token.Name] = token.RemainingQuota
		assert.True(t, strings.HasPrefix(token.MaskedKey, "sk-"))
	}
	assert.Equal(t, "enabled", statuses["enabled"])
	assert.Equal(t, "expired", statuses["expired"])
	assert.Equal(t, "exhausted", statuses["exhausted"])
	assert.Equal(t, "exhausted", statuses["negative"])
	assert.Zero(t, remaining["negative"])

	metadata, err := model.GetImageIntegrationTokenMetadata(user.Id, 1)
	require.NoError(t, err)
	assert.Empty(t, metadata.Key)
	withKey, err := model.GetImageIntegrationTokenKey(user.Id, 1, common.GetTimestamp())
	require.NoError(t, err)
	assert.Equal(t, "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKL", withKey)
}

func TestImageTokenModelsRequireEnabledAbility(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	user := createActiveImageUser(t, mainDB, 102)
	require.NoError(t, mainDB.Create(&model.Token{
		Id:                 10,
		UserId:             user.Id,
		Key:                "model-token-key-abcdefghijklmnopqrstuvwxyz012345",
		Status:             common.TokenStatusEnabled,
		ExpiredTime:        -1,
		RemainQuota:        100,
		ModelLimitsEnabled: true,
		ModelLimits:        "gpt-image-enabled,gpt-image-no-channel",
	}).Error)
	require.NoError(t, mainDB.Create(&model.Ability{Group: "default", Model: "gpt-image-enabled", ChannelId: 1, Enabled: true}).Error)
	previousSelfUse := operation_setting.SelfUseModeEnabled
	operation_setting.SelfUseModeEnabled = true
	t.Cleanup(func() { operation_setting.SelfUseModeEnabled = previousSelfUse })
	ctx, recorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/tokens/models", imageTokenRequest{UserID: user.Id, TokenID: 10})

	ImageListTokenModels(ctx)

	require.Equal(t, http.StatusOK, recorder.Code)
	var response struct {
		Models []string `json:"models"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	assert.Equal(t, []string{"gpt-image-enabled"}, response.Models)
	assert.NotContains(t, recorder.Body.String(), "model-token-key")
}

func TestImageWorkerKeyIsOwnerScopedAndNoStore(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	owner := createActiveImageUser(t, mainDB, 103)
	other := createActiveImageUser(t, mainDB, 104)
	rawKey := "worker-token-key-abcdefghijklmnopqrstuvwxyz012345"
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 20, UserId: owner.Id, Key: rawKey, Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: 100,
	}).Error)

	ctx, recorder := imageWorkerKeyRequest(t, imageTokenKeyRequest{
		JobID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d17", TokenID: 20, UserID: owner.Id,
	})
	ctx.Set(common.RequestIdKey, "image-key-request-12345678")
	ImageGetTokenKey(ctx)
	require.Equal(t, http.StatusOK, recorder.Code)
	assert.Equal(t, "no-store", recorder.Header().Get("Cache-Control"))
	assert.Contains(t, recorder.Body.String(), `"key":"sk-`+rawKey+`"`)
	var keyResponse struct {
		RequestID string `json:"request_id"`
		TokenID   int    `json:"token_id"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &keyResponse))
	assert.Equal(t, "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d19", keyResponse.RequestID)
	assert.Equal(t, 20, keyResponse.TokenID)
	assert.NotEqual(t, recorder.Header().Get(common.RequestIdKey), keyResponse.RequestID)
	var audit model.Log
	require.NoError(t, model.LOG_DB.Where("request_id = ?", "image-key-request-12345678").First(&audit).Error)
	assert.Equal(t, owner.Id, audit.UserId)
	assert.Equal(t, 20, audit.TokenId)
	assert.NotContains(t, audit.Content+audit.Other, rawKey)
	assert.JSONEq(t, `{
		"event":"security_audit",
		"action":"image.token_key.access",
		"service":"worker",
		"user_id":103,
		"token_id":20,
		"job_id":"0198b4cc-f390-7e10-8d4f-04ecf16f3d17",
		"attempt_id":"0198b4cc-f390-7e10-8d4f-04ecf16f3d18",
		"relay_request_id":"img_0198b4cc-f390-7e10-8d4f-04ecf16f3d19",
		"request_id":"image-key-request-12345678"
	}`, audit.Other)

	wrongOwnerContext, wrongOwnerRecorder := imageWorkerKeyRequest(t, imageTokenKeyRequest{
		JobID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d17", TokenID: 20, UserID: other.Id,
	})
	ImageGetTokenKey(wrongOwnerContext)
	require.Equal(t, http.StatusNotFound, wrongOwnerRecorder.Code)
	assert.NotContains(t, wrongOwnerRecorder.Body.String(), rawKey)
	var auditCount int64
	require.NoError(t, model.LOG_DB.Model(&model.Log{}).Count(&auditCount).Error)
	assert.Equal(t, int64(1), auditCount)
}

func TestImageWorkerKeyRegistersAttemptBindingBeforeReturningSecret(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	client := setupImageIntegrationRedis(t)
	owner := createActiveImageUser(t, mainDB, 110)
	rawKey := "worker-registered-token-key-abcdefghijklmnopqrstuvwxyz"
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 30, UserId: owner.Id, Key: rawKey, Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: 100,
	}).Error)
	registerImageWorkerRelayBinding = middleware.RegisterImageWorkerRelayBinding
	payload := imageTokenKeyRequest{
		AttemptID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d18",
		JobID:     "0198b4cc-f390-7e10-8d4f-04ecf16f3d17",
		RequestID: "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d19",
		TokenID:   30,
		UserID:    owner.Id,
	}

	ctx, recorder := imageWorkerKeyRequest(t, payload)
	ImageGetTokenKey(ctx)
	require.Equal(t, http.StatusOK, recorder.Code)
	assert.Contains(t, recorder.Body.String(), rawKey)
	keys, err := client.Keys(context.Background(), "image-worker:relay:*").Result()
	require.NoError(t, err)
	require.Len(t, keys, 1)
	values, err := client.HGetAll(context.Background(), keys[0]).Result()
	require.NoError(t, err)
	assert.Equal(t, "ready", values["state"])
	assert.Equal(t, strconv.Itoa(owner.Id), values["user_id"])
	assert.Equal(t, strconv.Itoa(payload.TokenID), values["token_id"])
	assert.Equal(t, payload.JobID, values["job_id"])
	assert.Equal(t, payload.AttemptID, values["attempt_id"])
	assert.Equal(t, payload.RequestID, values["request_id"])
}

func TestImageWorkerKeyRequiresWorkerContextBeforeReadingKey(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	owner := createActiveImageUser(t, mainDB, 109)
	rawKey := "worker-context-token-key-abcdefghijklmnopqrstuvwxyz"
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 23, UserId: owner.Id, Key: rawKey, Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: 100,
	}).Error)
	keyReads := observeImageTokenKeyReads(t, mainDB)
	ctx, recorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/tokens/key", imageTokenKeyRequest{
		JobID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d17", TokenID: 23, UserID: owner.Id,
	})

	ImageGetTokenKey(ctx)

	require.Equal(t, http.StatusUnauthorized, recorder.Code)
	assert.NotContains(t, recorder.Body.String(), rawKey)
	assert.Zero(t, keyReads.Load())
	var auditCount int64
	require.NoError(t, model.LOG_DB.Model(&model.Log{}).Count(&auditCount).Error)
	assert.Zero(t, auditCount)
}

func TestImageWorkerKeyRejectsGroupBeforeReadingKey(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	owner := createActiveImageUser(t, mainDB, 112)
	rawKey := "group-rejected-worker-token-key-abcdefghijklmnopqr"
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 26, UserId: owner.Id, Key: rawKey, Status: common.TokenStatusEnabled, ExpiredTime: -1,
		RemainQuota: 100, Group: "image-group-that-is-not-user-usable",
	}).Error)
	keyReads := observeImageTokenKeyReads(t, mainDB)
	ctx, recorder := imageWorkerKeyRequest(t, imageTokenKeyRequest{
		JobID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d17", TokenID: 26, UserID: owner.Id,
	})

	ImageGetTokenKey(ctx)

	require.Equal(t, http.StatusForbidden, recorder.Code)
	assert.NotContains(t, recorder.Body.String(), rawKey)
	assert.Zero(t, keyReads.Load())
}

func TestImageWorkerKeyRechecksLiveStatusAfterAuditedRead(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	owner := createActiveImageUser(t, mainDB, 110)
	rawKey := "recheck-worker-token-key-abcdefghijklmnopqrstuvwxyz"
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 24, UserId: owner.Id, Key: rawKey, Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: 100,
	}).Error)

	const callbackName = "image-test:disable-token-after-key-read"
	var hookErr error
	var triggered atomic.Bool
	require.NoError(t, mainDB.Callback().Query().After("gorm:query").Register(callbackName, func(tx *gorm.DB) {
		for _, selection := range tx.Statement.Selects {
			if strings.Contains(selection, "image_token_key") && triggered.CompareAndSwap(false, true) {
				hookErr = mainDB.Session(&gorm.Session{NewDB: true, SkipHooks: true}).
					Model(&model.Token{}).
					Where("id = ?", 24).
					Update("status", common.TokenStatusDisabled).Error
				return
			}
		}
	}))
	t.Cleanup(func() {
		require.NoError(t, mainDB.Callback().Query().Remove(callbackName))
	})

	ctx, recorder := imageWorkerKeyRequest(t, imageTokenKeyRequest{
		JobID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d17", TokenID: 24, UserID: owner.Id,
	})
	ctx.Set(common.RequestIdKey, "image-key-recheck-12345678")
	ImageGetTokenKey(ctx)

	require.True(t, triggered.Load())
	require.NoError(t, hookErr)
	require.Equal(t, http.StatusForbidden, recorder.Code)
	assert.NotContains(t, recorder.Body.String(), rawKey)
	var auditCount int64
	require.NoError(t, model.LOG_DB.Where("request_id = ?", "image-key-recheck-12345678").Model(&model.Log{}).Count(&auditCount).Error)
	assert.Equal(t, int64(1), auditCount)
}

func TestImageWorkerKeyFailsClosedWhenAuditDatabaseIsUnavailable(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	owner := createActiveImageUser(t, mainDB, 111)
	rawKey := "audit-failure-worker-token-key-abcdefghijklmnopqrstu"
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 25, UserId: owner.Id, Key: rawKey, Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: 100,
	}).Error)
	keyReads := observeImageTokenKeyReads(t, mainDB)
	previousLogDB := model.LOG_DB
	model.LOG_DB = nil
	t.Cleanup(func() { model.LOG_DB = previousLogDB })

	ctx, recorder := imageWorkerKeyRequest(t, imageTokenKeyRequest{
		JobID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d17", TokenID: 25, UserID: owner.Id,
	})
	ImageGetTokenKey(ctx)

	require.Equal(t, http.StatusServiceUnavailable, recorder.Code)
	assert.NotContains(t, recorder.Body.String(), rawKey)
	assert.Equal(t, int64(1), keyReads.Load())
}

func TestImageWorkerKeyAcceptsOnlyCanonicalRFC4122V4OrV7JobIDs(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	owner := createActiveImageUser(t, mainDB, 107)
	rawKey := "job-id-worker-token-key-abcdefghijklmnopqrstuvwxyz"
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 22, UserId: owner.Id, Key: rawKey, Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: 100,
	}).Error)

	valid := []string{
		"550e8400-e29b-41d4-a716-446655440000",
		"0198b4cc-f390-7e10-8d4f-04ecf16f3d17",
	}
	for _, jobID := range valid {
		t.Run("valid "+jobID, func(t *testing.T) {
			ctx, recorder := imageWorkerKeyRequest(t, imageTokenKeyRequest{
				JobID: jobID, TokenID: 22, UserID: owner.Id,
			})
			ImageGetTokenKey(ctx)
			require.Equal(t, http.StatusOK, recorder.Code)
			assert.Contains(t, recorder.Body.String(), rawKey)
		})
	}

	invalid := map[string]string{
		"nil":          "00000000-0000-0000-0000-000000000000",
		"version 1":    "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
		"uppercase":    "550E8400-E29B-41D4-A716-446655440000",
		"noncanonical": "550e8400e29b41d4a716446655440000",
	}
	for name, jobID := range invalid {
		t.Run(name, func(t *testing.T) {
			ctx, recorder := imageWorkerKeyRequest(t, imageTokenKeyRequest{
				JobID: jobID, TokenID: 22, UserID: owner.Id,
			})
			ImageGetTokenKey(ctx)
			require.Equal(t, http.StatusBadRequest, recorder.Code)
			assert.NotContains(t, recorder.Body.String(), rawKey)
		})
	}
	var auditCount int64
	require.NoError(t, model.LOG_DB.Model(&model.Log{}).Count(&auditCount).Error)
	assert.Equal(t, int64(len(valid)), auditCount)
}

func TestImageWorkerKeyRequiresCanonicalAttemptAndPreallocatedRequestIDs(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	owner := createActiveImageUser(t, mainDB, 108)
	rawKey := "worker-attempt-token-key-abcdefghijklmnopqrstuvwxyz"
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 28, UserId: owner.Id, Key: rawKey, Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: 100,
	}).Error)

	testCases := []imageTokenKeyRequest{
		{JobID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d17", AttemptID: "0198b4cc-f390-1e10-8d4f-04ecf16f3d18", RequestID: "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d19", TokenID: 28, UserID: owner.Id},
		{JobID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d17", AttemptID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d18", RequestID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d19", TokenID: 28, UserID: owner.Id},
		{JobID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d17", AttemptID: "0198B4CC-F390-7E10-8D4F-04ECF16F3D18", RequestID: "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d19", TokenID: 28, UserID: owner.Id},
	}
	for _, payload := range testCases {
		ctx, recorder := imageWorkerKeyRequest(t, payload)
		ImageGetTokenKey(ctx)
		assert.Equal(t, http.StatusBadRequest, recorder.Code)
		assert.NotContains(t, recorder.Body.String(), rawKey)
	}
}

func TestImageWorkerKeyFailsClosedWhenRelayBindingCannotBeRegistered(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	owner := createActiveImageUser(t, mainDB, 109)
	rawKey := "worker-binding-token-key-abcdefghijklmnopqrstuvwxyz"
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 29, UserId: owner.Id, Key: rawKey, Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: 100,
	}).Error)

	previousRegister := registerImageWorkerRelayBinding
	t.Cleanup(func() { registerImageWorkerRelayBinding = previousRegister })
	for _, testCase := range []struct {
		status int
		stub   func(context.Context, middleware.ImageWorkerRelayBinding) (bool, error)
	}{
		{status: http.StatusConflict, stub: func(context.Context, middleware.ImageWorkerRelayBinding) (bool, error) { return false, nil }},
		{status: http.StatusServiceUnavailable, stub: func(context.Context, middleware.ImageWorkerRelayBinding) (bool, error) {
			return false, errors.New("redis unavailable")
		}},
	} {
		registerImageWorkerRelayBinding = testCase.stub
		ctx, recorder := imageWorkerKeyRequest(t, imageTokenKeyRequest{
			JobID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d17", TokenID: 29, UserID: owner.Id,
		})
		ImageGetTokenKey(ctx)
		assert.Equal(t, testCase.status, recorder.Code)
		assert.NotContains(t, recorder.Body.String(), rawKey)
	}
}

func TestImageWorkerKeyEnforcesDirectIPAllowlist(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	owner := createActiveImageUser(t, mainDB, 106)
	allowedCIDR := "192.0.2.0/24"
	rawKey := "ip-limited-worker-token-key-abcdefghijklmnopqrstuv"
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 21, UserId: owner.Id, Key: rawKey, Status: common.TokenStatusEnabled,
		ExpiredTime: -1, RemainQuota: 100, AllowIps: &allowedCIDR,
	}).Error)
	payload := imageTokenKeyRequest{
		JobID: "0198b4cc-f390-7e10-8d4f-04ecf16f3d17", TokenID: 21, UserID: owner.Id,
	}
	keyReads := observeImageTokenKeyReads(t, mainDB)

	allowedContext, allowedRecorder := imageWorkerKeyRequest(t, payload)
	allowedContext.Request.RemoteAddr = "192.0.2.44:12345"
	allowedContext.Request.Header.Set("X-Forwarded-For", "203.0.113.9")
	ImageGetTokenKey(allowedContext)
	require.Equal(t, http.StatusOK, allowedRecorder.Code)
	assert.Contains(t, allowedRecorder.Body.String(), rawKey)
	assert.Equal(t, int64(1), keyReads.Load())
	keyReads.Store(0)

	deniedContext, deniedRecorder := imageWorkerKeyRequest(t, payload)
	deniedContext.Request.RemoteAddr = "198.51.100.7:12345"
	deniedContext.Request.Header.Set("X-Forwarded-For", "192.0.2.44")
	ImageGetTokenKey(deniedContext)
	require.Equal(t, http.StatusForbidden, deniedRecorder.Code)
	assert.Contains(t, deniedRecorder.Body.String(), "token_ip_not_allowed")
	assert.NotContains(t, deniedRecorder.Body.String(), rawKey)
	assert.Zero(t, keyReads.Load())
}

func TestImageBillingLookupUsesIndependentLogDatabase(t *testing.T) {
	mainDB, logDB := setupImageIntegrationTestDB(t)
	require.NoError(t, mainDB.AutoMigrate(&model.Log{}))
	requestID := "req_test_12345678"
	require.NoError(t, mainDB.Create(&model.Log{RequestId: requestID, UserId: 200, TokenId: 300, Type: model.LogTypeConsume, Quota: 9999, ModelName: "decoy"}).Error)
	require.NoError(t, logDB.Create(&[]model.Log{
		{RequestId: requestID, UserId: 200, TokenId: 300, Type: model.LogTypeConsume, Quota: 120, ModelName: "gpt-image-1", CreatedAt: 1000},
		{RequestId: requestID, UserId: 200, TokenId: 300, Type: model.LogTypeConsume, Quota: 30, ModelName: "gpt-image-1", CreatedAt: 1001},
		{RequestId: requestID, UserId: 200, TokenId: 300, Type: model.LogTypeRefund, Quota: 50, ModelName: "gpt-image-1", CreatedAt: 1002},
		{RequestId: requestID, UserId: 200, TokenId: 300, Type: model.LogTypeError, Quota: 999, ModelName: "gpt-image-1", CreatedAt: 1003},
	}).Error)
	previousLogConsume := common.LogConsumeEnabled
	common.LogConsumeEnabled = true
	t.Cleanup(func() { common.LogConsumeEnabled = previousLogConsume })
	ctx, recorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/logs/lookup", imageLogLookupRequest{RequestID: requestID, UserID: 200, TokenID: 300})

	ImageLookupLogs(ctx)

	require.Equal(t, http.StatusOK, recorder.Code)
	var pendingResponse struct {
		ConsumeQuota int64   `json:"consume_quota"`
		Model        *string `json:"model"`
		NetQuota     int64   `json:"net_quota"`
		RefundQuota  int64   `json:"refund_quota"`
		Status       string  `json:"status"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &pendingResponse))
	assert.Equal(t, imageBillingNotFound, pendingResponse.Status)
	assert.Zero(t, pendingResponse.ConsumeQuota)
	assert.Zero(t, pendingResponse.RefundQuota)
	assert.Zero(t, pendingResponse.NetQuota)
	assert.Nil(t, pendingResponse.Model)

	require.NoError(t, model.RecordImageBillingCompletion(requestID, 200, 300, common.ImageWorkerBillingSummary{
		CompletedAt: 1004,
		ModelName:   "gpt-image-1",
		NetQuota:    100,
	}))
	ctx, recorder = imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/logs/lookup", imageLogLookupRequest{RequestID: requestID, UserID: 200, TokenID: 300})
	ImageLookupLogs(ctx)

	require.Equal(t, http.StatusOK, recorder.Code)
	var response struct {
		ConsumeQuota int64  `json:"consume_quota"`
		Model        string `json:"model"`
		NetQuota     int64  `json:"net_quota"`
		RefundQuota  int64  `json:"refund_quota"`
		Status       string `json:"status"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	assert.Equal(t, int64(150), response.ConsumeQuota)
	assert.Equal(t, int64(50), response.RefundQuota)
	assert.Equal(t, int64(100), response.NetQuota)
	assert.Equal(t, "gpt-image-1", response.Model)
	assert.Equal(t, imageBillingSettled, response.Status)
	assert.NotContains(t, recorder.Body.String(), "decoy")
}

func TestImageBillingLookupCompletesWithoutBillingRows(t *testing.T) {
	setupImageIntegrationTestDB(t)
	requestID := "req_zero_12345678"
	completion := common.ImageWorkerBillingSummary{CompletedAt: 2000}
	require.NoError(t, model.RecordImageBillingCompletion(requestID, 201, 301, completion))
	// Repeating the completion write is harmless and must not create another row.
	require.NoError(t, model.RecordImageBillingCompletion(requestID, 201, 301, completion))

	ctx, recorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/logs/lookup", imageLogLookupRequest{RequestID: requestID, UserID: 201, TokenID: 301})
	ImageLookupLogs(ctx)

	require.Equal(t, http.StatusOK, recorder.Code)
	var response struct {
		ConsumeQuota int64   `json:"consume_quota"`
		Model        *string `json:"model"`
		NetQuota     int64   `json:"net_quota"`
		RefundQuota  int64   `json:"refund_quota"`
		RequestedAt  *string `json:"requested_at"`
		Status       string  `json:"status"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	assert.Equal(t, imageBillingSettled, response.Status)
	assert.Zero(t, response.ConsumeQuota)
	assert.Zero(t, response.RefundQuota)
	assert.Zero(t, response.NetQuota)
	assert.Nil(t, response.Model)
	assert.NotNil(t, response.RequestedAt)

	var markerCount int64
	require.NoError(t, model.DB.Model(&model.ImageBillingCompletion{}).
		Where("request_id = ? AND user_id = ? AND token_id = ?", requestID, 201, 301).
		Count(&markerCount).Error)
	assert.Equal(t, int64(1), markerCount)
}

func TestImageBillingLookupDoesNotInventRowsWhenLogPersistenceFailed(t *testing.T) {
	setupImageIntegrationTestDB(t)
	requestID := "req_snapshot_12345678"
	require.NoError(t, model.RecordImageBillingCompletion(requestID, 202, 302, common.ImageWorkerBillingSummary{
		CompletedAt: 2100,
		ModelName:   "gpt-image-1",
		NetQuota:    77,
	}))

	ctx, recorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/logs/lookup", imageLogLookupRequest{RequestID: requestID, UserID: 202, TokenID: 302})
	ImageLookupLogs(ctx)

	require.Equal(t, http.StatusOK, recorder.Code)
	assert.JSONEq(t, `{
		"consume_quota":0,
		"model":null,
		"net_quota":0,
		"refund_quota":0,
		"request_id":"req_snapshot_12345678",
		"requested_at":"1970-01-01T00:35:00Z",
		"status":"settled"
	}`, recorder.Body.String())
}

func TestImageBillingLookupRepairsMarkerFromRedisOutbox(t *testing.T) {
	setupImageIntegrationTestDB(t)
	requestID := "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d29"
	loadImageWorkerBillingOutbox = func(_ context.Context, loadedRequestID string, userID int, tokenID int) (common.ImageWorkerBillingSummary, bool, error) {
		assert.Equal(t, requestID, loadedRequestID)
		assert.Equal(t, 203, userID)
		assert.Equal(t, 303, tokenID)
		return common.ImageWorkerBillingSummary{
			CompletedAt: 2200,
			ModelName:   "gpt-image-1",
			NetQuota:    88,
		}, true, nil
	}

	ctx, recorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/logs/lookup", imageLogLookupRequest{RequestID: requestID, UserID: 203, TokenID: 303})
	ImageLookupLogs(ctx)

	require.Equal(t, http.StatusOK, recorder.Code)
	assert.Contains(t, recorder.Body.String(), `"net_quota":0`)
	assert.Contains(t, recorder.Body.String(), `"status":"settled"`)
	var marker model.ImageBillingCompletion
	require.NoError(t, model.DB.Where("request_id = ? AND user_id = ? AND token_id = ?", requestID, 203, 303).First(&marker).Error)
	assert.Equal(t, int64(88), marker.NetQuota)
}

func TestImageBillingRefundRecoversMarkerFailureWithoutDoubleRefund(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	requestID := "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d30"
	require.NoError(t, mainDB.Model(&model.User{}).Where("id = ?", 1).Update("quota", 1000).Error)
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 901, UserId: 1, Key: "durable-refund-token-key", Status: common.TokenStatusEnabled,
		ExpiredTime: -1, RemainQuota: 500,
	}).Error)
	_, err := model.CreateAtomicImageBillingReservation(model.AtomicImageBillingReservation{
		Amount: 100, FundingSource: "wallet", HandlerLease: "88888888-8888-4888-8888-888888888888",
		ModelName: "gpt-image-1", RequestID: requestID, TokenID: 901, UserID: 1,
	})
	require.NoError(t, err)
	require.NoError(t, model.ScheduleImageBillingRefund(requestID, 1, 901))
	require.NoError(t, model.ApplyImageBillingOperation(requestID, 1, 901))

	require.NoError(t, mainDB.Migrator().DropTable(&model.ImageBillingCompletion{}))
	require.Error(t, model.FinalizeImageBillingOperation(requestID, 1, 901, common.ImageWorkerBillingSummary{
		CompletedAt: 2300,
	}))
	var operation model.ImageBillingOperation
	require.NoError(t, mainDB.Where("request_id = ?", requestID).First(&operation).Error)
	assert.Equal(t, "finalizing", operation.Status)

	require.NoError(t, mainDB.AutoMigrate(&model.ImageBillingCompletion{}))
	recovered, err := model.RecoverImageBillingOperation(requestID, 1, 901)
	require.NoError(t, err)
	assert.True(t, recovered)
	recovered, err = model.RecoverImageBillingOperation(requestID, 1, 901)
	require.NoError(t, err)
	assert.True(t, recovered)

	var user model.User
	require.NoError(t, mainDB.Select("quota").First(&user, 1).Error)
	assert.Equal(t, 1000, user.Quota)
	var token model.Token
	require.NoError(t, mainDB.Select("remain_quota", "used_quota").First(&token, 901).Error)
	assert.Equal(t, 500, token.RemainQuota)
	assert.Zero(t, token.UsedQuota)
	var markerCount int64
	require.NoError(t, mainDB.Model(&model.ImageBillingCompletion{}).
		Where("request_id = ? AND user_id = ? AND token_id = ?", requestID, 1, 901).
		Count(&markerCount).Error)
	assert.Equal(t, int64(1), markerCount)
}

func TestImageBillingSettlementRecoversMarkerFailureWithoutDoubleCharge(t *testing.T) {
	mainDB, logDB := setupImageIntegrationTestDB(t)
	requestID := "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d34"
	require.NoError(t, mainDB.Model(&model.User{}).Where("id = ?", 1).Update("quota", 1000).Error)
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 904, UserId: 1, Key: "durable-settlement-token-key", Status: common.TokenStatusEnabled,
		ExpiredTime: -1, RemainQuota: 500,
	}).Error)
	_, err := model.CreateAtomicImageBillingReservation(model.AtomicImageBillingReservation{
		Amount: 100, FundingSource: "wallet", HandlerLease: "99999999-9999-4999-8999-999999999998",
		ModelName: "gpt-image-1", RequestID: requestID, TokenID: 904, UserID: 1,
	})
	require.NoError(t, err)
	require.NoError(t, model.ScheduleImageBillingSettlement(requestID, 1, 904, 150, "gpt-image-1"))
	require.NoError(t, model.ApplyImageBillingOperation(requestID, 1, 904))
	require.NoError(t, logDB.Create(&model.Log{
		RequestId: requestID, UserId: 1, TokenId: 904, Type: model.LogTypeConsume,
		Quota: 150, ModelName: "gpt-image-1", CreatedAt: 2399,
	}).Error)

	require.NoError(t, mainDB.Migrator().DropTable(&model.ImageBillingCompletion{}))
	require.Error(t, model.FinalizeImageBillingOperation(requestID, 1, 904, common.ImageWorkerBillingSummary{
		CompletedAt: 2400,
		ModelName:   "gpt-image-1",
		NetQuota:    150,
	}))
	require.NoError(t, mainDB.AutoMigrate(&model.ImageBillingCompletion{}))
	for range 2 {
		recovered, err := model.RecoverImageBillingOperation(requestID, 1, 904)
		require.NoError(t, err)
		assert.True(t, recovered)
	}

	var user model.User
	require.NoError(t, mainDB.Select("quota").First(&user, 1).Error)
	assert.Equal(t, 850, user.Quota)
	var token model.Token
	require.NoError(t, mainDB.Select("remain_quota", "used_quota").First(&token, 904).Error)
	assert.Equal(t, 350, token.RemainQuota)
	assert.Equal(t, 150, token.UsedQuota)
	summary, err := model.LookupImageBilling(requestID, 1, 904)
	require.NoError(t, err)
	assert.True(t, summary.Found)
	assert.Equal(t, int64(150), summary.ConsumeQuota)
	assert.Equal(t, int64(150), summary.NetQuota)
}

func TestImageBillingSubscriptionRefundIsAtomicAndIdempotent(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	requestID := "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d32"
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 902, UserId: 1, Key: "durable-subscription-token-key", Status: common.TokenStatusEnabled,
		ExpiredTime: -1, RemainQuota: 500,
	}).Error)
	require.NoError(t, mainDB.Create(&model.SubscriptionPlan{
		Id: 1, Title: "Durable", Enabled: true, TotalAmount: 1000, QuotaResetPeriod: "never",
	}).Error)
	require.NoError(t, mainDB.Create(&model.UserSubscription{
		Id: 702, UserId: 1, PlanId: 1, AmountTotal: 1000, AmountUsed: 0,
		StartTime: 1, EndTime: 9999999999, Status: "active",
	}).Error)
	_, err := model.CreateAtomicImageBillingReservation(model.AtomicImageBillingReservation{
		Amount: 100, FundingSource: "subscription", HandlerLease: "99999999-9999-4999-8999-999999999997",
		ModelName: "gpt-image-1", RequestID: requestID, TokenID: 902, UserID: 1,
	})
	require.NoError(t, err)
	require.NoError(t, model.ScheduleImageBillingRefund(requestID, 1, 902))
	require.NoError(t, model.ApplyImageBillingOperation(requestID, 1, 902))
	require.NoError(t, model.ApplyImageBillingOperation(requestID, 1, 902))

	var subscription model.UserSubscription
	require.NoError(t, mainDB.First(&subscription, 702).Error)
	assert.Zero(t, subscription.AmountUsed)
	var reservation model.SubscriptionPreConsumeRecord
	require.NoError(t, mainDB.Where("request_id = ?", requestID).First(&reservation).Error)
	assert.Equal(t, "refunded", reservation.Status)
	var token model.Token
	require.NoError(t, mainDB.Select("remain_quota", "used_quota").First(&token, 902).Error)
	assert.Equal(t, 500, token.RemainQuota)
	assert.Zero(t, token.UsedQuota)
}

func TestImageWorkerBillingSessionPersistsReservationBeforeDispatch(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	previousRedisEnabled := common.RedisEnabled
	common.RedisEnabled = false
	t.Cleanup(func() { common.RedisEnabled = previousRedisEnabled })
	requestID := "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d33"
	rawKey := "durable-session-token-key"
	require.NoError(t, mainDB.Model(&model.User{}).Where("id = ?", 1).Update("quota", 1000).Error)
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 903, UserId: 1, Key: rawKey, Status: common.TokenStatusEnabled,
		ExpiredTime: -1, RemainQuota: 500,
	}).Error)
	ctx, _ := gin.CreateTestContext(nil)
	ctx.Set(common.ImageWorkerRelayContextKey, true)
	info := &relaycommon.RelayInfo{
		OriginModelName: "gpt-image-1",
		RequestId:       requestID,
		StartTime:       time.Now(),
		TokenId:         903,
		TokenKey:        rawKey,
		UserId:          1,
		UserSetting:     dto.UserSetting{BillingPreference: "wallet_only"},
	}
	session, apiErr := service.NewBillingSession(ctx, info, 100)
	require.Nil(t, apiErr)
	require.NotNil(t, session)
	var operation model.ImageBillingOperation
	require.NoError(t, mainDB.Where("request_id = ?", requestID).First(&operation).Error)
	assert.Equal(t, "reserved", operation.Status)
	assert.Equal(t, int64(100), operation.FundingReserved)
	assert.Equal(t, int64(100), operation.TokenReserved)
	assert.Equal(t, "gpt-image-1", operation.ModelName)
	assert.NotEmpty(t, operation.HandlerLeaseID)
	var reservedUser model.User
	require.NoError(t, mainDB.Select("quota").First(&reservedUser, 1).Error)
	assert.Equal(t, 900, reservedUser.Quota)
	var reservedToken model.Token
	require.NoError(t, mainDB.Select("remain_quota", "used_quota").First(&reservedToken, 903).Error)
	assert.Equal(t, 400, reservedToken.RemainQuota)
	assert.Equal(t, 100, reservedToken.UsedQuota)

	reserved, err := model.CreateAtomicImageBillingReservation(model.AtomicImageBillingReservation{
		Amount:        100,
		FundingSource: "wallet",
		HandlerLease:  operation.HandlerLeaseID,
		ModelName:     "gpt-image-1",
		RequestID:     requestID,
		TokenID:       903,
		UserID:        1,
	})
	require.NoError(t, err)
	assert.Equal(t, operation.HandlerLeaseID, reserved.HandlerLease)
	replayed, err := model.CreateAtomicImageBillingReservation(model.AtomicImageBillingReservation{
		Amount:        100,
		FundingSource: "wallet",
		HandlerLease:  "99999999-9999-4999-8999-999999999999",
		ModelName:     "gpt-image-1",
		RequestID:     requestID,
		TokenID:       903,
		UserID:        1,
	})
	require.NoError(t, err)
	assert.Equal(t, operation.HandlerLeaseID, replayed.HandlerLease)
	assert.Equal(t, int64(100), replayed.FundingReserved)
	_, err = model.CreateAtomicImageBillingReservation(model.AtomicImageBillingReservation{
		Amount:        101,
		FundingSource: "wallet",
		HandlerLease:  "99999999-9999-4999-8999-999999999999",
		ModelName:     "gpt-image-1",
		RequestID:     requestID,
		TokenID:       903,
		UserID:        1,
	})
	require.ErrorIs(t, err, model.ErrImageBillingReservationExists)

	replaySession, replayErr := service.NewBillingSession(ctx, info, 100)
	require.Nil(t, replayErr)
	require.NotNil(t, replaySession)
	require.NoError(t, replaySession.MarkDispatched())
	require.NoError(t, session.MarkDispatched())

	ctx.Set(common.ImageWorkerDispatchedKey, true)
	require.NoError(t, session.Refund(ctx))
	var user model.User
	require.NoError(t, mainDB.Select("quota").First(&user, 1).Error)
	assert.Equal(t, 1000, user.Quota)
	var token model.Token
	require.NoError(t, mainDB.Select("remain_quota", "used_quota").First(&token, 903).Error)
	assert.Equal(t, 500, token.RemainQuota)
	assert.Zero(t, token.UsedQuota)
}

func TestImageBillingRecoveryWaitsBeforePublishingAppliedOperation(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	requestID := "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d40"
	require.NoError(t, mainDB.Model(&model.User{}).Where("id = ?", 1).Update("quota", 1000).Error)
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 910, UserId: 1, Key: "delayed-recovery-token-key", Status: common.TokenStatusEnabled,
		ExpiredTime: -1, RemainQuota: 500,
	}).Error)
	_, err := model.CreateAtomicImageBillingReservation(model.AtomicImageBillingReservation{
		Amount:        100,
		FundingSource: "wallet",
		HandlerLease:  "11111111-1111-4111-8111-111111111111",
		ModelName:     "gpt-image-1",
		RequestID:     requestID,
		TokenID:       910,
		UserID:        1,
	})
	require.NoError(t, err)
	require.NoError(t, model.ScheduleImageBillingSettlement(requestID, 1, 910, 125, "gpt-image-1"))
	require.NoError(t, model.ApplyImageBillingOperation(requestID, 1, 910))

	recovered, err := model.RecoverImageBillingOperation(requestID, 1, 910)
	require.NoError(t, err)
	assert.False(t, recovered)
	var markerCount int64
	require.NoError(t, mainDB.Model(&model.ImageBillingCompletion{}).
		Where("request_id = ?", requestID).
		Count(&markerCount).Error)
	assert.Zero(t, markerCount)

	require.NoError(t, mainDB.Model(&model.ImageBillingOperation{}).
		Where("request_id = ?", requestID).
		Update("updated_at", model.GetDBTimestamp()-61).Error)
	recovered, err = model.RecoverImageBillingOperation(requestID, 1, 910)
	require.NoError(t, err)
	assert.True(t, recovered)
	require.NoError(t, mainDB.Model(&model.ImageBillingCompletion{}).
		Where("request_id = ?", requestID).
		Count(&markerCount).Error)
	assert.Equal(t, int64(1), markerCount)
}

func TestImageAtomicReservationRollsBackEveryFundingLegOnDatabaseFailure(t *testing.T) {
	t.Run("wallet and token", func(t *testing.T) {
		mainDB, _ := setupImageIntegrationTestDB(t)
		require.NoError(t, mainDB.Model(&model.User{}).Where("id = ?", 1).Update("quota", 1000).Error)
		require.NoError(t, mainDB.Create(&model.Token{
			Id: 916, UserId: 1, Key: "atomic-wallet-failure-key", Status: common.TokenStatusEnabled,
			ExpiredTime: -1, RemainQuota: 500,
		}).Error)
		const callback = "image-test:fail-after-token-reservation"
		require.NoError(t, mainDB.Callback().Update().After("gorm:update").Register(callback, func(tx *gorm.DB) {
			if tx.Statement != nil && tx.Statement.Table == "tokens" {
				tx.AddError(errors.New("forced token reservation failure"))
			}
		}))
		t.Cleanup(func() { require.NoError(t, mainDB.Callback().Update().Remove(callback)) })

		_, err := model.CreateAtomicImageBillingReservation(model.AtomicImageBillingReservation{
			Amount:        100,
			FundingSource: "wallet",
			HandlerLease:  "66666666-6666-4666-8666-666666666666",
			ModelName:     "gpt-image-1",
			RequestID:     "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d46",
			TokenID:       916,
			UserID:        1,
		})
		require.ErrorContains(t, err, "forced token reservation failure")
		var user model.User
		require.NoError(t, mainDB.Select("quota").First(&user, 1).Error)
		assert.Equal(t, 1000, user.Quota)
		var token model.Token
		require.NoError(t, mainDB.Select("remain_quota", "used_quota").First(&token, 916).Error)
		assert.Equal(t, 500, token.RemainQuota)
		assert.Zero(t, token.UsedQuota)
		var operations int64
		require.NoError(t, mainDB.Model(&model.ImageBillingOperation{}).Count(&operations).Error)
		assert.Zero(t, operations)
	})

	t.Run("subscription record and amount", func(t *testing.T) {
		mainDB, _ := setupImageIntegrationTestDB(t)
		require.NoError(t, mainDB.Create(&model.SubscriptionPlan{
			Id: 22, Title: "Atomic", Enabled: true, TotalAmount: 1000, QuotaResetPeriod: "never",
		}).Error)
		require.NoError(t, mainDB.Create(&model.UserSubscription{
			Id: 722, UserId: 1, PlanId: 22, AmountTotal: 1000, AmountUsed: 0,
			StartTime: 1, EndTime: 9999999999, Status: "active",
		}).Error)
		require.NoError(t, mainDB.Create(&model.Token{
			Id: 917, UserId: 1, Key: "atomic-subscription-failure-key", Status: common.TokenStatusEnabled,
			ExpiredTime: -1, RemainQuota: 500,
		}).Error)
		const callback = "image-test:fail-operation-reservation"
		require.NoError(t, mainDB.Callback().Create().Before("gorm:create").Register(callback, func(tx *gorm.DB) {
			if tx.Statement != nil && tx.Statement.Table == "image_billing_operations" {
				tx.AddError(errors.New("forced operation reservation failure"))
			}
		}))
		t.Cleanup(func() { require.NoError(t, mainDB.Callback().Create().Remove(callback)) })

		requestID := "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d47"
		_, err := model.CreateAtomicImageBillingReservation(model.AtomicImageBillingReservation{
			Amount:        100,
			FundingSource: "subscription",
			HandlerLease:  "77777777-7777-4777-8777-777777777777",
			ModelName:     "gpt-image-1",
			RequestID:     requestID,
			TokenID:       917,
			UserID:        1,
		})
		require.ErrorContains(t, err, "forced operation reservation failure")
		var subscription model.UserSubscription
		require.NoError(t, mainDB.First(&subscription, 722).Error)
		assert.Zero(t, subscription.AmountUsed)
		var records int64
		require.NoError(t, mainDB.Model(&model.SubscriptionPreConsumeRecord{}).
			Where("request_id = ?", requestID).
			Count(&records).Error)
		assert.Zero(t, records)
		var token model.Token
		require.NoError(t, mainDB.Select("remain_quota", "used_quota").First(&token, 917).Error)
		assert.Equal(t, 500, token.RemainQuota)
		assert.Zero(t, token.UsedQuota)
	})
}

func TestImageBillingRecoveryRefundsOnlyExpiredUndispatchedReservation(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	require.NoError(t, mainDB.Model(&model.User{}).Where("id = ?", 1).Update("quota", 1000).Error)
	for _, tokenID := range []int{911, 912} {
		require.NoError(t, mainDB.Create(&model.Token{
			Id: tokenID, UserId: 1, Key: fmt.Sprintf("stale-reservation-token-%d", tokenID),
			Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: 500,
		}).Error)
	}
	undispatchedRequest := "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d41"
	_, err := model.CreateAtomicImageBillingReservation(model.AtomicImageBillingReservation{
		Amount:        100,
		FundingSource: "wallet",
		HandlerLease:  "22222222-2222-4222-8222-222222222222",
		ModelName:     "gpt-image-1",
		RequestID:     undispatchedRequest,
		TokenID:       911,
		UserID:        1,
	})
	require.NoError(t, err)
	require.NoError(t, mainDB.Model(&model.ImageBillingOperation{}).
		Where("request_id = ?", undispatchedRequest).
		Update("handler_lease_end", model.GetDBTimestamp()-1).Error)

	recovered, err := model.RecoverImageBillingOperation(undispatchedRequest, 1, 911)
	require.NoError(t, err)
	assert.False(t, recovered)
	var user model.User
	require.NoError(t, mainDB.Select("quota").First(&user, 1).Error)
	assert.Equal(t, 1000, user.Quota)
	var token model.Token
	require.NoError(t, mainDB.Select("remain_quota", "used_quota").First(&token, 911).Error)
	assert.Equal(t, 500, token.RemainQuota)
	assert.Zero(t, token.UsedQuota)

	dispatchedRequest := "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d42"
	lease := "33333333-3333-4333-8333-333333333333"
	_, err = model.CreateAtomicImageBillingReservation(model.AtomicImageBillingReservation{
		Amount:        100,
		FundingSource: "wallet",
		HandlerLease:  lease,
		ModelName:     "gpt-image-1",
		RequestID:     dispatchedRequest,
		TokenID:       912,
		UserID:        1,
	})
	require.NoError(t, err)
	require.NoError(t, model.MarkImageBillingDispatched(dispatchedRequest, 1, 912, lease))
	require.NoError(t, mainDB.Model(&model.ImageBillingOperation{}).
		Where("request_id = ?", dispatchedRequest).
		Update("handler_lease_end", model.GetDBTimestamp()-1).Error)
	recovered, err = model.RecoverImageBillingOperation(dispatchedRequest, 1, 912)
	require.NoError(t, err)
	assert.False(t, recovered)
	require.NoError(t, mainDB.Select("quota").First(&user, 1).Error)
	assert.Equal(t, 900, user.Quota)
	require.NoError(t, mainDB.Select("remain_quota", "used_quota").First(&token, 912).Error)
	assert.Equal(t, 400, token.RemainQuota)
	assert.Equal(t, 100, token.UsedQuota)
	var operation model.ImageBillingOperation
	require.NoError(t, mainDB.Where("request_id = ?", dispatchedRequest).First(&operation).Error)
	assert.Equal(t, "reserved", operation.Status)
	assert.NotZero(t, operation.DispatchedAt)
}

func TestImageBillingRefundSurvivesTokenAndUserSoftDeletion(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	requestID := "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d43"
	require.NoError(t, mainDB.Model(&model.User{}).Where("id = ?", 1).Update("quota", 1000).Error)
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 913, UserId: 1, Key: "deleted-token-refund-key", Status: common.TokenStatusEnabled,
		ExpiredTime: -1, RemainQuota: 500,
	}).Error)
	_, err := model.CreateAtomicImageBillingReservation(model.AtomicImageBillingReservation{
		Amount:        100,
		FundingSource: "wallet",
		HandlerLease:  "44444444-4444-4444-8444-444444444444",
		ModelName:     "gpt-image-1",
		RequestID:     requestID,
		TokenID:       913,
		UserID:        1,
	})
	require.NoError(t, err)
	require.NoError(t, model.ScheduleImageBillingRefund(requestID, 1, 913))
	require.NoError(t, mainDB.Delete(&model.Token{}, 913).Error)
	require.NoError(t, mainDB.Delete(&model.User{}, 1).Error)
	require.NoError(t, model.ApplyImageBillingOperation(requestID, 1, 913))

	var user model.User
	require.NoError(t, mainDB.Unscoped().Select("quota").First(&user, 1).Error)
	assert.Equal(t, 1000, user.Quota)
	var token model.Token
	require.NoError(t, mainDB.Unscoped().Select("remain_quota", "used_quota").First(&token, 913).Error)
	assert.Equal(t, 500, token.RemainQuota)
	assert.Zero(t, token.UsedQuota)
}

func TestImageSubscriptionReservationAndCleanupRemainRecoverable(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	requestID := "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d44"
	require.NoError(t, mainDB.Create(&model.SubscriptionPlan{
		Id: 21, Title: "Images", Enabled: true, TotalAmount: 1000, QuotaResetPeriod: "never",
	}).Error)
	require.NoError(t, mainDB.Create(&model.UserSubscription{
		Id: 721, UserId: 1, PlanId: 21, AmountTotal: 1000, AmountUsed: 0,
		StartTime: 1, EndTime: 9999999999, Status: "active",
	}).Error)
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 914, UserId: 1, Key: "atomic-subscription-token-key", Status: common.TokenStatusEnabled,
		ExpiredTime: -1, RemainQuota: 500,
	}).Error)
	reserved, err := model.CreateAtomicImageBillingReservation(model.AtomicImageBillingReservation{
		Amount:        100,
		FundingSource: "subscription",
		HandlerLease:  "55555555-5555-4555-8555-555555555555",
		ModelName:     "gpt-image-1",
		RequestID:     requestID,
		TokenID:       914,
		UserID:        1,
	})
	require.NoError(t, err)
	assert.Equal(t, 721, reserved.SubscriptionID)
	assert.Equal(t, int64(100), reserved.AmountUsedAfter)
	require.NoError(t, mainDB.Model(&model.SubscriptionPreConsumeRecord{}).
		Where("request_id = ?", requestID).
		Update("updated_at", model.GetDBTimestamp()-1000).Error)
	deleted, err := model.CleanupSubscriptionPreConsumeRecords(1)
	require.NoError(t, err)
	assert.Zero(t, deleted)

	require.NoError(t, model.ScheduleImageBillingRefund(requestID, 1, 914))
	require.NoError(t, model.ApplyImageBillingOperation(requestID, 1, 914))
	require.NoError(t, model.FinalizeImageBillingOperation(requestID, 1, 914, common.ImageWorkerBillingSummary{
		CompletedAt: model.GetDBTimestamp(),
	}))
	require.NoError(t, mainDB.Model(&model.SubscriptionPreConsumeRecord{}).
		Where("request_id = ?", requestID).
		Update("updated_at", model.GetDBTimestamp()-1000).Error)
	deleted, err = model.CleanupSubscriptionPreConsumeRecords(1)
	require.NoError(t, err)
	assert.Equal(t, int64(1), deleted)
	var subscription model.UserSubscription
	require.NoError(t, mainDB.First(&subscription, 721).Error)
	assert.Zero(t, subscription.AmountUsed)
}

func TestFreeImageModelCreatesZeroSubscriptionReservationForDurableOutcome(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	requestID := "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d48"
	require.NoError(t, mainDB.Create(&model.SubscriptionPlan{
		Id: 23, Title: "Free Images", Enabled: true, TotalAmount: 1000, QuotaResetPeriod: "never",
	}).Error)
	require.NoError(t, mainDB.Create(&model.UserSubscription{
		Id: 723, UserId: 1, PlanId: 23, AmountTotal: 1000, AmountUsed: 0,
		StartTime: 1, EndTime: 9999999999, Status: "active",
	}).Error)
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 918, UserId: 1, Key: "free-subscription-token-key", Status: common.TokenStatusEnabled,
		ExpiredTime: -1, RemainQuota: 0, UnlimitedQuota: true,
	}).Error)
	ctx, _ := gin.CreateTestContext(httptest.NewRecorder())
	ctx.Set(common.ImageWorkerRelayContextKey, true)
	info := &relaycommon.RelayInfo{
		OriginModelName: "gpt-image-free",
		RequestId:       requestID,
		TokenId:         918,
		TokenKey:        "free-subscription-token-key",
		TokenUnlimited:  true,
		UserId:          1,
		UserSetting:     dto.UserSetting{BillingPreference: "subscription_only"},
	}
	session, apiErr := service.NewBillingSession(ctx, info, 0)
	require.Nil(t, apiErr)
	require.NotNil(t, session)
	info.Billing = session
	require.NoError(t, session.MarkDispatched())
	require.NoError(t, session.Settle(0))

	var operation model.ImageBillingOperation
	require.NoError(t, mainDB.Where("request_id = ?", requestID).First(&operation).Error)
	assert.Equal(t, "subscription", operation.FundingSource)
	assert.Equal(t, 723, operation.SubscriptionID)
	assert.Zero(t, operation.FundingReserved)
	assert.Zero(t, operation.TokenReserved)
	assert.Equal(t, "settlement", operation.Action)
	assert.Equal(t, "applied", operation.Status)
	var records int64
	require.NoError(t, mainDB.Model(&model.SubscriptionPreConsumeRecord{}).
		Where("request_id = ?", requestID).
		Count(&records).Error)
	assert.Zero(t, records)
}

func TestImageViolationFeeSettlesDurableReservationInsteadOfRefundingFirst(t *testing.T) {
	mainDB, logDB := setupImageIntegrationTestDB(t)
	requestID := "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d45"
	require.NoError(t, mainDB.Model(&model.User{}).Where("id = ?", 1).Update("quota", 1000).Error)
	require.NoError(t, mainDB.Create(&model.Token{
		Id: 915, UserId: 1, Key: "violation-fee-token-key", Status: common.TokenStatusEnabled,
		ExpiredTime: -1, RemainQuota: 500,
	}).Error)
	require.NoError(t, mainDB.Create(&model.Channel{Id: 1, Key: "unused", Name: "image-test"}).Error)
	ctx, _ := gin.CreateTestContext(httptest.NewRecorder())
	ctx.Set(common.ImageWorkerRelayContextKey, true)
	ctx.Set(common.ImageWorkerDispatchedKey, true)
	ctx.Set(common.RequestIdKey, requestID)
	info := &relaycommon.RelayInfo{
		ChannelMeta:     &relaycommon.ChannelMeta{ChannelId: 1},
		OriginModelName: "gpt-image-1",
		RequestId:       requestID,
		StartTime:       time.Now(),
		TokenId:         915,
		TokenKey:        "violation-fee-token-key",
		UserId:          1,
		UserSetting:     dto.UserSetting{BillingPreference: "wallet_only"},
		PriceData: types.PriceData{
			GroupRatioInfo: types.GroupRatioInfo{GroupRatio: 1},
		},
	}
	session, apiErr := service.NewBillingSession(ctx, info, 100)
	require.Nil(t, apiErr)
	info.Billing = session
	require.NoError(t, session.MarkDispatched())
	settings := model_setting.GetGrokSettings()
	previousEnabled := settings.ViolationDeductionEnabled
	previousAmount := settings.ViolationDeductionAmount
	settings.ViolationDeductionEnabled = true
	settings.ViolationDeductionAmount = 50 / float64(common.QuotaPerUnit)
	previousLogConsume := common.LogConsumeEnabled
	previousBatchUpdate := common.BatchUpdateEnabled
	previousRedisEnabled := common.RedisEnabled
	common.LogConsumeEnabled = true
	common.BatchUpdateEnabled = false
	common.RedisEnabled = false
	t.Cleanup(func() {
		settings.ViolationDeductionEnabled = previousEnabled
		settings.ViolationDeductionAmount = previousAmount
		common.LogConsumeEnabled = previousLogConsume
		common.BatchUpdateEnabled = previousBatchUpdate
		common.RedisEnabled = previousRedisEnabled
	})

	handled, charged := service.ChargeViolationFeeIfNeeded(
		ctx,
		info,
		types.NewError(errors.New(service.CSAMViolationMarker), types.ErrorCodeBadResponse),
	)
	assert.True(t, handled)
	assert.True(t, charged)
	var operation model.ImageBillingOperation
	require.NoError(t, mainDB.Where("request_id = ?", requestID).First(&operation).Error)
	assert.Equal(t, "settlement", operation.Action)
	assert.Equal(t, "applied", operation.Status)
	assert.Equal(t, int64(50), operation.TargetQuota)
	var user model.User
	require.NoError(t, mainDB.Select("quota").First(&user, 1).Error)
	assert.Equal(t, 950, user.Quota)
	var token model.Token
	require.NoError(t, mainDB.Select("remain_quota", "used_quota").First(&token, 915).Error)
	assert.Equal(t, 450, token.RemainQuota)
	assert.Equal(t, 50, token.UsedQuota)
	var logCount int64
	require.NoError(t, logDB.Model(&model.Log{}).
		Where("request_id = ? AND type = ? AND quota = ?", requestID, model.LogTypeConsume, 50).
		Count(&logCount).Error)
	assert.Equal(t, int64(1), logCount)
}

func TestImageSSOTwoStageTicketIsSingleUse(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	user := createActiveImageUser(t, mainDB, 105)
	client := setupImageIntegrationRedis(t)

	router := gin.New()
	router.Use(sessions.Sessions("session", cookie.NewStore([]byte(strings.Repeat("s", 32)))))
	router.GET("/login", func(c *gin.Context) {
		session := sessions.Default(c)
		session.Set("id", user.Id)
		require.NoError(t, session.Save())
		c.Status(http.StatusNoContent)
	})
	router.GET("/api/image-sso/authorize", func(c *gin.Context) {
		c.Set(middleware.ImageUserContextKey, user)
		ImageSSOAuthorize(c)
	})
	router.GET("/session-binding-reference", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"binding_reference": sessions.Default(c).Get(imageSessionBindingReferenceKey)})
	})

	loginRecorder := httptest.NewRecorder()
	router.ServeHTTP(loginRecorder, httptest.NewRequest(http.MethodGet, "/login", nil))
	require.Equal(t, http.StatusNoContent, loginRecorder.Code)

	initialRecorder := httptest.NewRecorder()
	initialRequest := httptest.NewRequest(http.MethodGet, "/api/image-sso/authorize", nil)
	initialRequest.AddCookie(imageIntegrationSessionCookie(t, loginRecorder))
	router.ServeHTTP(initialRecorder, initialRequest)
	require.Equal(t, http.StatusFound, initialRecorder.Code)
	assert.Contains(t, initialRecorder.Header().Get("Cache-Control"), "no-store")
	assert.Equal(t, "no-referrer", initialRecorder.Header().Get("Referrer-Policy"))
	startURL, err := url.Parse(initialRecorder.Header().Get("Location"))
	require.NoError(t, err)
	requestValue := startURL.Query().Get("request")
	require.True(t, imageOpaquePattern.MatchString(requestValue))
	ttl, err := client.TTL(context.Background(), imageRedisKey("image-sso:init:", requestValue)).Result()
	require.NoError(t, err)
	assert.Greater(t, ttl, 50*time.Second)
	assert.LessOrEqual(t, ttl, imageSSOTTL)

	bindingRecorder := httptest.NewRecorder()
	bindingRequest := httptest.NewRequest(http.MethodGet, "/session-binding-reference", nil)
	bindingRequest.AddCookie(imageIntegrationSessionCookie(t, initialRecorder))
	router.ServeHTTP(bindingRecorder, bindingRequest)
	require.Equal(t, http.StatusOK, bindingRecorder.Code)
	var bindingResponse struct {
		Reference string `json:"binding_reference"`
	}
	require.NoError(t, common.Unmarshal(bindingRecorder.Body.Bytes(), &bindingResponse))
	require.True(t, validImageSessionBindingReference(bindingResponse.Reference))
	bindingKey := imageSessionBindingRedisKeyFromReference(bindingResponse.Reference)
	binding := client.HGet(context.Background(), bindingKey, "session_binding").Val()
	require.True(t, validImageSessionBinding(binding))
	assert.Equal(t, imageSessionBindingReference(binding), bindingResponse.Reference)
	assert.Equal(t, strconv.Itoa(user.Id), client.HGet(context.Background(), bindingKey, "user_id").Val())
	bindingTTL, err := client.TTL(context.Background(), bindingKey).Result()
	require.NoError(t, err)
	assert.Greater(t, bindingTTL, 8*time.Hour+50*time.Minute)
	assert.LessOrEqual(t, bindingTTL, imageSessionBindingTTL)

	state := strings.Repeat("s", 43)
	stateDigest := sha256.Sum256([]byte(state))
	prepareContext, prepareRecorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/sso/prepare", imagePrepareRequest{
		Request: requestValue, State: state, StateHash: fmt.Sprintf("%x", stateDigest),
	})
	ImageSSOPrepare(prepareContext)
	require.Equal(t, http.StatusOK, prepareRecorder.Code)
	assert.Contains(t, prepareRecorder.Body.String(), url.QueryEscape(state))

	secondRecorder := httptest.NewRecorder()
	secondRequest := httptest.NewRequest(http.MethodGet, "/api/image-sso/authorize?request="+url.QueryEscape(requestValue)+"&state="+url.QueryEscape(state), nil)
	secondRequest.AddCookie(imageIntegrationSessionCookie(t, initialRecorder))
	router.ServeHTTP(secondRecorder, secondRequest)
	require.Equal(t, http.StatusFound, secondRecorder.Code)
	callbackURL, err := url.Parse(secondRecorder.Header().Get("Location"))
	require.NoError(t, err)
	ticket := callbackURL.Query().Get("ticket")
	require.True(t, validImageSessionBinding(ticket))
	assert.NotEqual(t, binding, ticket)
	assert.NotContains(t, secondRecorder.Header().Get("Location"), binding)
	assert.NotContains(t, secondRecorder.Header().Get("Location"), bindingResponse.Reference)
	ticketKey := imageRedisKey("image-sso:ticket:", ticket)
	assert.Equal(t, binding, client.HGet(context.Background(), ticketKey, "session_binding").Val())
	for _, key := range client.Keys(context.Background(), "*").Val() {
		assert.NotContains(t, key, binding)
		assert.NotContains(t, key, ticket)
	}

	wrongState := strings.Repeat("w", 43)
	wrongContext, wrongRecorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/sso/exchange", imageExchangeRequest{
		State: wrongState, Ticket: ticket,
	})
	ImageSSOExchange(wrongContext)
	require.Equal(t, http.StatusUnauthorized, wrongRecorder.Code)
	assert.Equal(t, binding, client.HGet(context.Background(), ticketKey, "session_binding").Val())

	exchangePayload := imageExchangeRequest{State: state, Ticket: ticket}
	exchangeContext, exchangeRecorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/sso/exchange", exchangePayload)
	ImageSSOExchange(exchangeContext)
	require.Equal(t, http.StatusOK, exchangeRecorder.Code)
	assert.Contains(t, exchangeRecorder.Body.String(), user.Username)
	var exchangeResponse struct {
		SessionBinding string `json:"session_binding"`
	}
	require.NoError(t, common.Unmarshal(exchangeRecorder.Body.Bytes(), &exchangeResponse))
	assert.Equal(t, binding, exchangeResponse.SessionBinding)
	assert.Zero(t, client.Exists(context.Background(), ticketKey).Val())

	replayContext, replayRecorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/sso/exchange", exchangePayload)
	ImageSSOExchange(replayContext)
	require.Equal(t, http.StatusUnauthorized, replayRecorder.Code)
}

func TestImageVerifyUserRequiresAndSlidesSessionBinding(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	user := createActiveImageUser(t, mainDB, 108)
	client := setupImageIntegrationRedis(t)
	binding, err := randomImageOpaque()
	require.NoError(t, err)
	bindingKey := imageSessionBindingRedisKey(binding)
	registered, err := registerImageSessionBinding(context.Background(), binding, user.Id)
	require.NoError(t, err)
	require.Equal(t, int64(1), registered)
	require.True(t, client.Expire(context.Background(), bindingKey, time.Hour).Val())

	for name, payload := range map[string]interface{}{
		"missing":   map[string]interface{}{"user_id": user.Id},
		"malformed": imageVerifyUserRequest{UserID: user.Id, SessionBinding: strings.Repeat("x", 42)},
		"mismatch":  imageVerifyUserRequest{UserID: user.Id + 1, SessionBinding: binding},
	} {
		t.Run(name, func(t *testing.T) {
			ctx, recorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/users/verify", payload)
			ImageVerifyUser(ctx)
			require.Equal(t, http.StatusForbidden, recorder.Code)
		})
	}

	ctx, recorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/users/verify", imageVerifyUserRequest{
		UserID: user.Id, SessionBinding: binding,
	})
	ImageVerifyUser(ctx)
	require.Equal(t, http.StatusOK, recorder.Code)
	assert.JSONEq(t, fmt.Sprintf(`{"active":true,"user":{"id":%d,"role":1,"status":1,"username":%q}}`, user.Id, user.Username), recorder.Body.String())
	ttl, err := client.TTL(context.Background(), bindingKey).Result()
	require.NoError(t, err)
	assert.Greater(t, ttl, 8*time.Hour+50*time.Minute)
	assert.LessOrEqual(t, ttl, imageSessionBindingTTL)

	require.NoError(t, mainDB.Model(&model.User{}).Where("id = ?", user.Id).Update("status", common.UserStatusDisabled).Error)
	disabledContext, disabledRecorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/users/verify", imageVerifyUserRequest{
		UserID: user.Id, SessionBinding: binding,
	})
	ImageVerifyUser(disabledContext)
	require.Equal(t, http.StatusOK, disabledRecorder.Code)
	assert.JSONEq(t, `{"active":false}`, disabledRecorder.Body.String())

	missingUserID := user.Id + 1000
	require.NoError(t, client.HSet(context.Background(), bindingKey, "user_id", strconv.Itoa(missingUserID)).Err())
	missingUserContext, missingUserRecorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/users/verify", imageVerifyUserRequest{
		UserID: missingUserID, SessionBinding: binding,
	})
	ImageVerifyUser(missingUserContext)
	require.Equal(t, http.StatusOK, missingUserRecorder.Code)
	assert.JSONEq(t, `{"active":false}`, missingUserRecorder.Body.String())
}

func TestImageVerifyUserReturnsUnavailableOnRedisFailure(t *testing.T) {
	setupImageIntegrationTestDB(t)
	client := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1"})
	require.NoError(t, client.Close())
	previousRDB := common.RDB
	previousRedisEnabled := common.RedisEnabled
	common.RDB = client
	common.RedisEnabled = true
	t.Cleanup(func() {
		common.RDB = previousRDB
		common.RedisEnabled = previousRedisEnabled
	})
	binding, err := randomImageOpaque()
	require.NoError(t, err)
	ctx, recorder := imageJSONRequest(t, http.MethodPost, "/api/image-internal/v1/users/verify", imageVerifyUserRequest{
		UserID: 1, SessionBinding: binding,
	})

	ImageVerifyUser(ctx)

	require.Equal(t, http.StatusServiceUnavailable, recorder.Code)
}

func TestNewAPIAndImageLogoutRevokeBindingWithoutDependingOnRedis(t *testing.T) {
	setupImageIntegrationTestDB(t)
	client := setupImageIntegrationRedis(t)

	for _, testCase := range []struct {
		name       string
		path       string
		wantStatus int
	}{
		{name: "New API logout", path: "/api/user/logout", wantStatus: http.StatusOK},
		{name: "image logout", path: "/api/image-sso/logout", wantStatus: http.StatusFound},
		{name: "image logout with rejected query", path: "/api/image-sso/logout?return_to=https://attacker.example", wantStatus: http.StatusBadRequest},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			require.NoError(t, client.FlushDB(context.Background()).Err())
			binding, err := randomImageOpaque()
			require.NoError(t, err)
			bindingKey := imageSessionBindingRedisKey(binding)
			registered, err := registerImageSessionBinding(context.Background(), binding, 1)
			require.NoError(t, err)
			require.Equal(t, int64(1), registered)
			bindingReference := imageSessionBindingReference(binding)

			router := gin.New()
			router.Use(sessions.Sessions("session", cookie.NewStore([]byte(strings.Repeat("s", 32)))))
			router.GET("/login", func(c *gin.Context) {
				session := sessions.Default(c)
				session.Set("id", 1)
				session.Set(imageSessionBindingReferenceKey, bindingReference)
				require.NoError(t, session.Save())
				c.Status(http.StatusNoContent)
			})
			router.GET("/api/user/logout", Logout)
			router.GET("/api/image-sso/logout", ImageSSOLogout)
			router.GET("/session", func(c *gin.Context) {
				c.JSON(http.StatusOK, gin.H{"id": sessions.Default(c).Get("id")})
			})

			loginRecorder := httptest.NewRecorder()
			router.ServeHTTP(loginRecorder, httptest.NewRequest(http.MethodGet, "/login", nil))
			logoutRequest := httptest.NewRequest(http.MethodGet, testCase.path, nil)
			logoutRequest.AddCookie(imageIntegrationSessionCookie(t, loginRecorder))
			logoutRecorder := httptest.NewRecorder()
			router.ServeHTTP(logoutRecorder, logoutRequest)
			require.Equal(t, testCase.wantStatus, logoutRecorder.Code)
			assert.Zero(t, client.Exists(context.Background(), bindingKey).Val())

			sessionRequest := httptest.NewRequest(http.MethodGet, "/session", nil)
			sessionRequest.AddCookie(imageIntegrationSessionCookie(t, logoutRecorder))
			sessionRecorder := httptest.NewRecorder()
			router.ServeHTTP(sessionRecorder, sessionRequest)
			assert.JSONEq(t, `{"id":null}`, sessionRecorder.Body.String())
		})
	}

	t.Run("Redis failure still clears sessions", func(t *testing.T) {
		closedClient := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1"})
		require.NoError(t, closedClient.Close())
		common.RDB = closedClient
		common.RedisEnabled = true

		for _, testCase := range []struct {
			name       string
			path       string
			wantStatus int
		}{
			{name: "New API logout", path: "/api/user/logout", wantStatus: http.StatusOK},
			{name: "image logout", path: "/api/image-sso/logout", wantStatus: http.StatusFound},
		} {
			t.Run(testCase.name, func(t *testing.T) {
				binding, err := randomImageOpaque()
				require.NoError(t, err)
				bindingReference := imageSessionBindingReference(binding)
				router := gin.New()
				router.Use(sessions.Sessions("session", cookie.NewStore([]byte(strings.Repeat("s", 32)))))
				router.GET("/login", func(c *gin.Context) {
					session := sessions.Default(c)
					session.Set("id", 1)
					session.Set(imageSessionBindingReferenceKey, bindingReference)
					require.NoError(t, session.Save())
					c.Status(http.StatusNoContent)
				})
				router.GET("/api/user/logout", Logout)
				router.GET("/api/image-sso/logout", ImageSSOLogout)
				router.GET("/session", func(c *gin.Context) {
					c.JSON(http.StatusOK, gin.H{"id": sessions.Default(c).Get("id")})
				})

				loginRecorder := httptest.NewRecorder()
				router.ServeHTTP(loginRecorder, httptest.NewRequest(http.MethodGet, "/login", nil))
				logoutRequest := httptest.NewRequest(http.MethodGet, testCase.path, nil)
				logoutRequest.AddCookie(imageIntegrationSessionCookie(t, loginRecorder))
				logoutRecorder := httptest.NewRecorder()
				router.ServeHTTP(logoutRecorder, logoutRequest)
				require.Equal(t, testCase.wantStatus, logoutRecorder.Code)
				if testCase.path == "/api/user/logout" {
					assert.JSONEq(t, `{"message":"","success":true}`, logoutRecorder.Body.String())
				}

				sessionRequest := httptest.NewRequest(http.MethodGet, "/session", nil)
				sessionRequest.AddCookie(imageIntegrationSessionCookie(t, logoutRecorder))
				sessionRecorder := httptest.NewRecorder()
				router.ServeHTTP(sessionRecorder, sessionRequest)
				assert.JSONEq(t, `{"id":null}`, sessionRecorder.Body.String())
			})
		}
	})
}
