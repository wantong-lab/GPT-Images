package controller

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"

	"github.com/gin-contrib/sessions"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const (
	imageSSOTTL                     = 60 * time.Second
	imageSessionBindingTTL          = 9 * time.Hour
	imageSessionBindingReferenceKey = "image_session_binding_ref"
	imageRedisTimeout               = 2 * time.Second
	imageRequestBodyLimit           = 64 * 1024
	imageTokenListLimit             = 10000
	imageBillingNotFound            = "not_found"
	imageBillingSettled             = "settled"
)

var (
	imageOpaquePattern              = regexp.MustCompile(`^[A-Za-z0-9_-]{43,256}$`)
	imageStateHashPattern           = regexp.MustCompile(`^[a-f0-9]{64}$`)
	imageRequestIDPattern           = regexp.MustCompile(`^[A-Za-z0-9._:-]{8,64}$`)
	registerImageWorkerRelayBinding = middleware.RegisterImageWorkerRelayBinding
	loadImageWorkerBillingOutbox    = middleware.LoadImageWorkerBilling
)

const imageCreateRecordScript = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return 0
end
redis.call('HSET', KEYS[1], 'user_id', ARGV[1], 'state_hash', ARGV[2])
if ARGV[3] ~= '' then
  redis.call('HSET', KEYS[1], 'session_binding', ARGV[3])
end
redis.call('EXPIRE', KEYS[1], ARGV[4])
return 1
`

const imageBindStateScript = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  return 0
end
local current = redis.call('HGET', KEYS[1], 'state_hash')
if current and current ~= '' and current ~= ARGV[1] then
  return -1
end
redis.call('HSET', KEYS[1], 'state_hash', ARGV[1])
return 1
`

const imageConsumeInitScript = `
local user_id = redis.call('HGET', KEYS[1], 'user_id')
local state_hash = redis.call('HGET', KEYS[1], 'state_hash')
if not user_id or not state_hash or state_hash == '' then
  return 0
end
if user_id ~= ARGV[1] or state_hash ~= ARGV[2] then
  return -1
end
redis.call('DEL', KEYS[1])
return 1
`

const imageConsumeTicketScript = `
local user_id = redis.call('HGET', KEYS[1], 'user_id')
local state_hash = redis.call('HGET', KEYS[1], 'state_hash')
local session_binding = redis.call('HGET', KEYS[1], 'session_binding')
if not user_id or not state_hash or not session_binding or session_binding == '' then
  return {}
end
if state_hash ~= ARGV[1] then
  return {'mismatch'}
end
redis.call('DEL', KEYS[1])
return {user_id, state_hash, session_binding}
`

const imageRegisterSessionBindingScript = `
local current_user_id = redis.call('HGET', KEYS[1], 'user_id')
local current_binding = redis.call('HGET', KEYS[1], 'session_binding')
if current_user_id or current_binding then
  if current_user_id ~= ARGV[1] or current_binding ~= ARGV[2] then
    return -1
  end
end
redis.call('HSET', KEYS[1], 'user_id', ARGV[1], 'session_binding', ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[3])
return 1
`

const imageResolveSessionBindingScript = `
local user_id = redis.call('HGET', KEYS[1], 'user_id')
local session_binding = redis.call('HGET', KEYS[1], 'session_binding')
if not user_id and not session_binding then
  return {'missing'}
end
if not user_id or not session_binding or user_id ~= ARGV[1] then
  return {'mismatch'}
end
redis.call('EXPIRE', KEYS[1], ARGV[2])
return {'ok', session_binding}
`

const imageCheckSessionBindingScript = `
local current_user_id = redis.call('HGET', KEYS[1], 'user_id')
local current_binding = redis.call('HGET', KEYS[1], 'session_binding')
if not current_user_id or not current_binding or current_user_id ~= ARGV[1] or current_binding ~= ARGV[2] then
  return 0
end
return 1
`

const imageRenewSessionBindingScript = `
local current_user_id = redis.call('HGET', KEYS[1], 'user_id')
local current_binding = redis.call('HGET', KEYS[1], 'session_binding')
if not current_user_id or not current_binding or current_user_id ~= ARGV[1] or current_binding ~= ARGV[2] then
  return 0
end
redis.call('EXPIRE', KEYS[1], ARGV[3])
return 1
`

const imageDeleteSessionBindingScript = `
local current_binding = redis.call('HGET', KEYS[1], 'session_binding')
if current_binding and ARGV[1] ~= '' and current_binding ~= ARGV[1] then
  return -1
end
redis.call('DEL', KEYS[1])
return 1
`

