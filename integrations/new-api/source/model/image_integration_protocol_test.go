package model

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"

	"github.com/glebarez/sqlite"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupImageIntegrationProtocolTest(t *testing.T) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(fmt.Sprintf("file:%s?mode=memory&cache=shared", strings.ReplaceAll(t.Name(), "/", "_"))), &gorm.Config{})
	require.NoError(t, err)
	previousDB := DB
	DB = db
	require.NoError(t, db.AutoMigrate(
		&Option{},
		&ImageIntegrationState{},
		&ImageIntegrationCandidate{},
		&ImageIntegrationOfferOutbox{},
		&ImageIntegrationPromotion{},
		&ImageModelReadinessEvent{},
	))
	root := t.TempDir()
	require.NoError(t, os.Chmod(root, 0o700))
	previousRoot, hadRoot := os.LookupEnv("IMAGE_INTEGRATION_SECRET_DIR")
	require.NoError(t, os.Setenv("IMAGE_INTEGRATION_SECRET_DIR", root))
	common.OptionMapRWMutex.Lock()
	previousOptions := common.OptionMap
	common.OptionMap = map[string]string{
		"ImageGenerationPublicUrl": "",
		"SidebarModulesAdmin":      `{"chat":{"enabled":true,"image_generation":false},"console":{"enabled":true}}`,
	}
	common.OptionMapRWMutex.Unlock()
	t.Cleanup(func() {
		DB = previousDB
		common.OptionMapRWMutex.Lock()
		common.OptionMap = previousOptions
		common.OptionMapRWMutex.Unlock()
		if hadRoot {
			require.NoError(t, os.Setenv("IMAGE_INTEGRATION_SECRET_DIR", previousRoot))
		} else {
			require.NoError(t, os.Unsetenv("IMAGE_INTEGRATION_SECRET_DIR"))
		}
		sqlDB, sqlErr := db.DB()
		if sqlErr == nil {
			_ = sqlDB.Close()
		}
	})
}

func imageProtocolKey(seed byte) []byte {
	return []byte(base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{seed}, 32)))
}

func imageProtocolDigest(value string) string {
	digest := sha256.Sum256([]byte(value))
	return "sha256:" + hex.EncodeToString(digest[:])
}

