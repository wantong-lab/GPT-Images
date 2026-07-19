package model

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	ImageIntegrationCandidateNone       = "none"
	ImageIntegrationCandidateDraft      = "draft"
	ImageIntegrationCandidatePrepared   = "prepared"
	ImageIntegrationCandidateCommitted  = "committed"
	ImageIntegrationCandidateAcked      = "acked"
	ImageIntegrationCandidateSuperseded = "superseded"

	ImageIntegrationOfferPending    = "pending"
	ImageIntegrationOfferDelivering = "delivering"
	ImageIntegrationOfferDelivered  = "delivered"
	ImageIntegrationOfferFailed     = "failed"

	ImageIntegrationPromotionPrepared  = "prepared"
	ImageIntegrationPromotionCommitted = "committed"
	ImageIntegrationPromotionAcked     = "acked"
	ImageIntegrationPromotionExpired   = "expired"
)

const (
	imageIntegrationSingletonID   = 1
	imageIntegrationSecretMaxSize = 4096
	imageIntegrationSecretMinSize = 43
	imageIntegrationOfferTTL      = 10 * time.Minute
)

var (
	ErrImageIntegrationConflict                   = errors.New("image integration state conflict")
	ErrImageIntegrationExpired                    = errors.New("image integration operation expired")
	ErrImageIntegrationPairingCandidateFrozen     = errors.New("image integration pairing candidate is frozen")
	ErrImageIntegrationServiceKeyRotationDeferred = errors.New("image integration service key rotation is unsupported")
	ErrImageIntegrationUnavailable                = errors.New("image integration is unavailable")
	imageIntegrationProtocolMutex                 sync.Mutex
	imageIntegrationDigestPattern                 = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
)

// ImageIntegrationState is the New API-owned current pointer and all monotonic
// high-water marks. ID is always 1 so every transition can lock one row.
type ImageIntegrationState struct {
	ID                       int    `gorm:"primaryKey;autoIncrement:false"`
	InstallationID           string `gorm:"type:varchar(36);not null;uniqueIndex"`
	CurrentRevision          int64  `gorm:"not null;default:0"`
	CurrentCandidateVersion  int64  `gorm:"not null;default:0"`
	RevisionHighWater        int64  `gorm:"not null;default:0"`
	CandidateVersion         int64  `gorm:"not null;default:0"`
	CandidateHighWater       int64  `gorm:"not null;default:0"`
	CurrentKeyVersion        int64  `gorm:"not null;default:0"`
	KeyHighWater             int64  `gorm:"not null;default:0"`
	CurrentSvelteURL         string `gorm:"type:text;not null;default:''"`
	CurrentWebFingerprint    string `gorm:"type:varchar(71);not null;default:''"`
	CurrentWorkerFingerprint string `gorm:"type:varchar(71);not null;default:''"`
	CandidatePhase           string `gorm:"type:varchar(32);not null;default:'none'"`
	ModelIntegrationRevision int64  `gorm:"not null;default:0"`
	ModelCatalogVersion      int64  `gorm:"not null;default:0"`
	ModelEnabledCount        int    `gorm:"not null;default:0"`
	ModelReady               bool   `gorm:"not null;default:false"`
	ModelGeneratedAt         int64  `gorm:"not null;default:0"`
	ModelValidUntil          int64  `gorm:"not null;default:0"`
	ModelEventID             string `gorm:"type:varchar(36);not null;default:''"`
	ModelEventDigest         string `gorm:"type:varchar(71);not null;default:''"`
	CreatedAt                int64  `gorm:"not null"`
	UpdatedAt                int64  `gorm:"not null"`
}

type ImageIntegrationCandidate struct {
	Version                 int64  `gorm:"primaryKey;autoIncrement:false"`
	ExpectedCurrentRevision int64  `gorm:"not null"`
	SveltePublicURL         string `gorm:"type:text;not null"`
	WebFingerprint          string `gorm:"type:varchar(71);not null"`
	WorkerFingerprint       string `gorm:"type:varchar(71);not null"`
	KeyVersion              int64  `gorm:"not null"`
	Phase                   string `gorm:"type:varchar(32);not null;index"`
	OfferID                 string `gorm:"type:varchar(36);not null;uniqueIndex"`
	ManifestDigest          string `gorm:"type:varchar(71);not null"`
	ExpiresAt               int64  `gorm:"not null;index"`
	CreatedAt               int64  `gorm:"not null"`
	UpdatedAt               int64  `gorm:"not null"`
}

type ImageIntegrationOfferOutbox struct {
	OfferID          string `gorm:"type:varchar(36);primaryKey"`
	CandidateVersion int64  `gorm:"not null;uniqueIndex"`
	Manifest         string `gorm:"type:text;not null"`
	ManifestDigest   string `gorm:"type:varchar(71);not null"`
	State            string `gorm:"type:varchar(32);not null;index"`
	AttemptCount     int    `gorm:"not null;default:0"`
	NextAttemptAt    int64  `gorm:"not null;index"`
	LeaseOwner       string `gorm:"type:varchar(128);not null;default:''"`
	LeaseExpiresAt   int64  `gorm:"not null;default:0;index"`
	ReceiptID        string `gorm:"type:varchar(128);not null;default:''"`
	DeliveredAt      int64  `gorm:"not null;default:0"`
	LastResultCode   string `gorm:"type:varchar(64);not null;default:''"`
	CreatedAt        int64  `gorm:"not null"`
	UpdatedAt        int64  `gorm:"not null"`
}

func (offer ImageIntegrationOfferOutbox) ReceiptIDOrOfferID() string {
	if offer.ReceiptID != "" {
		return offer.ReceiptID
	}
	return offer.OfferID
}