type imageIntegrationSettings struct {
	ImageGenerationEnabled   bool   `json:"image_generation_enabled"`
	ImageGenerationPublicURL string `json:"image_generation_public_url"`
}

type imagePrepareRequest struct {
	Request   string `json:"request"`
	State     string `json:"state"`
	StateHash string `json:"state_hash"`
}

type imageExchangeRequest struct {
	State  string `json:"state"`
	Ticket string `json:"ticket"`
}

type imageUserRequest struct {
	UserID int `json:"user_id"`
}

type imageVerifyUserRequest struct {
	SessionBinding string `json:"session_binding"`
	UserID         int    `json:"user_id"`
}

type imageTokenRequest struct {
	TokenID int `json:"token_id"`
	UserID  int `json:"user_id"`
}

type imageTokenKeyRequest struct {
	AttemptID string `json:"attempt_id"`
	JobID     string `json:"job_id"`
	RequestID string `json:"request_id"`
	TokenID   int    `json:"token_id"`
	UserID    int    `json:"user_id"`
}

type imageLogLookupRequest struct {
	RequestID string `json:"request_id"`
	TokenID   int    `json:"token_id"`
	UserID    int    `json:"user_id"`
}

type imageUserResponse struct {
	ID       int    `json:"id"`
	Role     int    `json:"role"`
	Status   int    `json:"status"`
	Username string `json:"username"`
}

type imageTokenMetadata struct {
	ExpiresAt      *int64 `json:"expires_at"`
	ID             int    `json:"id"`
	MaskedKey      string `json:"masked_key"`
	Name           string `json:"name"`
	RemainingQuota int    `json:"remaining_quota"`
	Status         string `json:"status"`
	UnlimitedQuota bool   `json:"unlimited_quota"`
}

func GetImageIntegrationSettings(c *gin.Context) {
	getImageIntegrationProtocolSettings(c)
}

func UpdateImageIntegrationSettings(c *gin.Context) {
	updateImageIntegrationProtocolSettings(c)
}

// ImageSSOLogout clears the New API session before sending the browser through
// the fixed Svelte logout endpoint. The target is always loaded from the
// server-side image integration setting; no return URL is accepted from the
// browser.
func ImageSSOLogout(c *gin.Context) {
	setImageRedirectHeaders(c)
	c.Header("Clear-Site-Data", `"storage"`)
	session := sessions.Default(c)
	bindingReference, _ := session.Get(imageSessionBindingReferenceKey).(string)
	session.Clear()
	saveErr := session.Save()
	revokeImageSessionBindingReference(c.Request.Context(), bindingReference)
	if saveErr != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if c.Request.URL.RawQuery != "" {
		imageControllerError(c, http.StatusBadRequest)
		return
	}

	common.OptionMapRWMutex.RLock()
	publicURLValue := common.OptionMap["ImageGenerationPublicUrl"]
	common.OptionMapRWMutex.RUnlock()
	if publicURL, err := validateImagePublicOrigin(publicURLValue); err == nil {
		target, _ := url.Parse(publicURL + "/auth/logout/complete")
		c.Redirect(http.StatusFound, target.String())
		return
	}
	c.Redirect(http.StatusFound, "/login")
}