func TestImageIntegrationCandidatePromotionAndReadinessAreDurable(t *testing.T) {
	setupImageIntegrationProtocolTest(t)
	webKey := imageProtocolKey('w')
	workerKey := imageProtocolKey('k')
	webCanary := string(webKey)
	workerCanary := string(workerKey)

	candidateResult, err := SaveImageIntegrationCandidate(ImageIntegrationCandidateInput{
		ModuleEnabled: true, ExpectedCurrentRevision: 0, ExpectedCandidateVersion: 0,
		SveltePublicURL: "https://images.example.test", HasServiceKeys: true,
		WebServiceKey: webKey, WorkerServiceKey: workerKey,
	})
	require.NoError(t, err)
	assert.Equal(t, int64(1), candidateResult.Candidate.Version)
	assert.Equal(t, ImageIntegrationOfferPending, candidateResult.Offer.State)
	assert.NotEqual(t, candidateResult.Candidate.WebFingerprint, candidateResult.Candidate.WorkerFingerprint)
	assert.NotContains(t, candidateResult.Offer.Manifest, webCanary)
	assert.NotContains(t, candidateResult.Offer.Manifest, workerCanary)
	var manifest map[string]interface{}
	require.NoError(t, json.Unmarshal([]byte(candidateResult.Offer.Manifest), &manifest))
	assert.Len(t, manifest, 10)
	assert.Nil(t, manifest["expected_current_revision"])
	assert.Equal(t, float64(1), manifest["protocol_version"])
	assert.Regexp(t, `^[a-f0-9]{64}$`, manifest["web_key_fingerprint"])
	assert.Regexp(t, `^[a-f0-9]{64}$`, manifest["worker_key_fingerprint"])
	assert.NotEqual(t, manifest["web_key_fingerprint"], manifest["worker_key_fingerprint"])
	assert.NotContains(t, manifest, "manifest_digest")

	var persisted []map[string]interface{}
	require.NoError(t, DB.Model(&ImageIntegrationCandidate{}).Find(&persisted).Error)
	encoded, err := json.Marshal(persisted)
	require.NoError(t, err)
	assert.NotContains(t, string(encoded), webCanary)
	assert.NotContains(t, string(encoded), workerCanary)

	claimed, err := ClaimImageIntegrationOffer("test-owner", common.GetTimestamp(), 60)
	require.NoError(t, err)
	require.NotNil(t, claimed)
	require.NoError(t, FinishImageIntegrationOffer(claimed.OfferID, "test-owner", true, false, uuid.NewString(), "accepted", common.GetTimestamp()))

	promotionInput := ImageIntegrationPromotionInput{
		PromotionID: uuid.NewString(), IntegrationRevision: 3, ExpectedCurrentRevision: 0,
		NewAPICandidateVersion: candidateResult.Candidate.Version, PlatformCandidateVersion: 7,
		ImageInstallationID: uuid.NewString(), NewAPIInstallationID: candidateResult.State.InstallationID,
		NewAPIPublicURL: "https://new-api.example.test", NewAPIWebURL: "http://10.20.30.40:3000",
		NewAPIWorkerURL: "http://10.20.30.41:3000", ProtocolVersion: 1,
		SveltePublicURL:      "https://images.example.test",
		CandidateDigest:      imageProtocolDigest("candidate"),
		WebKeyFingerprint:    candidateResult.Candidate.WebFingerprint,
		WorkerKeyFingerprint: candidateResult.Candidate.WorkerFingerprint,
		PromotionNonce:       base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{'n'}, 32)),
		ExpiresAt:            common.GetTimestamp() + 600,
	}
	prepared, err := PrepareImageIntegrationPromotion(promotionInput)
	require.NoError(t, err)
	assert.Equal(t, ImageIntegrationPromotionPrepared, prepared.Phase)
	replayed, err := PrepareImageIntegrationPromotion(promotionInput)
	require.NoError(t, err)
	assert.Equal(t, prepared.PrepareReceipt, replayed.PrepareReceipt)

	committed, err := CommitImageIntegrationPromotion(prepared.PromotionID, prepared.Revision, prepared.PrepareReceipt)
	require.NoError(t, err)
	assert.Equal(t, ImageIntegrationPromotionCommitted, committed.Phase)
	committedReplay, err := CommitImageIntegrationPromotion(prepared.PromotionID, prepared.Revision, prepared.PrepareReceipt)
	require.NoError(t, err)
	assert.Equal(t, committed.CommitReceipt, committedReplay.CommitReceipt)

	acked, publicURL, err := AckImageIntegrationPromotion(committed.PromotionID, committed.Revision, committed.CommitReceipt, "platform_"+uuid.NewString())
	require.NoError(t, err)
	assert.Equal(t, ImageIntegrationPromotionAcked, acked.Phase)
	assert.Equal(t, "https://images.example.test", publicURL)
	state, _, _, _, err := GetImageIntegrationSnapshot()
	require.NoError(t, err)
	assert.Equal(t, candidateResult.Candidate.Version, state.CurrentCandidateVersion)
	integrationReady, modelReady := ImageIntegrationSidebarReadiness(common.GetTimestamp())
	assert.True(t, integrationReady)
	assert.False(t, modelReady)

	now := common.GetTimestamp()
	readiness := ImageModelReadinessInput{
		EventID: uuid.NewString(), BodyDigest: imageProtocolDigest("readiness-1"),
		IntegrationRevision: 3, CatalogVersion: 8, EnabledModelCount: 1, Ready: true,
		GeneratedAt: now, ValidUntil: now + 600,
	}
	state, err = SaveImageModelReadiness(readiness)
	require.NoError(t, err)
	assert.Equal(t, int64(8), state.ModelCatalogVersion)
	integrationReady, modelReady = ImageIntegrationSidebarReadiness(now)
	assert.True(t, integrationReady)
	assert.True(t, modelReady)

	state, err = SaveImageModelReadiness(readiness)
	require.NoError(t, err)
	assert.Equal(t, readiness.EventID, state.ModelEventID)
	readiness.BodyDigest = imageProtocolDigest("changed")
	_, err = SaveImageModelReadiness(readiness)
	assert.ErrorIs(t, err, ErrImageIntegrationConflict)

	_, err = SaveImageIntegrationCandidate(ImageIntegrationCandidateInput{
		ModuleEnabled: true, ExpectedCurrentRevision: 3, ExpectedCandidateVersion: 0,
		SveltePublicURL: "https://images-next.example.test", HasServiceKeys: true,
		WebServiceKey: imageProtocolKey('a'), WorkerServiceKey: imageProtocolKey('b'),
	})
	assert.ErrorIs(t, err, ErrImageIntegrationServiceKeyRotationDeferred)
}