type ImageIntegrationPromotion struct {
	PromotionID              string `gorm:"type:varchar(36);primaryKey"`
	Revision                 int64  `gorm:"not null;uniqueIndex"`
	ExpectedCurrentRevision  int64  `gorm:"not null"`
	CandidateVersion         int64  `gorm:"not null;index"`
	PlatformCandidateVersion int64  `gorm:"not null"`
	CandidateDigest          string `gorm:"type:varchar(71);not null"`
	PromotionNonce           string `gorm:"type:varchar(128);not null"`
	IdentityDigest           string `gorm:"type:varchar(71);not null"`
	Phase                    string `gorm:"type:varchar(32);not null;index"`
	PrepareReceipt           string `gorm:"type:varchar(128);not null"`
	CommitReceipt            string `gorm:"type:varchar(128);not null;default:''"`
	Acknowledgement          string `gorm:"type:varchar(128);not null;default:''"`
	PlatformCommitReceipt    string `gorm:"type:varchar(128);not null;default:''"`
	ExpiresAt                int64  `gorm:"not null;index"`
	CommittedAt              int64  `gorm:"not null;default:0"`
	AcknowledgedAt           int64  `gorm:"not null;default:0"`
	CreatedAt                int64  `gorm:"not null"`
	UpdatedAt                int64  `gorm:"not null"`
}

type ImageModelReadinessEvent struct {
	EventID             string `gorm:"type:varchar(36);primaryKey"`
	BodyDigest          string `gorm:"type:varchar(71);not null"`
	IntegrationRevision int64  `gorm:"not null;index:idx_image_model_readiness_version"`
	CatalogVersion      int64  `gorm:"not null;index:idx_image_model_readiness_version"`
	EnabledModelCount   int    `gorm:"not null"`
	Ready               bool   `gorm:"not null"`
	GeneratedAt         int64  `gorm:"not null"`
	ValidUntil          int64  `gorm:"not null"`
	Applied             bool   `gorm:"not null"`
	CreatedAt           int64  `gorm:"not null"`
}

type ImageCandidateOfferManifest struct {
	OfferID                 string `json:"offer_id"`
	NewAPIInstallationID    string `json:"new_api_installation_id"`
	NewAPICandidateVersion  int64  `json:"new_api_candidate_version"`
	ExpectedCurrentRevision *int64 `json:"expected_current_revision"`
	SveltePublicURL         string `json:"svelte_public_url"`
	WebKeyFingerprint       string `json:"web_key_fingerprint"`
	WorkerKeyFingerprint    string `json:"worker_key_fingerprint"`
	CandidatePhase          string `json:"candidate_phase"`
	ExpiresAt               string `json:"expires_at"`
	ProtocolVersion         int    `json:"protocol_version"`
}

type ImageIntegrationCandidateInput struct {
	ModuleEnabled            bool
	ExpectedCurrentRevision  int64
	ExpectedCandidateVersion int64
	SveltePublicURL          string
	HasServiceKeys           bool
	WebServiceKey            []byte
	WorkerServiceKey         []byte
}

type ImageIntegrationCandidateResult struct {
	State     ImageIntegrationState
	Candidate ImageIntegrationCandidate
	Offer     ImageIntegrationOfferOutbox
	Sidebar   string
}

type ImageIntegrationPromotionInput struct {
	PromotionID              string
	IntegrationRevision      int64
	ExpectedCurrentRevision  int64
	ImageInstallationID      string
	NewAPICandidateVersion   int64
	NewAPIInstallationID     string
	PlatformCandidateVersion int64
	NewAPIPublicURL          string
	NewAPIWebURL             string
	NewAPIWorkerURL          string
	ProtocolVersion          int
	SveltePublicURL          string
	CandidateDigest          string
	WebKeyFingerprint        string
	WorkerKeyFingerprint     string
	PromotionNonce           string
	ExpiresAt                int64
}

type ImageModelReadinessInput struct {
	EventID             string
	BodyDigest          string
	IntegrationRevision int64
	CatalogVersion      int64
	EnabledModelCount   int
	Ready               bool
	GeneratedAt         int64
	ValidUntil          int64
}

func (state *ImageIntegrationState) BeforeCreate(_ *gorm.DB) error {
	now := common.GetTimestamp()
	if state.ID == 0 {
		state.ID = imageIntegrationSingletonID
	}
	if state.InstallationID == "" {
		state.InstallationID = uuid.NewString()
	}
	if state.CandidatePhase == "" {
		state.CandidatePhase = ImageIntegrationCandidateNone
	}
	if state.CreatedAt == 0 {
		state.CreatedAt = now
	}
	state.UpdatedAt = now
	return nil
}

func validImageIntegrationUUID(value string) bool {
	parsed, err := uuid.Parse(value)
	return err == nil && parsed != uuid.Nil && parsed.String() == value
}

func imageIntegrationFingerprint(secret []byte) string {
	digest := sha256.Sum256(secret)
	return "sha256:" + hex.EncodeToString(digest[:])
}

func validGeneratedImageServiceKey(secret []byte) bool {
	if len(secret) < imageIntegrationSecretMinSize || len(secret) > 256 || strings.TrimSpace(string(secret)) != string(secret) {
		return false
	}
	decoded, err := base64.RawURLEncoding.DecodeString(string(secret))
	return err == nil && len(decoded) >= 32
}

func imageIntegrationSecretRoot() (string, error) {
	root := os.Getenv("IMAGE_INTEGRATION_SECRET_DIR")
	if root == "" || !filepath.IsAbs(root) {
		return "", ErrImageIntegrationUnavailable
	}
	root = filepath.Clean(root)
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm()&0o022 != 0 {
		return "", ErrImageIntegrationUnavailable
	}
	return root, nil
}

func ImageIntegrationSecretPath(version int64, serviceName string) (string, error) {
	if version <= 0 || (serviceName != "web" && serviceName != "worker") {
		return "", ErrImageIntegrationUnavailable
	}
	root, err := imageIntegrationSecretRoot()
	if err != nil {
		return "", err
	}
	return filepath.Join(root, "candidates", fmt.Sprintf("v%020d", version), serviceName+".key"), nil
}

func ImageIntegrationCandidateSecretPath(candidateVersion int64, serviceName string) (string, error) {
	if DB == nil || candidateVersion <= 0 {
		return "", ErrImageIntegrationUnavailable
	}
	var candidate ImageIntegrationCandidate
	if err := DB.Select("key_version").Where("version = ?", candidateVersion).First(&candidate).Error; err != nil {
		return "", ErrImageIntegrationUnavailable
	}
	return ImageIntegrationSecretPath(candidate.KeyVersion, serviceName)
}

