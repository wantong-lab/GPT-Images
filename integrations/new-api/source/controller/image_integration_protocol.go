package controller

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

const (
	imageOfferDeliveryLeaseSeconds = int64(60)
	imageOfferDeliveryBatchSize    = 16
	imageOfferResponseLimit        = 16 * 1024
)

type imageIntegrationSettingsRequest struct {
	ImageGenerationEnabled   bool   `json:"image_generation_enabled"`
	ImageGenerationPublicURL string `json:"image_generation_public_url"`
	ExpectedCurrentRevision  int64  `json:"expected_current_revision"`
	ExpectedCandidateVersion int64  `json:"expected_candidate_version"`
	WebServiceKey            string `json:"web_service_key"`
	WorkerServiceKey         string `json:"worker_service_key"`
	HasWebServiceKey         bool   `json:"-"`
	HasWorkerServiceKey      bool   `json:"-"`
}

type imagePromotionRequest struct {
	CandidateDigest         string `json:"candidate_digest"`
	ExpectedCurrentRevision *int64 `json:"expected_current_revision"`
	ExpiresAt               string `json:"expires_at"`
	ImageCandidateVersion   int64  `json:"image_candidate_version"`
	ImageInstallationID     string `json:"image_installation_id"`
	NewAPICandidateVersion  int64  `json:"new_api_candidate_version"`
	NewAPIInstallationID    string `json:"new_api_installation_id"`
	NewAPIPublicURL         string `json:"new_api_public_url"`
	NewAPIWebURL            string `json:"new_api_web_url"`
	NewAPIWorkerURL         string `json:"new_api_worker_url"`
	PromotionID             string `json:"promotion_id"`
	PromotionNonce          string `json:"promotion_nonce"`
	ProtocolVersion         int    `json:"protocol_version"`
	Revision                int64  `json:"revision"`
	SveltePublicURL         string `json:"svelte_public_url"`
	WebKeyFingerprint       string `json:"web_key_fingerprint"`
	WorkerKeyFingerprint    string `json:"worker_key_fingerprint"`
}

type imagePromotionReceiptRequest struct {
	CandidateDigest string `json:"candidate_digest"`
	Phase           string `json:"phase"`
	PromotionID     string `json:"promotion_id"`
	ReceiptDigest   string `json:"receipt_digest"`
	ReceiptID       string `json:"receipt_id"`
	Revision        int64  `json:"revision"`
}

var imagePromotionFields = []string{
	"candidate_digest", "expected_current_revision", "expires_at", "image_candidate_version",
	"image_installation_id", "new_api_candidate_version", "new_api_installation_id",
	"new_api_public_url", "new_api_web_url", "new_api_worker_url", "promotion_id",
	"promotion_nonce", "protocol_version", "revision", "svelte_public_url",
	"web_key_fingerprint", "worker_key_fingerprint",
}

type imageReadinessRequest struct {
	EventID             string `json:"event_id"`
	IntegrationRevision int64  `json:"integration_revision"`
	CatalogVersion      int64  `json:"catalog_version"`
	EnabledModelCount   int    `json:"enabled_model_count"`
	Ready               bool   `json:"ready"`
	GeneratedAt         string `json:"generated_at"`
	ValidUntil          string `json:"valid_until"`
}

type imageOfferReceipt struct {
	ReceiptID string `json:"receipt_id"`
}

func parseImageSettingsRequest(c *gin.Context) (imageIntegrationSettingsRequest, error) {
	var raw map[string]json.RawMessage
	if err := decodeImageJSON(c, &raw,
		"expected_candidate_version", "expected_current_revision", "image_generation_enabled",
		"image_generation_public_url", "web_service_key", "worker_service_key"); err != nil {
		return imageIntegrationSettingsRequest{}, err
	}
	required := []string{"expected_candidate_version", "expected_current_revision", "image_generation_enabled", "image_generation_public_url"}
	for _, field := range required {
		if _, ok := raw[field]; !ok {
			return imageIntegrationSettingsRequest{}, errors.New("missing image integration setting")
		}
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return imageIntegrationSettingsRequest{}, err
	}
	var request imageIntegrationSettingsRequest
	if err := json.Unmarshal(encoded, &request); err != nil {
		return imageIntegrationSettingsRequest{}, err
	}
	_, request.HasWebServiceKey = raw["web_service_key"]
	_, request.HasWorkerServiceKey = raw["worker_service_key"]
	if request.HasWebServiceKey != request.HasWorkerServiceKey {
		return imageIntegrationSettingsRequest{}, errors.New("both image service keys are required")
	}
	return request, nil
}