func TestImageIntegrationLocalAddressPromotionSupersedesExpiredDraft(t *testing.T) {
	setupImageIntegrationProtocolTest(t)
	now := common.GetTimestamp()
	webFingerprint := imageProtocolDigest("web-current")
	workerFingerprint := imageProtocolDigest("worker-current")
	installationID := uuid.NewString()
	currentOfferID := uuid.NewString()
	draftOfferID := uuid.NewString()
	currentURL := "https://images.example.test"
	require.NoError(t, DB.Create(&ImageIntegrationState{
		ID: 1, InstallationID: installationID, CurrentRevision: 2,
		CurrentCandidateVersion: 3, RevisionHighWater: 2, CandidateVersion: 4,
		CandidateHighWater: 4, CurrentKeyVersion: 1, KeyHighWater: 1,
		CurrentSvelteURL: currentURL, CurrentWebFingerprint: webFingerprint,
		CurrentWorkerFingerprint: workerFingerprint, CandidatePhase: ImageIntegrationCandidateDraft,
	}).Error)
	require.NoError(t, DB.Create(&ImageIntegrationCandidate{
		Version: 3, ExpectedCurrentRevision: 0, SveltePublicURL: currentURL,
		WebFingerprint: webFingerprint, WorkerFingerprint: workerFingerprint,
		KeyVersion: 1, Phase: ImageIntegrationCandidateAcked, OfferID: currentOfferID,
		ManifestDigest: imageProtocolDigest("current-manifest"), ExpiresAt: now + 600,
		CreatedAt: now, UpdatedAt: now,
	}).Error)
	require.NoError(t, DB.Create(&ImageIntegrationOfferOutbox{
		OfferID: currentOfferID, CandidateVersion: 3, Manifest: "{}",
		ManifestDigest: imageProtocolDigest("current-manifest"), State: ImageIntegrationOfferDelivered,
		DeliveredAt: now, CreatedAt: now, UpdatedAt: now,
	}).Error)
	require.NoError(t, DB.Create(&ImageIntegrationCandidate{
		Version: 4, ExpectedCurrentRevision: 2, SveltePublicURL: currentURL,
		WebFingerprint: webFingerprint, WorkerFingerprint: workerFingerprint,
		KeyVersion: 1, Phase: ImageIntegrationCandidateDraft, OfferID: draftOfferID,
		ManifestDigest: imageProtocolDigest("expired-draft"), ExpiresAt: now - 1,
		CreatedAt: now - 10, UpdatedAt: now - 10,
	}).Error)
	require.NoError(t, DB.Create(&ImageIntegrationOfferOutbox{
		OfferID: draftOfferID, CandidateVersion: 4, Manifest: "{}",
		ManifestDigest: imageProtocolDigest("expired-draft"), State: ImageIntegrationOfferDelivered,
		DeliveredAt: now - 10, CreatedAt: now - 10, UpdatedAt: now - 10,
	}).Error)

	probeState, probeCandidate, probeOffer, err := GetImageIntegrationProbeCandidate(3)
	require.NoError(t, err)
	assert.Equal(t, installationID, probeState.InstallationID)
	assert.Equal(t, int64(3), probeCandidate.Version)
	assert.Equal(t, currentOfferID, probeOffer.OfferID)

	var liveDraft ImageIntegrationCandidate
	require.NoError(t, DB.Where("version = ?", 4).First(&liveDraft).Error)
	liveDraft.ExpiresAt = now + 600
	require.NoError(t, DB.Save(&liveDraft).Error)
	_, _, _, err = GetImageIntegrationProbeCandidate(3)
	assert.ErrorIs(t, err, ErrImageIntegrationConflict)
	liveDraft.ExpiresAt = now - 1
	require.NoError(t, DB.Save(&liveDraft).Error)

	promotionInput := ImageIntegrationPromotionInput{
		PromotionID: uuid.NewString(), IntegrationRevision: 3, ExpectedCurrentRevision: 2,
		NewAPICandidateVersion: 3, PlatformCandidateVersion: 5,
		ImageInstallationID: uuid.NewString(), NewAPIInstallationID: installationID,
		NewAPIPublicURL: "https://new-api.example.test", NewAPIWebURL: "http://10.20.30.40:3000",
		NewAPIWorkerURL: "http://10.20.30.41:3000", ProtocolVersion: 1,
		SveltePublicURL: currentURL, CandidateDigest: imageProtocolDigest("local-address-change"),
		WebKeyFingerprint: webFingerprint, WorkerKeyFingerprint: workerFingerprint,
		PromotionNonce: base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{'n'}, 32)),
		ExpiresAt:      now + 600,
	}
	prepared, err := PrepareImageIntegrationPromotion(promotionInput)
	require.NoError(t, err)
	assert.Equal(t, ImageIntegrationPromotionPrepared, prepared.Phase)
	var superseded ImageIntegrationCandidate
	require.NoError(t, DB.Where("version = ?", 4).First(&superseded).Error)
	assert.Equal(t, ImageIntegrationCandidateSuperseded, superseded.Phase)
	var preparedState ImageIntegrationState
	require.NoError(t, DB.First(&preparedState, 1).Error)
	assert.Zero(t, preparedState.CandidateVersion)

	committed, err := CommitImageIntegrationPromotion(prepared.PromotionID, prepared.Revision, prepared.PrepareReceipt)
	require.NoError(t, err)
	acked, publicURL, err := AckImageIntegrationPromotion(
		committed.PromotionID, committed.Revision, committed.CommitReceipt, "platform_"+uuid.NewString(),
	)
	require.NoError(t, err)
	assert.Equal(t, ImageIntegrationPromotionAcked, acked.Phase)
	assert.Equal(t, currentURL, publicURL)
	var state ImageIntegrationState
	require.NoError(t, DB.First(&state, 1).Error)
	assert.Equal(t, int64(3), state.CurrentRevision)
	assert.Equal(t, int64(3), state.CurrentCandidateVersion)
	assert.Zero(t, state.CandidateVersion)
}