func fsyncImageIntegrationDirectory(path string) error {
	directory, err := os.Open(path)
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync()
}

func writeImageIntegrationSecret(path string, secret []byte) error {
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		return ErrImageIntegrationConflict
	}
	temporary := path + ".tmp-" + uuid.NewString()
	file, err := os.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	cleanup := true
	defer func() {
		_ = file.Close()
		if cleanup {
			_ = os.Remove(temporary)
		}
	}()
	if _, err := file.Write(secret); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := os.Rename(temporary, path); err != nil {
		return err
	}
	cleanup = false
	return fsyncImageIntegrationDirectory(filepath.Dir(path))
}

func writeImageIntegrationCandidateSecrets(version int64, webSecret []byte, workerSecret []byte) (string, error) {
	if !validGeneratedImageServiceKey(webSecret) || !validGeneratedImageServiceKey(workerSecret) || hmac.Equal(webSecret, workerSecret) {
		return "", ErrImageIntegrationConflict
	}
	root, err := imageIntegrationSecretRoot()
	if err != nil {
		return "", err
	}
	candidates := filepath.Join(root, "candidates")
	if err := os.Mkdir(candidates, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return "", err
	}
	if info, err := os.Lstat(candidates); err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm()&0o022 != 0 {
		return "", ErrImageIntegrationUnavailable
	}
	versionDirectory := filepath.Join(candidates, fmt.Sprintf("v%020d", version))
	if err := os.Mkdir(versionDirectory, 0o700); err != nil {
		return "", err
	}
	if err := fsyncImageIntegrationDirectory(candidates); err != nil {
		_ = os.Remove(versionDirectory)
		return "", err
	}
	webPath := filepath.Join(versionDirectory, "web.key")
	workerPath := filepath.Join(versionDirectory, "worker.key")
	if err := writeImageIntegrationSecret(webPath, webSecret); err != nil {
		_ = os.RemoveAll(versionDirectory)
		return "", err
	}
	if err := writeImageIntegrationSecret(workerPath, workerSecret); err != nil {
		_ = os.RemoveAll(versionDirectory)
		return "", err
	}
	return versionDirectory, nil
}

func removeImageIntegrationCandidateSecrets(version int64) {
	if version <= 0 {
		return
	}
	webPath, err := ImageIntegrationSecretPath(version, "web")
	if err != nil {
		return
	}
	directory := filepath.Dir(webPath)
	_ = os.Remove(filepath.Join(directory, "web.key"))
	_ = os.Remove(filepath.Join(directory, "worker.key"))
	_ = os.Remove(directory)
	_ = fsyncImageIntegrationDirectory(filepath.Dir(directory))
}

func EnsureImageIntegrationState() (*ImageIntegrationState, error) {
	if DB == nil {
		return nil, ErrImageIntegrationUnavailable
	}
	var state ImageIntegrationState
	err := DB.Where("id = ?", imageIntegrationSingletonID).First(&state).Error
	if err == nil {
		return &state, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	state = ImageIntegrationState{ID: imageIntegrationSingletonID}
	if err := DB.Create(&state).Error; err != nil {
		if loadErr := DB.Where("id = ?", imageIntegrationSingletonID).First(&state).Error; loadErr != nil {
			return nil, err
		}
	}
	return &state, nil
}

func lockImageIntegrationState(tx *gorm.DB) (*ImageIntegrationState, error) {
	var state ImageIntegrationState
	err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ?", imageIntegrationSingletonID).First(&state).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		state = ImageIntegrationState{ID: imageIntegrationSingletonID}
		if err := tx.Create(&state).Error; err != nil {
			return nil, err
		}
		return &state, nil
	}
	return &state, err
}

func imageIntegrationSidebarJSON(tx *gorm.DB, enabled bool) (string, error) {
	option := Option{Key: "SidebarModulesAdmin"}
	err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where(commonKeyCol+" = ?", option.Key).First(&option).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		common.OptionMapRWMutex.RLock()
		option.Value = common.OptionMap[option.Key]
		common.OptionMapRWMutex.RUnlock()
	} else if err != nil {
		return "", err
	}
	var sidebar map[string]interface{}
	if strings.TrimSpace(option.Value) != "" {
		if err := common.UnmarshalJsonStr(option.Value, &sidebar); err != nil {
			return "", err
		}
	}
	if sidebar == nil {
		sidebar = map[string]interface{}{}
	}
	chat, ok := sidebar["chat"].(map[string]interface{})
	if value, exists := sidebar["chat"]; exists && !ok && value != nil {
		return "", ErrImageIntegrationConflict
	}
	if chat == nil {
		chat = map[string]interface{}{}
	}
	chat["image_generation"] = enabled
	sidebar["chat"] = chat
	encoded, err := common.Marshal(sidebar)
	if err != nil {
		return "", err
	}
	option.Value = string(encoded)
	if err := tx.Save(&option).Error; err != nil {
		return "", err
	}
	return option.Value, nil
}

func candidateManifestDigest(manifest ImageCandidateOfferManifest) (string, string, error) {
	encoded, err := json.Marshal(manifest)
	if err != nil {
		return "", "", err
	}
	digest := sha256.Sum256(encoded)
	return string(encoded), "sha256:" + hex.EncodeToString(digest[:]), nil
}

func nullableImageIntegrationRevision(value int64) *int64 {
	if value <= 0 {
		return nil
	}
	result := value
	return &result
}