func imageIntegrationStateResponse(state *model.ImageIntegrationState, candidate *model.ImageIntegrationCandidate, offer *model.ImageIntegrationOfferOutbox, promotion *model.ImageIntegrationPromotion, enabled bool) gin.H {
	response := gin.H{
		"image_generation_enabled":    enabled,
		"image_generation_public_url": state.CurrentSvelteURL,
		"current_revision":            nil,
		"candidate_version":           state.CandidateVersion,
		"candidate_high_water":        state.CandidateHighWater,
		"candidate_phase":             state.CandidatePhase,
		"key_pairing_state":           "empty",
		"web_key_configured":          state.CurrentWebFingerprint != "",
		"worker_key_configured":       state.CurrentWorkerFingerprint != "",
		"web_key_fingerprint":         state.CurrentWebFingerprint,
		"worker_key_fingerprint":      state.CurrentWorkerFingerprint,
		"model_readiness": gin.H{
			"integration_revision": state.ModelIntegrationRevision,
			"catalog_version":      state.ModelCatalogVersion,
			"enabled_model_count":  state.ModelEnabledCount,
			"ready":                state.ModelReady,
			"generated_at":         imageUnixTimeOrNil(state.ModelGeneratedAt),
			"valid_until":          imageUnixTimeOrNil(state.ModelValidUntil),
		},
	}
	if state.CurrentRevision > 0 {
		response["current_revision"] = state.CurrentRevision
		response["key_pairing_state"] = "paired"
	}
	if candidate != nil {
		response["image_generation_public_url"] = candidate.SveltePublicURL
		response["candidate"] = gin.H{
			"version":                   candidate.Version,
			"expected_current_revision": candidate.ExpectedCurrentRevision,
			"svelte_public_url":         candidate.SveltePublicURL,
			"phase":                     candidate.Phase,
			"web_key_fingerprint":       candidate.WebFingerprint,
			"worker_key_fingerprint":    candidate.WorkerFingerprint,
			"expires_at":                imageUnixTimeOrNil(candidate.ExpiresAt),
		}
		response["key_pairing_state"] = candidate.Phase
	}
	if offer != nil {
		response["offer"] = gin.H{
			"offer_id":         offer.OfferID,
			"delivery_state":   offer.State,
			"attempt_count":    offer.AttemptCount,
			"delivered_at":     imageUnixTimeOrNil(offer.DeliveredAt),
			"last_result_code": offer.LastResultCode,
		}
	}
	if promotion != nil {
		response["promotion"] = imagePromotionResponse(promotion)
	}
	return response
}

func imageUnixTimeOrNil(value int64) interface{} {
	if value <= 0 {
		return nil
	}
	return time.Unix(value, 0).UTC().Format(time.RFC3339)
}

func imageModuleEnabled() (bool, error) {
	settings, _, err := loadImageIntegrationSettings()
	return settings.ImageGenerationEnabled, err
}

func getImageIntegrationProtocolSettings(c *gin.Context) {
	if !requireLiveImageRoot(c) {
		return
	}
	state, candidate, offer, promotion, err := model.GetImageIntegrationSnapshot()
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	enabled, err := imageModuleEnabled()
	if err != nil {
		imageControllerError(c, http.StatusInternalServerError)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, imageIntegrationStateResponse(state, candidate, offer, promotion, enabled))
}