func TestImageModelReadinessHeartbeatAndRevisionFences(t *testing.T) {
	setupImageIntegrationProtocolTest(t)
	state, err := EnsureImageIntegrationState()
	require.NoError(t, err)
	state.CurrentRevision = 9
	state.RevisionHighWater = 9
	state.CurrentKeyVersion = 1
	state.CurrentSvelteURL = "https://images.example.test"
	state.CurrentWebFingerprint = imageProtocolDigest("web")
	state.CurrentWorkerFingerprint = imageProtocolDigest("worker")
	require.NoError(t, DB.Save(state).Error)
	now := common.GetTimestamp()
	first := ImageModelReadinessInput{
		EventID: uuid.NewString(), BodyDigest: imageProtocolDigest("first"), IntegrationRevision: 9,
		CatalogVersion: 4, EnabledModelCount: 2, Ready: true, GeneratedAt: now, ValidUntil: now + 300,
	}
	_, err = SaveImageModelReadiness(first)
	require.NoError(t, err)
	heartbeat := first
	heartbeat.EventID = uuid.NewString()
	heartbeat.BodyDigest = imageProtocolDigest("heartbeat")
	heartbeat.GeneratedAt = now + 60
	heartbeat.ValidUntil = now + 600
	updated, err := SaveImageModelReadiness(heartbeat)
	require.NoError(t, err)
	assert.Equal(t, heartbeat.EventID, updated.ModelEventID)
	assert.Equal(t, heartbeat.ValidUntil, updated.ModelValidUntil)

	wrongRevision := heartbeat
	wrongRevision.EventID = uuid.NewString()
	wrongRevision.BodyDigest = imageProtocolDigest("wrong-revision")
	wrongRevision.IntegrationRevision = 8
	_, err = SaveImageModelReadiness(wrongRevision)
	assert.ErrorIs(t, err, ErrImageIntegrationConflict)

	conflicting := heartbeat
	conflicting.EventID = uuid.NewString()
	conflicting.BodyDigest = imageProtocolDigest("conflicting")
	conflicting.EnabledModelCount = 0
	conflicting.Ready = false
	_, err = SaveImageModelReadiness(conflicting)
	assert.ErrorIs(t, err, ErrImageIntegrationConflict)

	assert.True(t, errors.Is(ErrImageIntegrationServiceKeyRotationDeferred, ErrImageIntegrationServiceKeyRotationDeferred))
	assert.Equal(t, "https://images.example.test", state.CurrentSvelteURL)
	assert.True(t, time.Unix(updated.ModelValidUntil, 0).After(time.Unix(now, 0)))
}