func SaveImageIntegrationCandidate(input ImageIntegrationCandidateInput) (*ImageIntegrationCandidateResult, error) {
	imageIntegrationProtocolMutex.Lock()
	defer imageIntegrationProtocolMutex.Unlock()
	if DB == nil || input.ExpectedCurrentRevision < 0 || input.ExpectedCandidateVersion < 0 || strings.TrimSpace(input.SveltePublicURL) == "" {
		return nil, ErrImageIntegrationConflict
	}
	var result ImageIntegrationCandidateResult
	var createdSecretVersion int64
	var supersededKeyVersion int64
	err := DB.Transaction(func(tx *gorm.DB) error {
		state, err := lockImageIntegrationState(tx)
		if err != nil {
			return err
		}
		if state.CurrentRevision != input.ExpectedCurrentRevision || state.CandidateVersion != input.ExpectedCandidateVersion {
			return ErrImageIntegrationConflict
		}
		var existingCandidate *ImageIntegrationCandidate
		if state.CandidateVersion > 0 {
			var loaded ImageIntegrationCandidate
			if err := tx.Where("version = ?", state.CandidateVersion).First(&loaded).Error; err == nil {
				existingCandidate = &loaded
			}
		}
		if state.CurrentRevision > 0 || state.CurrentKeyVersion > 0 || state.KeyHighWater > 0 {
			if input.HasServiceKeys {
				return ErrImageIntegrationServiceKeyRotationDeferred
			}
		} else {
			if state.CandidatePhase == ImageIntegrationCandidatePrepared || state.CandidatePhase == ImageIntegrationCandidateCommitted ||
				(existingCandidate != nil && existingCandidate.Phase != ImageIntegrationCandidateDraft && existingCandidate.Phase != ImageIntegrationCandidateSuperseded) {
				return ErrImageIntegrationPairingCandidateFrozen
			}
			if !input.HasServiceKeys && existingCandidate == nil {
				return ErrImageIntegrationConflict
			}
		}
		newVersion := state.CandidateHighWater + 1
		keyVersion := state.CurrentKeyVersion
		webFingerprint := state.CurrentWebFingerprint
		workerFingerprint := state.CurrentWorkerFingerprint
		if input.HasServiceKeys {
			if _, err := writeImageIntegrationCandidateSecrets(newVersion, input.WebServiceKey, input.WorkerServiceKey); err != nil {
				return err
			}
			createdSecretVersion = newVersion
			keyVersion = newVersion
			webFingerprint = imageIntegrationFingerprint(input.WebServiceKey)
			workerFingerprint = imageIntegrationFingerprint(input.WorkerServiceKey)
		} else if existingCandidate != nil {
			keyVersion = existingCandidate.KeyVersion
			webFingerprint = existingCandidate.WebFingerprint
			workerFingerprint = existingCandidate.WorkerFingerprint
		}
		if keyVersion <= 0 || !imageIntegrationDigestPattern.MatchString(webFingerprint) || !imageIntegrationDigestPattern.MatchString(workerFingerprint) {
			return ErrImageIntegrationUnavailable
		}
		now := common.GetTimestamp()
		offerID := uuid.NewString()
		manifest := ImageCandidateOfferManifest{
			OfferID: offerID, NewAPIInstallationID: state.InstallationID,
			NewAPICandidateVersion: newVersion, ExpectedCurrentRevision: nullableImageIntegrationRevision(state.CurrentRevision),
			SveltePublicURL: input.SveltePublicURL, WebKeyFingerprint: strings.TrimPrefix(webFingerprint, "sha256:"),
			WorkerKeyFingerprint: strings.TrimPrefix(workerFingerprint, "sha256:"), CandidatePhase: ImageIntegrationCandidateDraft,
			ExpiresAt: time.Unix(now, 0).Add(imageIntegrationOfferTTL).UTC().Format(time.RFC3339), ProtocolVersion: 1,
		}
		manifestJSON, manifestDigest, err := candidateManifestDigest(manifest)
		if err != nil {
			return err
		}
		candidate := ImageIntegrationCandidate{
			Version: newVersion, ExpectedCurrentRevision: state.CurrentRevision,
			SveltePublicURL: input.SveltePublicURL, WebFingerprint: webFingerprint,
			WorkerFingerprint: workerFingerprint, KeyVersion: keyVersion,
			Phase: ImageIntegrationCandidateDraft, OfferID: offerID,
			ManifestDigest: manifestDigest, ExpiresAt: now + int64(imageIntegrationOfferTTL/time.Second),
			CreatedAt: now, UpdatedAt: now,
		}
		offer := ImageIntegrationOfferOutbox{
			OfferID: offerID, CandidateVersion: newVersion, Manifest: manifestJSON,
			ManifestDigest: manifestDigest, State: ImageIntegrationOfferPending,
			NextAttemptAt: now, CreatedAt: now, UpdatedAt: now,
		}
		if state.CandidateVersion > 0 {
			var old ImageIntegrationCandidate
			if err := tx.Where("version = ?", state.CandidateVersion).First(&old).Error; err == nil {
				if old.Phase != ImageIntegrationCandidateDraft {
					return ErrImageIntegrationPairingCandidateFrozen
				}
				supersededKeyVersion = old.KeyVersion
				if err := tx.Model(&old).Updates(map[string]interface{}{"phase": ImageIntegrationCandidateSuperseded, "updated_at": now}).Error; err != nil {
					return err
				}
			}
		}
		if err := tx.Create(&candidate).Error; err != nil {
			return err
		}
		if err := tx.Create(&offer).Error; err != nil {
			return err
		}
		sidebar, err := imageIntegrationSidebarJSON(tx, input.ModuleEnabled)
		if err != nil {
			return err
		}
		state.CandidateVersion = newVersion
		state.CandidateHighWater = newVersion
		state.CandidatePhase = ImageIntegrationCandidateDraft
		state.UpdatedAt = now
		if err := tx.Save(state).Error; err != nil {
			return err
		}
		result = ImageIntegrationCandidateResult{State: *state, Candidate: candidate, Offer: offer, Sidebar: sidebar}
		return nil
	})
	clear(input.WebServiceKey)
	clear(input.WorkerServiceKey)
	if err != nil {
		if createdSecretVersion > 0 {
			removeImageIntegrationCandidateSecrets(createdSecretVersion)
		}
		return nil, err
	}
	if supersededKeyVersion > 0 && supersededKeyVersion != result.State.CurrentKeyVersion && supersededKeyVersion != result.Candidate.KeyVersion {
		removeImageIntegrationCandidateSecrets(supersededKeyVersion)
	}
	common.OptionMapRWMutex.Lock()
	common.OptionMap["SidebarModulesAdmin"] = result.Sidebar
	common.OptionMapRWMutex.Unlock()
	return &result, nil
}