func updateImageIntegrationProtocolSettings(c *gin.Context) {
	if !requireLiveImageRoot(c) {
		return
	}
	request, err := parseImageSettingsRequest(c)
	if err != nil || request.ExpectedCurrentRevision < 0 || request.ExpectedCandidateVersion < 0 {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	publicURL, err := validateImagePublicOrigin(request.ImageGenerationPublicURL)
	if err != nil {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	webKey := []byte(request.WebServiceKey)
	workerKey := []byte(request.WorkerServiceKey)
	request.WebServiceKey = ""
	request.WorkerServiceKey = ""
	result, err := model.SaveImageIntegrationCandidate(model.ImageIntegrationCandidateInput{
		ModuleEnabled:            request.ImageGenerationEnabled,
		ExpectedCurrentRevision:  request.ExpectedCurrentRevision,
		ExpectedCandidateVersion: request.ExpectedCandidateVersion,
		SveltePublicURL:          publicURL,
		HasServiceKeys:           request.HasWebServiceKey,
		WebServiceKey:            webKey,
		WorkerServiceKey:         workerKey,
	})
	clear(webKey)
	clear(workerKey)
	if err != nil {
		switch {
		case errors.Is(err, model.ErrImageIntegrationServiceKeyRotationDeferred):
			imageControllerCodeError(c, http.StatusConflict, "SERVICE_KEY_ROTATION_UNSUPPORTED")
		case errors.Is(err, model.ErrImageIntegrationPairingCandidateFrozen):
			imageControllerCodeError(c, http.StatusConflict, "PAIRING_CANDIDATE_FROZEN")
		case errors.Is(err, model.ErrImageIntegrationConflict):
			imageControllerCodeError(c, http.StatusConflict, "INTEGRATION_REVISION_CONFLICT")
		default:
			imageControllerError(c, http.StatusServiceUnavailable)
		}
		return
	}
	if _, _, enqueueErr := service.EnqueueSystemTask(model.SystemTaskTypeImageOfferDelivery, nil); enqueueErr != nil && !strings.Contains(strings.ToLower(enqueueErr.Error()), "no such table") {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusAccepted, imageIntegrationStateResponse(&result.State, &result.Candidate, &result.Offer, nil, request.ImageGenerationEnabled))
}
func promotionInput(request imagePromotionRequest) (model.ImageIntegrationPromotionInput, error) {
	expiresAt, err := time.Parse(time.RFC3339, request.ExpiresAt)
	if err != nil || expiresAt.After(time.Now().Add(10*time.Minute+30*time.Second)) ||
		request.ProtocolVersion != 1 || request.Revision <= 0 || request.ImageCandidateVersion <= 0 ||
		request.NewAPICandidateVersion <= 0 || !validImageUUID(request.PromotionID) ||
		!validImageUUID(request.ImageInstallationID) || !validImageUUID(request.NewAPIInstallationID) ||
		!validImageBareDigest(request.CandidateDigest) || !validImageBareDigest(request.WebKeyFingerprint) ||
		!validImageBareDigest(request.WorkerKeyFingerprint) || request.WebKeyFingerprint == request.WorkerKeyFingerprint ||
		!validImageIntegrationOrigin(request.NewAPIPublicURL) || !validImageIntegrationOrigin(request.NewAPIWebURL) ||
		!validImageIntegrationOrigin(request.NewAPIWorkerURL) || !validImageIntegrationOrigin(request.SveltePublicURL) {
		return model.ImageIntegrationPromotionInput{}, errors.New("invalid promotion expiry")
	}
	expectedCurrentRevision := int64(0)
	if request.ExpectedCurrentRevision != nil {
		if *request.ExpectedCurrentRevision <= 0 {
			return model.ImageIntegrationPromotionInput{}, errors.New("invalid promotion revision")
		}
		expectedCurrentRevision = *request.ExpectedCurrentRevision
	}
	digest, err := imagePromotionCandidateDigest(request)
	if err != nil || !hmac.Equal([]byte(digest), []byte(request.CandidateDigest)) {
		return model.ImageIntegrationPromotionInput{}, errors.New("invalid promotion digest")
	}
	return model.ImageIntegrationPromotionInput{
		PromotionID: request.PromotionID, IntegrationRevision: request.Revision,
		ExpectedCurrentRevision:  expectedCurrentRevision,
		ImageInstallationID:      request.ImageInstallationID,
		NewAPICandidateVersion:   request.NewAPICandidateVersion,
		NewAPIInstallationID:     request.NewAPIInstallationID,
		PlatformCandidateVersion: request.ImageCandidateVersion,
		NewAPIPublicURL:          request.NewAPIPublicURL,
		NewAPIWebURL:             request.NewAPIWebURL,
		NewAPIWorkerURL:          request.NewAPIWorkerURL,
		ProtocolVersion:          request.ProtocolVersion,
		SveltePublicURL:          request.SveltePublicURL,
		CandidateDigest:          "sha256:" + request.CandidateDigest,
		WebKeyFingerprint:        "sha256:" + request.WebKeyFingerprint,
		WorkerKeyFingerprint:     "sha256:" + request.WorkerKeyFingerprint,
		PromotionNonce:           request.PromotionNonce,
		ExpiresAt:                expiresAt.Unix(),
	}, nil
}

func validImageUUID(value string) bool {
	parsed, err := uuid.Parse(value)
	return err == nil && parsed.String() == value
}

func validImageBareDigest(value string) bool {
	if len(value) != sha256.Size*2 || strings.ToLower(value) != value {
		return false
	}
	decoded, err := hex.DecodeString(value)
	return err == nil && len(decoded) == sha256.Size
}

func validImageIntegrationOrigin(value string) bool {
	parsed, err := url.Parse(value)
	return err == nil && (parsed.Scheme == "http" || parsed.Scheme == "https") && parsed.Host != "" &&
		parsed.User == nil && (parsed.Path == "" || parsed.Path == "/") && parsed.RawQuery == "" && parsed.Fragment == ""
}

func imagePromotionCandidateDigest(request imagePromotionRequest) (string, error) {
	payload := struct {
		ExpectedAcknowledgedRevision *int64 `json:"expected_acknowledged_revision"`
		ImageCandidateVersion        int64  `json:"image_candidate_version"`
		ImageInstallationID          string `json:"image_installation_id"`
		IntegrationRevision          int64  `json:"integration_revision"`
		NewAPICandidateVersion       int64  `json:"new_api_candidate_version"`
		NewAPIInstallationID         string `json:"new_api_installation_id"`
		NewAPIPublicURL              string `json:"new_api_public_url"`
		NewAPIWebURL                 string `json:"new_api_web_url"`
		NewAPIWorkerURL              string `json:"new_api_worker_url"`
		ProtocolVersion              int    `json:"protocol_version"`
		SveltePublicURL              string `json:"svelte_public_url"`
		WebKeyFingerprint            string `json:"web_key_fingerprint"`
		WorkerKeyFingerprint         string `json:"worker_key_fingerprint"`
	}{
		ExpectedAcknowledgedRevision: request.ExpectedCurrentRevision,
		ImageCandidateVersion:        request.ImageCandidateVersion,
		ImageInstallationID:          request.ImageInstallationID,
		IntegrationRevision:          request.Revision,
		NewAPICandidateVersion:       request.NewAPICandidateVersion,
		NewAPIInstallationID:         request.NewAPIInstallationID,
		NewAPIPublicURL:              request.NewAPIPublicURL,
		NewAPIWebURL:                 request.NewAPIWebURL,
		NewAPIWorkerURL:              request.NewAPIWorkerURL,
		ProtocolVersion:              request.ProtocolVersion,
		SveltePublicURL:              request.SveltePublicURL,
		WebKeyFingerprint:            request.WebKeyFingerprint,
		WorkerKeyFingerprint:         request.WorkerKeyFingerprint,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(encoded)
	return hex.EncodeToString(digest[:]), nil
}

func imagePromotionRevisionMatches(c *gin.Context, revision int64) bool {
	value, ok := c.Get(middleware.ImageIntegrationRevisionContextKey)
	parsed, valid := value.(int64)
	return ok && valid && parsed == revision
}

func imagePromotionReceiptDigest(candidateDigest string, phase string, promotionID string, receiptID string, revision int64) string {
	encoded, _ := json.Marshal(struct {
		CandidateDigest string `json:"candidate_digest"`
		Phase           string `json:"phase"`
		PromotionID     string `json:"promotion_id"`
		ReceiptID       string `json:"receipt_id"`
		Revision        int64  `json:"revision"`
	}{candidateDigest, phase, promotionID, receiptID, revision})
	digest := sha256.Sum256(encoded)
	return hex.EncodeToString(digest[:])
}

func imageProtocolReceipt(promotion *model.ImageIntegrationPromotion, phase string) gin.H {
	var receiptID string
	switch phase {
	case "prepared":
		receiptID = promotion.PrepareReceipt
	case "committed":
		receiptID = promotion.CommitReceipt
	case "acked":
		receiptID = promotion.Acknowledgement
	}
	candidateDigest := strings.TrimPrefix(promotion.CandidateDigest, "sha256:")
	return gin.H{
		"candidate_digest": candidateDigest,
		"phase":            phase,
		"promotion_id":     promotion.PromotionID,
		"receipt_digest":   imagePromotionReceiptDigest(candidateDigest, phase, promotion.PromotionID, receiptID, promotion.Revision),
		"receipt_id":       receiptID,
		"revision":         promotion.Revision,
	}
}

func validImageProtocolReceipt(receipt imagePromotionReceiptRequest, promotion imagePromotionRequest, phase string) bool {
	return receipt.Phase == phase && receipt.PromotionID == promotion.PromotionID &&
		receipt.Revision == promotion.Revision && receipt.CandidateDigest == promotion.CandidateDigest &&
		validImageUUID(receipt.ReceiptID) && validImageBareDigest(receipt.ReceiptDigest) &&
		hmac.Equal([]byte(receipt.ReceiptDigest), []byte(imagePromotionReceiptDigest(
			promotion.CandidateDigest, phase, promotion.PromotionID, receipt.ReceiptID, promotion.Revision,
		)))
}

func imagePromotionResponse(promotion *model.ImageIntegrationPromotion) gin.H {
	return gin.H{
		"promotion_id":         promotion.PromotionID,
		"integration_revision": promotion.Revision,
		"phase":                promotion.Phase,
		"prepare_receipt":      emptyImageStringOrNil(promotion.PrepareReceipt),
		"commit_receipt":       emptyImageStringOrNil(promotion.CommitReceipt),
		"acknowledgement":      emptyImageStringOrNil(promotion.Acknowledgement),
		"expires_at":           imageUnixTimeOrNil(promotion.ExpiresAt),
		"committed_at":         imageUnixTimeOrNil(promotion.CommittedAt),
		"acknowledged_at":      imageUnixTimeOrNil(promotion.AcknowledgedAt),
	}
}

func emptyImageStringOrNil(value string) interface{} {
	if value == "" {
		return nil
	}
	return value
}

func ImageIntegrationWebProbe(c *gin.Context) {
	imageIntegrationProbe(c, "web")
}

func ImageIntegrationWorkerProbe(c *gin.Context) {
	imageIntegrationProbe(c, "worker")
}

func imageIntegrationProbe(c *gin.Context, expectedService string) {
	var request imagePromotionRequest
	if err := decodeImageJSON(c, &request, imagePromotionFields...); err != nil {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	input, err := promotionInput(request)
	if err != nil || c.GetString(middleware.ImageServiceContextKey) != expectedService ||
		!imagePromotionRevisionMatches(c, request.Revision) {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	state, candidate, offer, err := model.GetImageIntegrationProbeCandidate(input.NewAPICandidateVersion)
	if err != nil || candidate == nil || offer == nil || offer.State != model.ImageIntegrationOfferDelivered ||
		state.InstallationID != input.NewAPIInstallationID || candidate.Version != input.NewAPICandidateVersion ||
		candidate.SveltePublicURL != input.SveltePublicURL || candidate.WebFingerprint != input.WebKeyFingerprint ||
		candidate.WorkerFingerprint != input.WorkerKeyFingerprint {
		imageControllerCodeError(c, http.StatusConflict, "INTEGRATION_CANDIDATE_MISMATCH")
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"candidate_digest": request.CandidateDigest,
		"promotion_id":     request.PromotionID,
		"result":           "ok",
		"revision":         request.Revision,
	})
}

func ImageIntegrationPrepare(c *gin.Context) {
	var request imagePromotionRequest
	if err := decodeImageJSON(c, &request, imagePromotionFields...); err != nil {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	input, err := promotionInput(request)
	if err != nil || !imagePromotionRevisionMatches(c, request.Revision) {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	promotion, err := model.PrepareImageIntegrationPromotion(input)
	if err != nil {
		imagePromotionError(c, err)
		return
	}
	c.JSON(http.StatusOK, imageProtocolReceipt(promotion, "prepared"))
}

func ImageIntegrationCommit(c *gin.Context) {
	var request struct {
		Promotion      imagePromotionRequest        `json:"promotion"`
		PrepareReceipt imagePromotionReceiptRequest `json:"prepare_receipt"`
	}
	if err := decodeImageJSON(c, &request, "promotion", "prepare_receipt"); err != nil {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	input, err := promotionInput(request.Promotion)
	if err != nil || !imagePromotionRevisionMatches(c, request.Promotion.Revision) ||
		!validImageProtocolReceipt(request.PrepareReceipt, request.Promotion, "prepared") {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	prepared, err := model.PrepareImageIntegrationPromotion(input)
	if err != nil || prepared.PrepareReceipt != request.PrepareReceipt.ReceiptID {
		imagePromotionError(c, model.ErrImageIntegrationConflict)
		return
	}
	promotion, err := model.CommitImageIntegrationPromotion(request.Promotion.PromotionID, request.Promotion.Revision, request.PrepareReceipt.ReceiptID)
	if err != nil {
		imagePromotionError(c, err)
		return
	}
	c.JSON(http.StatusOK, imageProtocolReceipt(promotion, "committed"))
}

func ImageIntegrationStatus(c *gin.Context) {
	var request struct {
		CandidateDigest string `json:"candidate_digest"`
		PromotionID     string `json:"promotion_id"`
		PromotionNonce  string `json:"promotion_nonce"`
		Revision        int64  `json:"revision"`
	}
	if err := decodeImageJSON(c, &request, "candidate_digest", "promotion_id", "promotion_nonce", "revision"); err != nil ||
		!validImageUUID(request.PromotionID) || !validImageBareDigest(request.CandidateDigest) ||
		!imagePromotionRevisionMatches(c, request.Revision) {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	promotion, err := model.GetImageIntegrationPromotion(request.PromotionID, request.Revision)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		c.JSON(http.StatusOK, gin.H{
			"promotion_id": request.PromotionID, "revision": request.Revision, "phase": "absent",
			"prepare_receipt": nil, "commit_receipt": nil, "ack_receipt": nil,
		})
		return
	}
	if err != nil {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	if promotion.CandidateDigest != "sha256:"+request.CandidateDigest || promotion.PromotionNonce != request.PromotionNonce {
		imageControllerCodeError(c, http.StatusConflict, "INTEGRATION_CANDIDATE_MISMATCH")
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"promotion_id":    request.PromotionID,
		"revision":        request.Revision,
		"phase":           promotionPhase(promotion),
		"prepare_receipt": protocolReceiptOrNil(promotion, "prepared"),
		"commit_receipt":  protocolReceiptOrNil(promotion, "committed"),
		"ack_receipt":     protocolReceiptOrNil(promotion, "acked"),
	})
}

func promotionPhase(promotion *model.ImageIntegrationPromotion) string {
	if promotion == nil {
		return "absent"
	}
	return promotion.Phase
}

func protocolReceiptOrNil(promotion *model.ImageIntegrationPromotion, phase string) interface{} {
	if promotion == nil {
		return nil
	}
	var value string
	switch phase {
	case "prepared":
		value = promotion.PrepareReceipt
	case "committed":
		value = promotion.CommitReceipt
	case "acked":
		value = promotion.Acknowledgement
	}
	if value == "" {
		return nil
	}
	return imageProtocolReceipt(promotion, phase)
}

func ImageIntegrationAck(c *gin.Context) {
	var request struct {
		Promotion     imagePromotionRequest        `json:"promotion"`
		CommitReceipt imagePromotionReceiptRequest `json:"commit_receipt"`
	}
	if err := decodeImageJSON(c, &request, "promotion", "commit_receipt"); err != nil {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	input, err := promotionInput(request.Promotion)
	if err != nil || !imagePromotionRevisionMatches(c, request.Promotion.Revision) ||
		!validImageProtocolReceipt(request.CommitReceipt, request.Promotion, "committed") {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	prepared, err := model.PrepareImageIntegrationPromotion(input)
	if err != nil || prepared.CommitReceipt != request.CommitReceipt.ReceiptID {
		imagePromotionError(c, model.ErrImageIntegrationConflict)
		return
	}
	promotion, _, err := model.AckImageIntegrationPromotion(
		request.Promotion.PromotionID,
		request.Promotion.Revision,
		request.CommitReceipt.ReceiptID,
		request.CommitReceipt.ReceiptDigest,
	)
	if err != nil {
		imagePromotionError(c, err)
		return
	}
	c.JSON(http.StatusOK, imageProtocolReceipt(promotion, "acked"))
}

func ImageIntegrationCurrentManifest(c *gin.Context) {
	value, ok := c.Get(middleware.ImageIntegrationRevisionContextKey)
	currentRevision, valid := value.(int64)
	if !ok || !valid || currentRevision <= 0 || !imagePromotionRevisionMatches(c, currentRevision) {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	state, _, _, _, err := model.GetImageIntegrationSnapshot()
	if err != nil || state.CurrentRevision <= 0 || state.CurrentRevision != currentRevision ||
		state.CurrentCandidateVersion <= 0 {
		imageControllerError(c, http.StatusServiceUnavailable)
		return
	}
	// A draft candidate is only unresolved while its lease is still alive. An
	// expired draft can be safely superseded by a promotion based on the last
	// acknowledged candidate; prepared/committed candidates remain blocking.
	unresolvedCandidate := false
	if state.CandidateVersion > 0 {
		if state.CandidatePhase != model.ImageIntegrationCandidateDraft {
			unresolvedCandidate = state.CandidatePhase != model.ImageIntegrationCandidateNone
		} else {
			var candidate model.ImageIntegrationCandidate
			if err := model.DB.Where("version = ?", state.CandidateVersion).First(&candidate).Error; err == nil {
				unresolvedCandidate = candidate.ExpiresAt > common.GetTimestamp()
			} else {
				imageControllerError(c, http.StatusServiceUnavailable)
				return
			}
		}
	}
	response := gin.H{
		"current_revision":          state.CurrentRevision,
		"new_api_candidate_version": state.CurrentCandidateVersion,
		"new_api_installation_id":   state.InstallationID,
		"protocol_version":          1,
		"svelte_public_url":         state.CurrentSvelteURL,
		"unresolved_candidate":      unresolvedCandidate,
		"web_key_fingerprint":       strings.TrimPrefix(state.CurrentWebFingerprint, "sha256:"),
		"worker_key_fingerprint":    strings.TrimPrefix(state.CurrentWorkerFingerprint, "sha256:"),
	}
	c.JSON(http.StatusOK, response)
}

func ImageIntegrationModelReadiness(c *gin.Context) {
	var request imageReadinessRequest
	if err := decodeImageJSON(c, &request, "catalog_version", "enabled_model_count", "event_id", "generated_at", "integration_revision", "ready", "valid_until"); err != nil {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	generatedAt, generatedErr := time.Parse(time.RFC3339, request.GeneratedAt)
	validUntil, validErr := time.Parse(time.RFC3339, request.ValidUntil)
	now := time.Now()
	if generatedErr != nil || validErr != nil || generatedAt.After(now.Add(30*time.Second)) ||
		validUntil.After(generatedAt.Add(10*time.Minute)) || !validUntil.After(now) {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	body, err := json.Marshal(request)
	if err != nil {
		imageControllerError(c, http.StatusBadRequest)
		return
	}
	digest := sha256.Sum256(body)
	state, err := model.SaveImageModelReadiness(model.ImageModelReadinessInput{
		EventID: request.EventID, BodyDigest: "sha256:" + hex.EncodeToString(digest[:]),
		IntegrationRevision: request.IntegrationRevision, CatalogVersion: request.CatalogVersion,
		EnabledModelCount: request.EnabledModelCount, Ready: request.Ready,
		GeneratedAt: generatedAt.Unix(), ValidUntil: validUntil.Unix(),
	})
	if err != nil {
		imagePromotionError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"integration_revision": state.ModelIntegrationRevision,
		"catalog_version":      state.ModelCatalogVersion,
		"enabled_model_count":  state.ModelEnabledCount,
		"ready":                state.ModelReady,
		"valid_until":          imageUnixTimeOrNil(state.ModelValidUntil),
	})
}

func imagePromotionError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, model.ErrImageIntegrationExpired):
		imageControllerCodeError(c, http.StatusGone, "INTEGRATION_PROMOTION_EXPIRED")
	case errors.Is(err, model.ErrImageIntegrationConflict):
		imageControllerCodeError(c, http.StatusConflict, "INTEGRATION_REVISION_MISMATCH")
	case errors.Is(err, gorm.ErrRecordNotFound):
		imageControllerError(c, http.StatusNotFound)
	default:
		imageControllerError(c, http.StatusServiceUnavailable)
	}
}

func imageRandomNonce() (string, error) {
	data := make([]byte, 32)
	if _, err := rand.Read(data); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(data), nil
}

func DeliverImageIntegrationOffers(ctx context.Context, owner string, limit int) (int, error) {
	if limit <= 0 || limit > imageOfferDeliveryBatchSize {
		limit = imageOfferDeliveryBatchSize
	}
	delivered := 0
	for index := 0; index < limit; index++ {
		offer, err := model.ClaimImageIntegrationOffer(owner, common.GetTimestamp(), imageOfferDeliveryLeaseSeconds)
		if err != nil {
			return delivered, err
		}
		if offer == nil {
			return delivered, nil
		}
		receipt, resultCode, permanent, deliverErr := deliverImageIntegrationOffer(ctx, offer)
		if finishErr := model.FinishImageIntegrationOffer(offer.OfferID, owner, deliverErr == nil, permanent, receipt, resultCode, common.GetTimestamp()); finishErr != nil {
			return delivered, finishErr
		}
		if deliverErr == nil {
			delivered++
		}
	}
	return delivered, nil
}

func deliverImageIntegrationOffer(ctx context.Context, offer *model.ImageIntegrationOfferOutbox) (string, string, bool, error) {
	var manifest model.ImageCandidateOfferManifest
	if err := json.Unmarshal([]byte(offer.Manifest), &manifest); err != nil || manifest.OfferID != offer.OfferID || manifest.NewAPICandidateVersion != offer.CandidateVersion {
		return "", "invalid_manifest", true, errors.New("invalid image candidate offer")
	}
	target, err := url.Parse(manifest.SveltePublicURL + "/api/v1/integration/candidate-offers")
	if err != nil || target.Scheme != "https" || target.Host == "" {
		return "", "invalid_origin", true, errors.New("invalid image candidate origin")
	}
	secretPath, err := model.ImageIntegrationCandidateSecretPath(offer.CandidateVersion, "web")
	if err != nil {
		return "", "secret_unavailable", false, err
	}
	secret, err := model.ReadImageIntegrationSecret(secretPath)
	if err != nil {
		return "", "secret_unavailable", false, err
	}
	defer clear(secret)
	nonce, err := imageRandomNonce()
	if err != nil {
		return "", "nonce_unavailable", false, err
	}
	timestamp := strconv.FormatInt(time.Now().Unix(), 10)
	revision := fmt.Sprintf("candidate-offer:%d", offer.CandidateVersion)
	body := []byte(offer.Manifest)
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write([]byte(middleware.CanonicalImageRequestWithRevision(http.MethodPost, target.Path, timestamp, nonce, revision, body)))
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, target.String(), bytes.NewReader(body))
	if err != nil {
		return "", "request_failed", false, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Image-Service", "web")
	request.Header.Set("X-Image-Timestamp", timestamp)
	request.Header.Set("X-Image-Nonce", nonce)
	request.Header.Set("X-Image-Integration-Revision", revision)
	request.Header.Set("X-Image-Signature", hex.EncodeToString(mac.Sum(nil)))
	client := &http.Client{
		Timeout:       5 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}
	response, err := client.Do(request)
	if err != nil {
		return "", "transport_error", false, err
	}
	defer response.Body.Close()
	responseBody, readErr := io.ReadAll(io.LimitReader(response.Body, imageOfferResponseLimit+1))
	if readErr != nil || len(responseBody) > imageOfferResponseLimit {
		return "", "invalid_response", false, errors.New("invalid candidate offer response")
	}
	if response.StatusCode != http.StatusAccepted {
		permanent := response.StatusCode >= 400 && response.StatusCode < 500 && response.StatusCode != http.StatusTooManyRequests
		return "", fmt.Sprintf("http_%d", response.StatusCode), permanent, errors.New("candidate offer was rejected")
	}
	var receipt imageOfferReceipt
	decoder := json.NewDecoder(bytes.NewReader(responseBody))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&receipt); err != nil || !validImageReceiptID(receipt.ReceiptID) {
		return "", "invalid_receipt", false, errors.New("invalid candidate offer receipt")
	}
	return receipt.ReceiptID, "accepted", false, nil
}

func validImageReceiptID(value string) bool {
	if parsed, err := uuid.Parse(value); err == nil && parsed.String() == value {
		return true
	}
	return len(value) >= 16 && len(value) <= 128 && !strings.ContainsAny(value, " \t\r\n")
}