func ImageSSOAuthorize(c *gin.Context) {
	setImageRedirectHeaders(c)
	value, exists := c.Get(middleware.ImageUserContextKey)
	user, ok := value.(*model.User)
	if !exists || !ok || user == nil {
		imageControllerError(c, http.StatusForbidden)
		return
	}
	settings, _, err := loadImageIntegrationSettings()
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if !settings.ImageGenerationEnabled {
		imageControllerError(c, http.StatusNotFound)
		return
	}
	integrationReady, modelReady := model.ImageIntegrationSidebarReadiness(common.GetTimestamp())
	if !integrationReady || (user.Role == common.RoleCommonUser && !modelReady) {
		imageControllerError(c, http.StatusNotFound)
		return
	}
	publicURL, err := validateImagePublicOrigin(settings.ImageGenerationPublicURL)
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if !imageRedisAvailable() {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	binding, err := ensureImageSessionBinding(c, user.Id)
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}

	query := c.Request.URL.Query()
	if len(query) == 0 {
		requestValue, err := createImageSSORecord(c, "image-sso:init:", user.Id, "")
		if err != nil {
			imageControllerError(c, http.StatusServiceUnavailable)
			return
		}
		target, _ := url.Parse(publicURL + "/auth/start")
		values := target.Query()
		values.Set("request", requestValue)
		target.RawQuery = values.Encode()
		c.Redirect(http.StatusFound, target.String())
		return
	}
	if len(query) != 2 || len(query["request"]) != 1 || len(query["state"]) != 1 {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	requestValue := query.Get("request")
	state := query.Get("state")
	if !imageOpaquePattern.MatchString(requestValue) || !imageOpaquePattern.MatchString(state) {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	stateDigest := sha256.Sum256([]byte(state))
	ctx, cancel := context.WithTimeout(c.Request.Context(), imageRedisTimeout)
	consumed, err := common.RDB.Eval(
		ctx,
		imageConsumeInitScript,
		[]string{imageRedisKey("image-sso:init:", requestValue)},
		strconv.Itoa(user.Id),
		hex.EncodeToString(stateDigest[:]),
	).Int64()
	cancel()
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if consumed != 1 {
		imageControllerError(c, http.StatusUnauthorized)
		return
	}
	liveUser, err := model.GetImageIntegrationUser(user.Id)
	if errors.Is(err, gorm.ErrRecordNotFound) || (err == nil && !imageUserActive(liveUser)) {
		imageControllerError(c, http.StatusForbidden)
		return
	}
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	ticket, err := createImageSSOTicket(c, liveUser.Id, hex.EncodeToString(stateDigest[:]), binding)
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	target, _ := url.Parse(publicURL + "/auth/callback")
	values := target.Query()
	values.Set("state", state)
	values.Set("ticket", ticket)
	target.RawQuery = values.Encode()
	c.Redirect(http.StatusFound, target.String())
}

func ImageSSOPrepare(c *gin.Context) {
	var request imagePrepareRequest
	if err := decodeImageJSON(c, &request, "request", "state", "state_hash"); err != nil ||
		!imageOpaquePattern.MatchString(request.Request) ||
		!imageOpaquePattern.MatchString(request.State) ||
		!imageStateHashPattern.MatchString(request.StateHash) {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	stateDigest := sha256.Sum256([]byte(request.State))
	providedHash, _ := hex.DecodeString(request.StateHash)
	if !hmac.Equal(stateDigest[:], providedHash) {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	newAPIURL, err := imageNewAPIPublicOrigin()
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}

	ctx, cancel := context.WithTimeout(c.Request.Context(), imageRedisTimeout)
	bound, err := common.RDB.Eval(
		ctx,
		imageBindStateScript,
		[]string{imageRedisKey("image-sso:init:", request.Request)},
		request.StateHash,
	).Int64()
	cancel()
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if bound != 1 {
		imageControllerError(c, http.StatusUnauthorized)
		return
	}

	target, _ := url.Parse(newAPIURL + "/api/image-sso/authorize")
	values := target.Query()
	values.Set("request", request.Request)
	values.Set("state", request.State)
	target.RawQuery = values.Encode()
	c.JSON(http.StatusOK, gin.H{"authorize_url": target.String()})
}

func ImageSSOExchange(c *gin.Context) {
	var request imageExchangeRequest
	if err := decodeImageJSON(c, &request, "state", "ticket"); err != nil ||
		!imageOpaquePattern.MatchString(request.Ticket) ||
		!imageOpaquePattern.MatchString(request.State) {
		imageControllerError(c, http.StatusUnauthorized)
		return
	}
	stateDigest := sha256.Sum256([]byte(request.State))
	ctx, cancel := context.WithTimeout(c.Request.Context(), imageRedisTimeout)
	values, err := common.RDB.Eval(
		ctx,
		imageConsumeTicketScript,
		[]string{imageRedisKey("image-sso:ticket:", request.Ticket)},
		hex.EncodeToString(stateDigest[:]),
	).StringSlice()
	cancel()
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if len(values) != 3 {
		imageControllerError(c, http.StatusUnauthorized)
		return
	}
	binding := values[2]
	if !validImageSessionBinding(binding) {
		imageControllerError(c, http.StatusUnauthorized)
		return
	}
	userID, err := strconv.Atoi(values[0])
	storedHash, decodeErr := hex.DecodeString(values[1])
	if err != nil || decodeErr != nil || !hmac.Equal(stateDigest[:], storedHash) {
		imageControllerError(c, http.StatusUnauthorized)
		return
	}
	user, err := model.GetImageIntegrationUser(userID)
	if errors.Is(err, gorm.ErrRecordNotFound) || (err == nil && !imageUserActive(user)) {
		imageControllerError(c, http.StatusUnauthorized)
		return
	}
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	bound, err := renewImageSessionBinding(c.Request.Context(), binding, userID)
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if !bound {
		imageControllerError(c, http.StatusUnauthorized)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"issued_at":       time.Now().UTC().Format(time.RFC3339),
		"session_binding": binding,
		"user":            imageUserDTO(user),
	})
}

func ImageVerifyUser(c *gin.Context) {
	var request imageVerifyUserRequest
	if err := decodeImageJSON(c, &request, "session_binding", "user_id"); err != nil || request.UserID <= 0 {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	if !validImageSessionBinding(request.SessionBinding) {
		imageControllerError(c, http.StatusForbidden)
		return
	}
	bound, err := checkImageSessionBinding(c.Request.Context(), request.SessionBinding, request.UserID)
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if !bound {
		imageControllerError(c, http.StatusForbidden)
		return
	}
	user, err := model.GetImageIntegrationUser(request.UserID)
	if errors.Is(err, gorm.ErrRecordNotFound) || (err == nil && !imageUserActive(user)) {
		c.JSON(http.StatusOK, gin.H{"active": false})
		return
	}
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	bound, err = renewImageSessionBinding(c.Request.Context(), request.SessionBinding, request.UserID)
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if !bound {
		imageControllerError(c, http.StatusForbidden)
		return
	}
	c.JSON(http.StatusOK, gin.H{"active": true, "user": imageUserDTO(user)})
}

func ImageListTokens(c *gin.Context) {
	var request imageUserRequest
	if err := decodeImageJSON(c, &request, "user_id"); err != nil || request.UserID <= 0 {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	user, err := model.GetImageIntegrationUser(request.UserID)
	if errors.Is(err, gorm.ErrRecordNotFound) || (err == nil && !imageUserActive(user)) {
		imageControllerError(c, http.StatusForbidden)
		return
	}
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	maxTokens := operation_setting.GetMaxUserTokens()
	if maxTokens <= 0 || maxTokens > imageTokenListLimit {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	tokens, err := model.ListImageIntegrationTokenMetadata(user.Id, maxTokens+1)
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if len(tokens) > maxTokens {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	now := common.GetTimestamp()
	items := make([]imageTokenMetadata, 0, len(tokens))
	for i := range tokens {
		token := &tokens[i]
		var expiresAt *int64
		if token.ExpiredTime != -1 {
			value := token.ExpiredTime
			expiresAt = &value
		}
		items = append(items, imageTokenMetadata{
			ExpiresAt:      expiresAt,
			ID:             token.ID,
			MaskedKey:      "sk-" + maskImageTokenParts(token.KeyPrefix, token.KeySuffix, token.KeyLength),
			Name:           token.Name,
			RemainingQuota: maxImageInt(0, token.RemainQuota),
			Status:         token.EffectiveStatus(now),
			UnlimitedQuota: token.UnlimitedQuota,
		})
	}
	c.JSON(http.StatusOK, gin.H{"tokens": items})
}

func maskImageTokenParts(prefix string, suffix string, length int) string {
	if length <= 0 {
		return ""
	}
	if length <= 4 {
		return strings.Repeat("*", length)
	}
	if length <= 8 {
		start := maxImageInt(0, len(suffix)-minImageInt(2, len(suffix)))
		return prefix[:minImageInt(2, len(prefix))] + "****" + suffix[start:]
	}
	return prefix + "**********" + suffix
}

func minImageInt(a int, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxImageInt(a int, b int) int {
	if a > b {
		return a
	}
	return b
}

func ImageListTokenModels(c *gin.Context) {
	var request imageTokenRequest
	if err := decodeImageJSON(c, &request, "token_id", "user_id"); err != nil || request.UserID <= 0 || request.TokenID <= 0 {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	user, token, status := loadUsableImageTokenMetadata(request.UserID, request.TokenID)
	if status != 0 {
		imageControllerError(c, status)
		return
	}
	if !imageTokenGroupAllowed(user, token) {
		imageControllerError(c, http.StatusForbidden)
		return
	}
	c.Set("id", user.Id)
	common.SetContextKey(c, constant.ContextKeyUserGroup, user.Group)
	common.SetContextKey(c, constant.ContextKeyTokenGroup, token.Group)
	common.SetContextKey(c, constant.ContextKeyTokenModelLimitEnabled, token.ModelLimitsEnabled)
	common.SetContextKey(c, constant.ContextKeyTokenModelLimit, token.GetModelLimitsMap())
	models, _, err := resolveAccessibleModelNames(c, true)
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	sort.Strings(models)
	c.JSON(http.StatusOK, gin.H{"models": models})
}

func ImageGetTokenKey(c *gin.Context) {
	if c.GetString(middleware.ImageServiceContextKey) != "worker" {
		imageControllerError(c, http.StatusUnauthorized)
		return
	}
	var request imageTokenKeyRequest
	binding := middleware.ImageWorkerRelayBinding{}
	if err := decodeImageJSON(c, &request, "attempt_id", "job_id", "request_id", "token_id", "user_id"); err != nil {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	binding = middleware.ImageWorkerRelayBinding{
		AttemptID: request.AttemptID,
		JobID:     request.JobID,
		RequestID: request.RequestID,
		TokenID:   request.TokenID,
		UserID:    request.UserID,
	}
	if !middleware.IsValidImageWorkerRelayBinding(binding) {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	user, token, status := loadUsableImageTokenMetadata(request.UserID, request.TokenID)
	if status != 0 {
		imageControllerError(c, status)
		return
	}
	if !imageTokenGroupAllowed(user, token) {
		imageControllerError(c, http.StatusForbidden)
		return
	}
	if !imageTokenIPAllowed(c, token) {
		imageControllerCodeError(c, http.StatusForbidden, "token_ip_not_allowed")
		return
	}
	rawKey, err := model.GetImageIntegrationTokenKey(user.Id, token.Id, common.GetTimestamp())
	if errors.Is(err, gorm.ErrRecordNotFound) {
		imageControllerError(c, http.StatusForbidden)
		return
	}
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if rawKey == "" {
		imageControllerError(c, http.StatusInternalServerError)
		return
	}
	requestID := c.GetString(common.RequestIdKey)
	if requestID == "" {
		requestID = common.NewRequestId()
		c.Set(common.RequestIdKey, requestID)
		c.Header(common.RequestIdKey, requestID)
	}
	if err := model.RecordImageTokenKeyAccess(
		user.Id,
		token.Id,
		request.JobID,
		request.AttemptID,
		request.RequestID,
		requestID,
		"worker",
	); err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	user, token, status = loadUsableImageTokenMetadata(request.UserID, request.TokenID)
	if status != 0 {
		imageControllerError(c, status)
		return
	}
	if !imageTokenGroupAllowed(user, token) {
		imageControllerError(c, http.StatusForbidden)
		return
	}
	if !imageTokenIPAllowed(c, token) {
		imageControllerCodeError(c, http.StatusForbidden, "token_ip_not_allowed")
		return
	}
	registered, err := registerImageWorkerRelayBinding(c.Request.Context(), binding)
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if !registered {
		imageControllerError(c, http.StatusConflict)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{
		"key":        "sk-" + rawKey,
		"request_id": request.RequestID,
		"token_id":   token.Id,
	})
}

func ImageLookupLogs(c *gin.Context) {
	var request imageLogLookupRequest
	if err := decodeImageJSON(c, &request, "request_id", "token_id", "user_id"); err != nil ||
		request.UserID <= 0 || request.TokenID <= 0 || !imageRequestIDPattern.MatchString(request.RequestID) {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	if !common.LogConsumeEnabled {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if _, err := model.RecoverImageBillingOperation(request.RequestID, request.UserID, request.TokenID); err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	summary, err := model.LookupImageBilling(request.RequestID, request.UserID, request.TokenID)
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if !summary.Found {
		recovered, found, recoverErr := loadImageWorkerBillingOutbox(
			c.Request.Context(),
			request.RequestID,
			request.UserID,
			request.TokenID,
		)
		if recoverErr != nil {
			imageControllerError(c, http.StatusServiceUnavailable)
			return
		}
		if found {
			if err := model.RecordImageBillingCompletion(
				request.RequestID,
				request.UserID,
				request.TokenID,
				recovered,
			); err != nil {
				imageControllerError(c, http.StatusServiceUnavailable)
				return
			}
			summary, err = model.LookupImageBilling(request.RequestID, request.UserID, request.TokenID)
			if err != nil || !summary.Found {
				imageControllerError(c, http.StatusServiceUnavailable)
				return
			}
		}
	}
	status := imageBillingNotFound
	if summary.Found {
		status = imageBillingSettled
	}
	var requestedAt *string
	if value := model.ImageBillingTime(summary.CreatedAt); value != nil {
		formatted := value.Format(time.RFC3339)
		requestedAt = &formatted
	}
	c.JSON(http.StatusOK, gin.H{
		"consume_quota": summary.ConsumeQuota,
		"model":         emptyStringToNil(summary.ModelName),
		"net_quota":     summary.NetQuota,
		"refund_quota":  summary.RefundQuota,
		"request_id":    request.RequestID,
		"requested_at":  requestedAt,
		"status":        status,
	})
}

func loadImageIntegrationSettings() (imageIntegrationSettings, map[string]interface{}, error) {
	common.OptionMapRWMutex.RLock()
	sidebarRaw := common.OptionMap["SidebarModulesAdmin"]
	publicURL := common.OptionMap["ImageGenerationPublicUrl"]
	common.OptionMapRWMutex.RUnlock()

	sidebar := make(map[string]interface{})
	if strings.TrimSpace(sidebarRaw) != "" {
		if err := common.UnmarshalJsonStr(sidebarRaw, &sidebar); err != nil {
			return imageIntegrationSettings{}, nil, err
		}
	}
	if sidebar == nil {
		sidebar = make(map[string]interface{})
	}
	enabled := false
	if chatValue, exists := sidebar["chat"]; exists {
		chat, ok := chatValue.(map[string]interface{})
		if !ok {
			return imageIntegrationSettings{}, nil, errors.New("invalid sidebar chat configuration")
		}
		if enabledValue, exists := chat["image_generation"]; exists {
			var valid bool
			enabled, valid = enabledValue.(bool)
			if !valid {
				return imageIntegrationSettings{}, nil, errors.New("invalid image generation module configuration")
			}
		}
	}
	return imageIntegrationSettings{
		ImageGenerationEnabled:   enabled,
		ImageGenerationPublicURL: publicURL,
	}, sidebar, nil
}

func validateImagePublicOrigin(raw string) (string, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.Hostname() == "" ||
		parsed.User != nil || parsed.Opaque != "" || (parsed.Path != "" && parsed.Path != "/") ||
		parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" {
		return "", errors.New("invalid public origin")
	}
	return "https://" + parsed.Host, nil
}

func imageNewAPIPublicOrigin() (string, error) {
	common.OptionMapRWMutex.RLock()
	serverAddress := common.OptionMap["ServerAddress"]
	common.OptionMapRWMutex.RUnlock()
	return validateImagePublicOrigin(serverAddress)
}

func imageRedisAvailable() bool {
	return common.RedisEnabled && common.RDB != nil
}

func createImageSSORecord(c *gin.Context, prefix string, userID int, stateHash string) (string, error) {
	for attempt := 0; attempt < 3; attempt++ {
		opaque, err := randomImageOpaque()
		if err != nil {
			return "", err
		}
		created, err := storeImageSSORecord(c.Request.Context(), prefix, opaque, userID, stateHash, "")
		if err != nil {
			return "", err
		}
		if created == 1 {
			return opaque, nil
		}
	}
	return "", errors.New("failed to allocate one-time value")
}

func createImageSSOTicket(c *gin.Context, userID int, stateHash string, binding string) (string, error) {
	if !validImageSessionBinding(binding) {
		return "", errors.New("invalid image session binding")
	}
	for attempt := 0; attempt < 3; attempt++ {
		ticket, err := randomImageOpaque()
		if err != nil {
			return "", err
		}
		created, err := storeImageSSORecord(c.Request.Context(), "image-sso:ticket:", ticket, userID, stateHash, binding)
		if err != nil {
			return "", err
		}
		if created == 1 {
			return ticket, nil
		}
	}
	return "", errors.New("failed to allocate one-time ticket")
}

func storeImageSSORecord(ctx context.Context, prefix string, opaque string, userID int, stateHash string, sessionBinding string) (int64, error) {
	requestContext, cancel := context.WithTimeout(ctx, imageRedisTimeout)
	defer cancel()
	return common.RDB.Eval(
		requestContext,
		imageCreateRecordScript,
		[]string{imageRedisKey(prefix, opaque)},
		strconv.Itoa(userID),
		stateHash,
		sessionBinding,
		int(imageSSOTTL/time.Second),
	).Int64()
}

func randomImageOpaque() (string, error) {
	value := make([]byte, 32)
	if _, err := rand.Read(value); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(value), nil
}

func imageRedisKey(prefix string, opaque string) string {
	digest := sha256.Sum256([]byte(opaque))
	return prefix + hex.EncodeToString(digest[:])
}

func imageSessionBindingRedisKey(binding string) string {
	return imageSessionBindingRedisKeyFromReference(imageSessionBindingReference(binding))

}

func imageSessionBindingRedisKeyFromReference(reference string) string {
	return "image-sso:binding:" + reference
}

func imageSessionBindingReference(binding string) string {
	digest := sha256.Sum256([]byte(binding))
	return hex.EncodeToString(digest[:])
}

func validImageSessionBindingReference(reference string) bool {
	return imageStateHashPattern.MatchString(reference)
}

func validImageSessionBinding(binding string) bool {
	if len(binding) != 43 || !imageOpaquePattern.MatchString(binding) {
		return false
	}
	decoded, err := base64.RawURLEncoding.DecodeString(binding)
	if err != nil || len(decoded) != 32 {
		return false
	}
	return base64.RawURLEncoding.EncodeToString(decoded) == binding
}

func ensureImageSessionBinding(c *gin.Context, userID int) (string, error) {
	if userID <= 0 || !imageRedisAvailable() {
		return "", errors.New("image session binding is unavailable")
	}
	session := sessions.Default(c)
	bindingReference, _ := session.Get(imageSessionBindingReferenceKey).(string)
	if validImageSessionBindingReference(bindingReference) {
		binding, status, err := resolveImageSessionBinding(c.Request.Context(), bindingReference, userID)
		if err != nil {
			return "", err
		}
		switch status {
		case "ok":
			return binding, nil
		case "mismatch":
			return "", errors.New("image session binding owner mismatch")
		}
	}

	for attempt := 0; attempt < 3; attempt++ {
		binding, err := randomImageOpaque()
		if err != nil {
			return "", err
		}
		bindingReference = imageSessionBindingReference(binding)
		registered, err := registerImageSessionBinding(c.Request.Context(), binding, userID)
		if err != nil {
			return "", err
		}
		if registered != 1 {
			continue
		}
		session.Set(imageSessionBindingReferenceKey, bindingReference)
		if err := session.Save(); err != nil {
			revokeImageSessionBindingReference(c.Request.Context(), bindingReference)
			return "", err
		}
		return binding, nil
	}
	return "", errors.New("failed to allocate image session binding")
}

func registerImageSessionBinding(ctx context.Context, binding string, userID int) (int64, error) {
	requestContext, cancel := context.WithTimeout(ctx, imageRedisTimeout)
	defer cancel()
	return common.RDB.Eval(
		requestContext,
		imageRegisterSessionBindingScript,
		[]string{imageSessionBindingRedisKey(binding)},
		strconv.Itoa(userID),
		binding,
		int(imageSessionBindingTTL/time.Second),
	).Int64()
}

func resolveImageSessionBinding(ctx context.Context, reference string, userID int) (string, string, error) {
	requestContext, cancel := context.WithTimeout(ctx, imageRedisTimeout)
	defer cancel()
	values, err := common.RDB.Eval(
		requestContext,
		imageResolveSessionBindingScript,
		[]string{imageSessionBindingRedisKeyFromReference(reference)},
		strconv.Itoa(userID),
		int(imageSessionBindingTTL/time.Second),
	).StringSlice()
	if err != nil {
		return "", "", err
	}
	if len(values) == 1 && (values[0] == "missing" || values[0] == "mismatch") {
		return "", values[0], nil
	}
	if len(values) != 2 || values[0] != "ok" || !validImageSessionBinding(values[1]) || imageSessionBindingReference(values[1]) != reference {
		return "", "", errors.New("invalid image session binding record")
	}
	return values[1], "ok", nil
}

func checkImageSessionBinding(ctx context.Context, binding string, userID int) (bool, error) {
	if !imageRedisAvailable() || !validImageSessionBinding(binding) || userID <= 0 {
		return false, errors.New("image session binding is unavailable")
	}
	requestContext, cancel := context.WithTimeout(ctx, imageRedisTimeout)
	defer cancel()
	matched, err := common.RDB.Eval(
		requestContext,
		imageCheckSessionBindingScript,
		[]string{imageSessionBindingRedisKey(binding)},
		strconv.Itoa(userID),
		binding,
	).Int64()
	if err != nil {
		return false, err
	}
	return matched == 1, nil
}

func renewImageSessionBinding(ctx context.Context, binding string, userID int) (bool, error) {
	if !imageRedisAvailable() || !validImageSessionBinding(binding) || userID <= 0 {
		return false, errors.New("image session binding is unavailable")
	}
	requestContext, cancel := context.WithTimeout(ctx, imageRedisTimeout)
	defer cancel()
	renewed, err := common.RDB.Eval(
		requestContext,
		imageRenewSessionBindingScript,
		[]string{imageSessionBindingRedisKey(binding)},
		strconv.Itoa(userID),
		binding,
		int(imageSessionBindingTTL/time.Second),
	).Int64()
	if err != nil {
		return false, err
	}
	return renewed == 1, nil
}

func revokeImageSessionBindingReference(ctx context.Context, reference string) {
	if !imageRedisAvailable() || !validImageSessionBindingReference(reference) {
		return
	}
	requestContext, cancel := context.WithTimeout(ctx, imageRedisTimeout)
	defer cancel()
	_ = common.RDB.Eval(
		requestContext,
		imageDeleteSessionBindingScript,
		[]string{imageSessionBindingRedisKeyFromReference(reference)},
		"",
	).Err()
}

func imageUserActive(user *model.User) bool {
	if user == nil || user.Status != common.UserStatusEnabled || strings.TrimSpace(user.Username) == "" {
		return false
	}
	return user.Role == common.RoleCommonUser || user.Role == common.RoleAdminUser || user.Role == common.RoleRootUser
}

func imageUserDTO(user *model.User) imageUserResponse {
	return imageUserResponse{ID: user.Id, Role: user.Role, Status: user.Status, Username: user.Username}
}

func loadUsableImageTokenMetadata(userID int, tokenID int) (*model.User, *model.Token, int) {
	user, err := model.GetImageIntegrationUser(userID)
	if errors.Is(err, gorm.ErrRecordNotFound) || (err == nil && !imageUserActive(user)) {
		return nil, nil, http.StatusForbidden
	}
	if err != nil {
		return nil, nil, http.StatusServiceUnavailable
	}
	token, err := model.GetImageIntegrationTokenMetadata(userID, tokenID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return user, nil, http.StatusNotFound
	}
	if err != nil {
		return user, nil, http.StatusServiceUnavailable
	}
	if model.ImageTokenEffectiveStatus(token, common.GetTimestamp()) != "enabled" {
		return user, token, http.StatusForbidden
	}
	return user, token, 0
}

func imageTokenGroupAllowed(user *model.User, token *model.Token) bool {
	if user == nil || token == nil {
		return false
	}
	if token.Group == "" {
		return true
	}
	if token.Group == "auto" {
		return len(service.GetUserAutoGroup(user.Group)) > 0
	}
	if !service.GroupInUserUsableGroups(user.Group, token.Group) {
		return false
	}
	return ratio_setting.ContainsGroupRatio(token.Group)
}

func imageTokenIPAllowed(c *gin.Context, token *model.Token) bool {
	limits := token.GetIpLimits()
	if len(limits) == 0 {
		return true
	}
	host, _, err := net.SplitHostPort(c.Request.RemoteAddr)
	if err != nil {
		host = c.Request.RemoteAddr
	}
	ip := net.ParseIP(host)
	return ip != nil && common.IsIpInCIDRList(ip, limits)
}

func emptyStringToNil(value string) interface{} {
	if value == "" {
		return nil
	}
	return value
}

func decodeImageJSON(c *gin.Context, destination interface{}, allowedFields ...string) error {
	data, err := io.ReadAll(io.LimitReader(c.Request.Body, imageRequestBodyLimit+1))
	if err != nil || len(data) == 0 || len(data) > imageRequestBodyLimit {
		return errors.New("invalid image integration request")
	}
	var raw map[string]interface{}
	if err := common.Unmarshal(data, &raw); err != nil || raw == nil {
		return errors.New("invalid image integration request")
	}
	allowed := make(map[string]struct{}, len(allowedFields))
	for _, field := range allowedFields {
		allowed[field] = struct{}{}
	}
	for field := range raw {
		if _, ok := allowed[field]; !ok {
			return errors.New("invalid image integration request")
		}
	}
	normalized, err := common.Marshal(raw)
	if err != nil {
		return errors.New("invalid image integration request")
	}
	if err := common.Unmarshal(normalized, destination); err != nil {
		return errors.New("invalid image integration request")
	}
	return nil
}

func imageControllerError(c *gin.Context, status int) {
	c.Header("Cache-Control", "no-store")
	c.JSON(status, gin.H{"error": "image integration request rejected"})
}

func imageControllerCodeError(c *gin.Context, status int, code string) {
	c.Header("Cache-Control", "no-store")
	c.JSON(status, gin.H{"error": gin.H{"code": code, "message": "image integration request rejected"}})
}

func requireLiveImageRoot(c *gin.Context) bool {
	userID := c.GetInt("id")
	if userID <= 0 {
		imageControllerError(c, http.StatusForbidden)
		return false
	}
	user, err := model.GetImageIntegrationUser(userID)
	if errors.Is(err, gorm.ErrRecordNotFound) ||
		(err == nil && (!imageUserActive(user) || user.Role != common.RoleRootUser)) {
		imageControllerError(c, http.StatusForbidden)
		return false
	}
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return false
	}
	return true
}

func setImageRedirectHeaders(c *gin.Context) {
	c.Header("Cache-Control", "no-store, no-cache, must-revalidate, private, max-age=0")
	c.Header("Pragma", "no-cache")
	c.Header("Referrer-Policy", "no-referrer")
}