func GetImageIntegrationSnapshot() (*ImageIntegrationState, *ImageIntegrationCandidate, *ImageIntegrationOfferOutbox, *ImageIntegrationPromotion, error) {
	state, err := EnsureImageIntegrationState()
	if err != nil {
		return nil, nil, nil, nil, err
	}
	var candidate *ImageIntegrationCandidate
	var offer *ImageIntegrationOfferOutbox
	var promotion *ImageIntegrationPromotion
	if state.CandidateVersion > 0 {
		var loaded ImageIntegrationCandidate
		if err := DB.Where("version = ?", state.CandidateVersion).First(&loaded).Error; err == nil {
			candidate = &loaded
			var loadedOffer ImageIntegrationOfferOutbox
			if err := DB.Where("offer_id = ?", loaded.OfferID).First(&loadedOffer).Error; err == nil {
				offer = &loadedOffer
			}
		}
	}
	var loadedPromotion ImageIntegrationPromotion
	if err := DB.Where("phase IN ?", []string{ImageIntegrationPromotionPrepared, ImageIntegrationPromotionCommitted}).Order("revision desc").First(&loadedPromotion).Error; err == nil {
		promotion = &loadedPromotion
	}
	return state, candidate, offer, promotion, nil
}

// GetImageIntegrationProbeCandidate resolves the candidate named by a
// promotion probe. A local platform address change is based on the last
// acknowledged New API candidate, so an expired draft must not hide that
// candidate during the probe phase.
func GetImageIntegrationProbeCandidate(candidateVersion int64) (*ImageIntegrationState, *ImageIntegrationCandidate, *ImageIntegrationOfferOutbox, error) {
	if candidateVersion <= 0 {
		return nil, nil, nil, ErrImageIntegrationConflict
	}
	state, candidate, offer, _, err := GetImageIntegrationSnapshot()
	if err != nil {
		return nil, nil, nil, err
	}
	if state.CandidateVersion == candidateVersion {
		if candidate == nil || offer == nil {
			return nil, nil, nil, ErrImageIntegrationUnavailable
		}
		return state, candidate, offer, nil
	}
	if candidateVersion != state.CurrentCandidateVersion || state.CurrentCandidateVersion <= 0 {
		return nil, nil, nil, ErrImageIntegrationConflict
	}
	if state.CandidateVersion > 0 && (candidate == nil || candidate.Phase != ImageIntegrationCandidateDraft || candidate.ExpiresAt > common.GetTimestamp()) {
		return nil, nil, nil, ErrImageIntegrationConflict
	}

	var currentCandidate ImageIntegrationCandidate
	if err := DB.Where("version = ?", candidateVersion).First(&currentCandidate).Error; err != nil {
		return nil, nil, nil, err
	}
	if currentCandidate.Phase != ImageIntegrationCandidateAcked {
		return nil, nil, nil, ErrImageIntegrationConflict
	}
	var currentOffer ImageIntegrationOfferOutbox
	if err := DB.Where("offer_id = ?", currentCandidate.OfferID).First(&currentOffer).Error; err != nil {
		return nil, nil, nil, err
	}
	return state, &currentCandidate, &currentOffer, nil
}

func ImageIntegrationAuthentication(serviceName string, path string, revision int64) (string, error) {
	state, err := EnsureImageIntegrationState()
	if err != nil {
		return "", err
	}
	isPromotionPath := path == "/api/image-internal/v1/integration/probe/web" ||
		path == "/api/image-internal/v1/integration/probe/worker" ||
		path == "/api/image-internal/v1/integration/prepare" ||
		path == "/api/image-internal/v1/integration/commit" ||
		path == "/api/image-internal/v1/integration/status" ||
		path == "/api/image-internal/v1/integration/ack"
	keyVersion := state.CurrentKeyVersion
	if state.CurrentRevision > 0 {
		if !isPromotionPath && revision != state.CurrentRevision {
			return "", ErrImageIntegrationConflict
		}
		if isPromotionPath && revision <= 0 {
			return "", ErrImageIntegrationConflict
		}
	} else {
		if !isPromotionPath || revision <= 0 {
			return "", ErrImageIntegrationConflict
		}
		var candidate ImageIntegrationCandidate
		if state.CandidateVersion > 0 {
			if err := DB.Where("version = ?", state.CandidateVersion).First(&candidate).Error; err == nil {
				keyVersion = candidate.KeyVersion
			} else {
				return "", ErrImageIntegrationUnavailable
			}
		} else if state.KeyHighWater > 0 {
			keyVersion = state.KeyHighWater
		} else {
			return "", ErrImageIntegrationUnavailable
		}
	}
	return ImageIntegrationSecretPath(keyVersion, serviceName)
}

func ImageIntegrationCurrentKeyPath(serviceName string) (string, error) {
	state, err := EnsureImageIntegrationState()
	if err != nil || state.CurrentKeyVersion <= 0 || state.CurrentRevision <= 0 {
		return "", ErrImageIntegrationUnavailable
	}
	return ImageIntegrationSecretPath(state.CurrentKeyVersion, serviceName)
}

func ImageIntegrationSidebarReadiness(now int64) (bool, bool) {
	state, err := EnsureImageIntegrationState()
	if err != nil {
		return false, false
	}
	integrationReady := state.CurrentRevision > 0 && state.CurrentKeyVersion > 0 && state.CurrentSvelteURL != "" &&
		imageIntegrationDigestPattern.MatchString(state.CurrentWebFingerprint) && imageIntegrationDigestPattern.MatchString(state.CurrentWorkerFingerprint)
	modelReady := integrationReady && state.ModelIntegrationRevision == state.CurrentRevision && state.ModelReady &&
		state.ModelEnabledCount > 0 && state.ModelValidUntil > now
	return integrationReady, modelReady
}

// BootstrapImageIntegrationState is a migration-safe compatibility helper for
// tests and existing rc.20 installs. It backfills the singleton row without
// changing an acknowledged pointer or any user-facing option.
func BootstrapImageIntegrationState() error {
	_, err := EnsureImageIntegrationState()
	return err
}

func ClaimImageIntegrationOffer(owner string, now int64, leaseSeconds int64) (*ImageIntegrationOfferOutbox, error) {
	if owner == "" || leaseSeconds <= 0 {
		return nil, ErrImageIntegrationConflict
	}
	var claimed *ImageIntegrationOfferOutbox
	err := DB.Transaction(func(tx *gorm.DB) error {
		var offer ImageIntegrationOfferOutbox
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("(state = ? AND next_attempt_at <= ?) OR (state = ? AND lease_expires_at <= ?)",
				ImageIntegrationOfferPending, now, ImageIntegrationOfferDelivering, now).
			Order("created_at asc").First(&offer).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		offer.State = ImageIntegrationOfferDelivering
		offer.LeaseOwner = owner
		offer.LeaseExpiresAt = now + leaseSeconds
		offer.UpdatedAt = now
		if err := tx.Save(&offer).Error; err != nil {
			return err
		}
		claimed = &offer
		return nil
	})
	return claimed, err
}

func HasPendingImageIntegrationOffers() bool {
	if DB == nil {
		return false
	}
	var count int64
	now := common.GetTimestamp()
	err := DB.Model(&ImageIntegrationOfferOutbox{}).
		Where("(state = ? AND next_attempt_at <= ?) OR (state = ? AND lease_expires_at <= ?)",
			ImageIntegrationOfferPending, now, ImageIntegrationOfferDelivering, now).
		Limit(1).Count(&count).Error
	return err == nil && count > 0
}

func FinishImageIntegrationOffer(offerID string, owner string, delivered bool, permanent bool, receiptID string, resultCode string, now int64) error {
	updates := map[string]interface{}{
		"attempt_count": gorm.Expr("attempt_count + 1"), "lease_owner": "", "lease_expires_at": 0,
		"last_result_code": resultCode, "updated_at": now,
	}
	if delivered {
		updates["state"] = ImageIntegrationOfferDelivered
		updates["receipt_id"] = receiptID
		updates["delivered_at"] = now
	} else if permanent {
		updates["state"] = ImageIntegrationOfferFailed
	} else {
		updates["state"] = ImageIntegrationOfferPending
		updates["next_attempt_at"] = now + 30
	}
	result := DB.Model(&ImageIntegrationOfferOutbox{}).
		Where("offer_id = ? AND state = ? AND lease_owner = ?", offerID, ImageIntegrationOfferDelivering, owner).
		Updates(updates)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrImageIntegrationConflict
	}
	return nil
}

func promotionIdentityDigest(input ImageIntegrationPromotionInput) (string, error) {
	encoded, err := json.Marshal(input)
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(encoded)
	return "sha256:" + hex.EncodeToString(digest[:]), nil
}

func PrepareImageIntegrationPromotion(input ImageIntegrationPromotionInput) (*ImageIntegrationPromotion, error) {
	if !validImageIntegrationUUID(input.PromotionID) || input.IntegrationRevision <= 0 || input.NewAPICandidateVersion <= 0 ||
		input.PlatformCandidateVersion <= 0 || input.ProtocolVersion != 1 ||
		!validImageIntegrationUUID(input.ImageInstallationID) || !validImageIntegrationUUID(input.NewAPIInstallationID) ||
		strings.TrimSpace(input.NewAPIPublicURL) == "" || strings.TrimSpace(input.NewAPIWebURL) == "" ||
		strings.TrimSpace(input.NewAPIWorkerURL) == "" || strings.TrimSpace(input.SveltePublicURL) == "" ||
		!imageIntegrationDigestPattern.MatchString(input.CandidateDigest) ||
		!imageIntegrationDigestPattern.MatchString(input.WebKeyFingerprint) || !imageIntegrationDigestPattern.MatchString(input.WorkerKeyFingerprint) ||
		len(input.PromotionNonce) < 43 || input.ExpiresAt <= common.GetTimestamp() {
		return nil, ErrImageIntegrationConflict
	}
	identityDigest, err := promotionIdentityDigest(input)
	if err != nil {
		return nil, err
	}
	var result ImageIntegrationPromotion
	err = DB.Transaction(func(tx *gorm.DB) error {
		var existing ImageIntegrationPromotion
		if err := tx.Where("promotion_id = ?", input.PromotionID).First(&existing).Error; err == nil {
			if existing.IdentityDigest != identityDigest {
				return ErrImageIntegrationConflict
			}
			result = existing
			return nil
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		state, err := lockImageIntegrationState(tx)
		if err != nil {
			return err
		}
		if state.CurrentRevision != input.ExpectedCurrentRevision ||
			state.InstallationID != input.NewAPIInstallationID || input.IntegrationRevision <= state.RevisionHighWater {
			return ErrImageIntegrationConflict
		}
		// A local Svelte address change uses the last acknowledged New API
		// candidate. It must not be blocked by an expired, never-committed draft
		// left behind by an earlier settings save. A live draft or any prepared /
		// committed candidate remains a real concurrent promotion and conflicts.
		usingCurrentCandidate := input.NewAPICandidateVersion == state.CurrentCandidateVersion && state.CurrentCandidateVersion > 0
		if usingCurrentCandidate {
			if state.CandidateVersion > 0 {
				var pending ImageIntegrationCandidate
				if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("version = ?", state.CandidateVersion).First(&pending).Error; err != nil {
					return err
				}
				if pending.Phase != ImageIntegrationCandidateDraft || pending.ExpiresAt > common.GetTimestamp() {
					return ErrImageIntegrationConflict
				}
				if err := tx.Model(&pending).Updates(map[string]interface{}{"phase": ImageIntegrationCandidateSuperseded, "updated_at": common.GetTimestamp()}).Error; err != nil {
					return err
				}
				state.CandidateVersion = 0
				state.CandidatePhase = ImageIntegrationCandidateNone
				state.UpdatedAt = common.GetTimestamp()
				if err := tx.Save(state).Error; err != nil {
					return err
				}
			}
		} else if state.CandidateVersion != input.NewAPICandidateVersion {
			return ErrImageIntegrationConflict
		}
		now := common.GetTimestamp()
		var expiredPromotions []ImageIntegrationPromotion
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("phase = ? AND expires_at <= ?", ImageIntegrationPromotionPrepared, now).
			Find(&expiredPromotions).Error; err != nil {
			return err
		}
		for index := range expiredPromotions {
			if err := tx.Model(&expiredPromotions[index]).Updates(map[string]interface{}{
				"phase": ImageIntegrationPromotionExpired, "updated_at": now,
			}).Error; err != nil {
				return err
			}
		}
		var unresolved int64
		if err := tx.Model(&ImageIntegrationPromotion{}).Where("phase IN ?", []string{ImageIntegrationPromotionPrepared, ImageIntegrationPromotionCommitted}).Count(&unresolved).Error; err != nil || unresolved != 0 {
			return ErrImageIntegrationConflict
		}
		var candidate ImageIntegrationCandidate
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("version = ?", input.NewAPICandidateVersion).First(&candidate).Error; err != nil {
			return err
		}
		var offer ImageIntegrationOfferOutbox
		if err := tx.Where("offer_id = ?", candidate.OfferID).First(&offer).Error; err != nil || offer.State != ImageIntegrationOfferDelivered {
			return ErrImageIntegrationConflict
		}
		if (!usingCurrentCandidate && candidate.ExpectedCurrentRevision != input.ExpectedCurrentRevision) ||
			(usingCurrentCandidate && (candidate.Version != state.CurrentCandidateVersion || candidate.Phase != ImageIntegrationCandidateAcked)) ||
			candidate.SveltePublicURL != input.SveltePublicURL ||
			candidate.WebFingerprint != input.WebKeyFingerprint ||
			candidate.WorkerFingerprint != input.WorkerKeyFingerprint {
			return ErrImageIntegrationConflict
		}
		result = ImageIntegrationPromotion{
			PromotionID: input.PromotionID, Revision: input.IntegrationRevision,
			ExpectedCurrentRevision: input.ExpectedCurrentRevision, CandidateVersion: input.NewAPICandidateVersion,
			PlatformCandidateVersion: input.PlatformCandidateVersion, CandidateDigest: input.CandidateDigest,
			PromotionNonce: input.PromotionNonce, IdentityDigest: identityDigest,
			Phase: ImageIntegrationPromotionPrepared, PrepareReceipt: uuid.NewString(),
			ExpiresAt: input.ExpiresAt, CreatedAt: now, UpdatedAt: now,
		}
		if err := tx.Create(&result).Error; err != nil {
			return err
		}
		candidate.Phase = ImageIntegrationCandidatePrepared
		candidate.UpdatedAt = now
		if err := tx.Save(&candidate).Error; err != nil {
			return err
		}
		state.RevisionHighWater = input.IntegrationRevision
		state.CandidatePhase = ImageIntegrationCandidatePrepared
		if state.CurrentRevision == 0 {
			state.KeyHighWater = candidate.KeyVersion
		}
		state.UpdatedAt = now
		return tx.Save(state).Error
	})
	return &result, err
}

func loadPromotionForTransition(tx *gorm.DB, promotionID string, revision int64) (*ImageIntegrationPromotion, error) {
	var promotion ImageIntegrationPromotion
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("promotion_id = ? AND revision = ?", promotionID, revision).First(&promotion).Error; err != nil {
		return nil, err
	}
	return &promotion, nil
}

func CommitImageIntegrationPromotion(promotionID string, revision int64, prepareReceipt string) (*ImageIntegrationPromotion, error) {
	var result ImageIntegrationPromotion
	err := DB.Transaction(func(tx *gorm.DB) error {
		promotion, err := loadPromotionForTransition(tx, promotionID, revision)
		if err != nil {
			return err
		}
		if promotion.PrepareReceipt != prepareReceipt {
			return ErrImageIntegrationConflict
		}
		if promotion.Phase == ImageIntegrationPromotionCommitted || promotion.Phase == ImageIntegrationPromotionAcked {
			result = *promotion
			return nil
		}
		if promotion.Phase != ImageIntegrationPromotionPrepared {
			return ErrImageIntegrationConflict
		}
		if promotion.ExpiresAt <= common.GetTimestamp() {
			return ErrImageIntegrationExpired
		}
		now := common.GetTimestamp()
		promotion.Phase = ImageIntegrationPromotionCommitted
		promotion.CommitReceipt = uuid.NewString()
		promotion.CommittedAt = now
		promotion.UpdatedAt = now
		if err := tx.Save(promotion).Error; err != nil {
			return err
		}
		if err := tx.Model(&ImageIntegrationCandidate{}).Where("version = ?", promotion.CandidateVersion).
			Updates(map[string]interface{}{"phase": ImageIntegrationCandidateCommitted, "updated_at": now}).Error; err != nil {
			return err
		}
		if err := tx.Model(&ImageIntegrationState{}).Where("id = ?", imageIntegrationSingletonID).
			Updates(map[string]interface{}{"candidate_phase": ImageIntegrationCandidateCommitted, "updated_at": now}).Error; err != nil {
			return err
		}
		result = *promotion
		return nil
	})
	return &result, err
}

func GetImageIntegrationPromotion(promotionID string, revision int64) (*ImageIntegrationPromotion, error) {
	var promotion ImageIntegrationPromotion
	err := DB.Where("promotion_id = ? AND revision = ?", promotionID, revision).First(&promotion).Error
	return &promotion, err
}

func AckImageIntegrationPromotion(promotionID string, revision int64, commitReceipt string, platformCommitReceipt string) (*ImageIntegrationPromotion, string, error) {
	var result ImageIntegrationPromotion
	var publicURL string
	err := DB.Transaction(func(tx *gorm.DB) error {
		promotion, err := loadPromotionForTransition(tx, promotionID, revision)
		if err != nil {
			return err
		}
		if promotion.CommitReceipt != commitReceipt || strings.TrimSpace(platformCommitReceipt) == "" {
			return ErrImageIntegrationConflict
		}
		if promotion.Phase == ImageIntegrationPromotionAcked {
			if promotion.PlatformCommitReceipt != platformCommitReceipt {
				return ErrImageIntegrationConflict
			}
			result = *promotion
			var state ImageIntegrationState
			if err := tx.Where("id = ?", imageIntegrationSingletonID).First(&state).Error; err != nil {
				return err
			}
			publicURL = state.CurrentSvelteURL
			return nil
		}
		if promotion.Phase != ImageIntegrationPromotionCommitted {
			return ErrImageIntegrationConflict
		}
		state, err := lockImageIntegrationState(tx)
		if err != nil {
			return err
		}
		if state.CurrentRevision != promotion.ExpectedCurrentRevision ||
			(promotion.CandidateVersion != state.CurrentCandidateVersion && state.CandidateVersion != promotion.CandidateVersion) {
			return ErrImageIntegrationConflict
		}
		var candidate ImageIntegrationCandidate
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("version = ?", promotion.CandidateVersion).First(&candidate).Error; err != nil {
			return err
		}
		now := common.GetTimestamp()
		promotion.Phase = ImageIntegrationPromotionAcked
		promotion.Acknowledgement = uuid.NewString()
		promotion.PlatformCommitReceipt = platformCommitReceipt
		promotion.AcknowledgedAt = now
		promotion.UpdatedAt = now
		if err := tx.Save(promotion).Error; err != nil {
			return err
		}
		candidate.Phase = ImageIntegrationCandidateAcked
		candidate.UpdatedAt = now
		if err := tx.Save(&candidate).Error; err != nil {
			return err
		}
		state.CurrentRevision = promotion.Revision
		state.CurrentCandidateVersion = promotion.CandidateVersion
		state.CurrentKeyVersion = candidate.KeyVersion
		state.CurrentSvelteURL = candidate.SveltePublicURL
		state.CurrentWebFingerprint = candidate.WebFingerprint
		state.CurrentWorkerFingerprint = candidate.WorkerFingerprint
		state.CandidateVersion = 0
		state.CandidatePhase = ImageIntegrationCandidateNone
		state.ModelIntegrationRevision = promotion.Revision
		state.ModelCatalogVersion = 0
		state.ModelEnabledCount = 0
		state.ModelReady = false
		state.ModelGeneratedAt = 0
		state.ModelValidUntil = 0
		state.ModelEventID = ""
		state.ModelEventDigest = ""
		state.UpdatedAt = now
		if err := tx.Save(state).Error; err != nil {
			return err
		}
		option := Option{Key: "ImageGenerationPublicUrl", Value: candidate.SveltePublicURL}
		if err := tx.Where(commonKeyCol+" = ?", option.Key).Assign(Option{Value: option.Value}).FirstOrCreate(&option).Error; err != nil {
			return err
		}
		publicURL = candidate.SveltePublicURL
		result = *promotion
		return nil
	})
	if err == nil {
		common.OptionMapRWMutex.Lock()
		common.OptionMap["ImageGenerationPublicUrl"] = publicURL
		common.OptionMapRWMutex.Unlock()
	}
	return &result, publicURL, err
}

func SaveImageModelReadiness(input ImageModelReadinessInput) (*ImageIntegrationState, error) {
	if !validImageIntegrationUUID(input.EventID) || !imageIntegrationDigestPattern.MatchString(input.BodyDigest) ||
		input.IntegrationRevision <= 0 || input.CatalogVersion < 0 || input.EnabledModelCount < 0 ||
		input.Ready != (input.EnabledModelCount > 0) || input.ValidUntil <= input.GeneratedAt {
		return nil, ErrImageIntegrationConflict
	}
	var result ImageIntegrationState
	err := DB.Transaction(func(tx *gorm.DB) error {
		state, err := lockImageIntegrationState(tx)
		if err != nil {
			return err
		}
		if state.CurrentRevision != input.IntegrationRevision {
			return ErrImageIntegrationConflict
		}
		var existing ImageModelReadinessEvent
		if err := tx.Where("event_id = ?", input.EventID).First(&existing).Error; err == nil {
			if existing.BodyDigest != input.BodyDigest {
				return ErrImageIntegrationConflict
			}
			result = *state
			return nil
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if input.CatalogVersion == state.ModelCatalogVersion && state.ModelIntegrationRevision == input.IntegrationRevision &&
			(state.ModelReady != input.Ready || state.ModelEnabledCount != input.EnabledModelCount) {
			return ErrImageIntegrationConflict
		}
		applied := input.CatalogVersion >= state.ModelCatalogVersion
		event := ImageModelReadinessEvent{
			EventID: input.EventID, BodyDigest: input.BodyDigest, IntegrationRevision: input.IntegrationRevision,
			CatalogVersion: input.CatalogVersion, EnabledModelCount: input.EnabledModelCount, Ready: input.Ready,
			GeneratedAt: input.GeneratedAt, ValidUntil: input.ValidUntil, Applied: applied, CreatedAt: common.GetTimestamp(),
		}
		if err := tx.Create(&event).Error; err != nil {
			return err
		}
		if applied {
			state.ModelIntegrationRevision = input.IntegrationRevision
			state.ModelCatalogVersion = input.CatalogVersion
			state.ModelEnabledCount = input.EnabledModelCount
			state.ModelReady = input.Ready
			state.ModelGeneratedAt = input.GeneratedAt
			state.ModelValidUntil = input.ValidUntil
			state.ModelEventID = input.EventID
			state.ModelEventDigest = input.BodyDigest
			state.UpdatedAt = common.GetTimestamp()
			if err := tx.Save(state).Error; err != nil {
				return err
			}
		}
		result = *state
		return nil
	})
	return &result, err
}

func ReadImageIntegrationSecret(path string) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, ErrImageIntegrationUnavailable
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() < imageIntegrationSecretMinSize || info.Size() > imageIntegrationSecretMaxSize || info.Mode().Perm()&0o022 != 0 {
		return nil, ErrImageIntegrationUnavailable
	}
	secret, err := io.ReadAll(io.LimitReader(file, imageIntegrationSecretMaxSize+1))
	if err != nil || len(secret) < imageIntegrationSecretMinSize || len(secret) > imageIntegrationSecretMaxSize {
		clear(secret)
		return nil, ErrImageIntegrationUnavailable
	}
	return secret, nil
}
