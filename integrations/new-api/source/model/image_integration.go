package model

import (
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const imageBillingRowLimit = 256

const (
	imageBillingHandlerLeaseSeconds  = int64(5 * 60)
	imageBillingRecoveryDelaySeconds = int64(60)
)

const (
	imageBillingActionRefund     = "refund"
	imageBillingActionSettlement = "settlement"
	imageBillingStatusApplied    = "applied"
	imageBillingStatusCompleted  = "completed"
	imageBillingStatusFinalizing = "finalizing"
	imageBillingStatusPending    = "pending"
	imageBillingStatusReserved   = "reserved"
)

var imageIntegrationOptionMutex sync.Mutex

var (
	ErrImageBillingReservationExists       = errors.New("image billing reservation already exists")
	ErrImageBillingSubscriptionUnavailable = errors.New("image billing subscription is unavailable")
	ErrImageBillingTokenQuotaInsufficient  = errors.New("image billing token quota is insufficient")
	ErrImageBillingUserQuotaInsufficient   = errors.New("image billing user quota is insufficient")
)

type ImageBillingSummary struct {
	ConsumeQuota int64
	CreatedAt    int64
	Found        bool
	ModelName    string
	NetQuota     int64
	RefundQuota  int64
}

// ImageBillingCompletion is a durable fence written only after a bound image
// relay has finished all synchronous billing work. The composite primary key
// also makes the completion write idempotent.
type ImageBillingCompletion struct {
	RequestID   string `gorm:"column:request_id;type:varchar(64);primaryKey"`
	UserID      int    `gorm:"column:user_id;primaryKey;autoIncrement:false"`
	TokenID     int    `gorm:"column:token_id;primaryKey;autoIncrement:false"`
	CompletedAt int64  `gorm:"column:completed_at;bigint;not null;index"`
	ModelName   string `gorm:"column:model_name;type:varchar(255);not null"`
	NetQuota    int64  `gorm:"column:net_quota;bigint;not null"`
}

// ImageBillingOperation is the durable recovery source for a dispatched image
// request. Quota changes and state transitions are committed in one main-DB
// transaction, so retrying after a lost response cannot apply a delta twice.
type ImageBillingOperation struct {
	RequestID       string `gorm:"column:request_id;type:varchar(64);primaryKey"`
	UserID          int    `gorm:"column:user_id;primaryKey;autoIncrement:false"`
	TokenID         int    `gorm:"column:token_id;primaryKey;autoIncrement:false"`
	FundingSource   string `gorm:"column:funding_source;type:varchar(32);not null"`
	SubscriptionID  int    `gorm:"column:subscription_id;not null;default:0"`
	FundingReserved int64  `gorm:"column:funding_reserved;bigint;not null;default:0"`
	TokenReserved   int64  `gorm:"column:token_reserved;bigint;not null;default:0"`
	Action          string `gorm:"column:action;type:varchar(32);not null;default:''"`
	Status          string `gorm:"column:status;type:varchar(32);not null;index"`
	TargetQuota     int64  `gorm:"column:target_quota;bigint;not null;default:0"`
	ModelName       string `gorm:"column:model_name;type:varchar(255);not null;default:''"`
	CompletedAt     int64  `gorm:"column:completed_at;bigint;not null;default:0"`
	DispatchedAt    int64  `gorm:"column:dispatched_at;bigint;not null;default:0;index"`
	HandlerLeaseID  string `gorm:"column:handler_lease_id;type:varchar(64);not null;default:''"`
	HandlerLeaseEnd int64  `gorm:"column:handler_lease_end;bigint;not null;default:0;index"`
	CreatedAt       int64  `gorm:"column:created_at;bigint;not null"`
	UpdatedAt       int64  `gorm:"column:updated_at;bigint;not null;index"`
}

type AtomicImageBillingReservation struct {
	Amount        int64
	FundingSource string
	HandlerLease  string
	ModelName     string
	RequestID     string
	TokenID       int
	UserID        int
}

type AtomicImageBillingReservationResult struct {
	AmountUsedAfter   int64
	FundingReserved   int64
	FundingSource     string
	HandlerLease      string
	PlanID            int
	PlanTitle         string
	SubscriptionID    int
	SubscriptionTotal int64
	TokenReserved     int64
}

type ImageTokenMetadataRow struct {
	ID             int    `json:"id"`
	Name           string `json:"name"`
	Status         int    `json:"status"`
	ExpiredTime    int64  `json:"expired_time"`
	RemainQuota    int    `json:"remain_quota"`
	UnlimitedQuota bool   `json:"unlimited_quota"`
	KeyPrefix      string `json:"-"`
	KeySuffix      string `json:"-"`
	KeyLength      int    `json:"-"`
}

func (row ImageTokenMetadataRow) EffectiveStatus(now int64) string {
	if row.Status == common.TokenStatusDisabled {
		return "disabled"
	}
	if row.Status == common.TokenStatusExpired || (row.ExpiredTime != -1 && row.ExpiredTime < now) {
		return "expired"
	}
	if row.Status == common.TokenStatusExhausted || (!row.UnlimitedQuota && row.RemainQuota <= 0) {
		return "exhausted"
	}
	if row.Status == common.TokenStatusEnabled {
		return "enabled"
	}
	return "disabled"
}

func GetImageIntegrationUser(userID int) (*User, error) {
	if userID <= 0 {
		return nil, errors.New("invalid user id")
	}
	var user User
	err := DB.Select("id", "username", "role", "status", "group", "setting").
		Where("id = ?", userID).
		First(&user).Error
	return &user, err
}

func ListImageIntegrationTokenMetadata(userID int, limit int) ([]ImageTokenMetadataRow, error) {
	if userID <= 0 {
		return nil, errors.New("invalid user id")
	}
	if limit <= 0 {
		return []ImageTokenMetadataRow{}, nil
	}
	var tokens []ImageTokenMetadataRow
	err := DB.Table("tokens").
		Select(
			"id", "name", "status", "expired_time", "remain_quota", "unlimited_quota",
			"SUBSTR("+commonKeyCol+", 1, 4) AS key_prefix",
			"SUBSTR("+commonKeyCol+", LENGTH("+commonKeyCol+") - 3, 4) AS key_suffix",
			"LENGTH("+commonKeyCol+") AS key_length",
		).
		Where("user_id = ?", userID).
		Order("id desc").
		Limit(limit).
		Find(&tokens).Error
	return tokens, err
}

func GetImageIntegrationTokenMetadata(userID int, tokenID int) (*Token, error) {
	if userID <= 0 || tokenID <= 0 {
		return nil, errors.New("invalid token identity")
	}
	var token Token
	err := DB.Select(
		"id", "user_id", "status", "name", "expired_time", "remain_quota", "unlimited_quota",
		"model_limits_enabled", "model_limits", "allow_ips", "group", "cross_group_retry",
	).
		Where("id = ? AND user_id = ?", tokenID, userID).
		First(&token).Error
	return &token, err
}

func GetImageIntegrationTokenKey(userID int, tokenID int, now int64) (string, error) {
	if userID <= 0 || tokenID <= 0 || now <= 0 {
		return "", errors.New("invalid token identity")
	}
	type imageTokenKeyRow struct {
		Key string `gorm:"column:image_token_key"`
	}
	var row imageTokenKeyRow
	err := DB.Table("tokens").
		Select("tokens."+commonKeyCol+" AS image_token_key").
		Joins("JOIN users ON users.id = tokens.user_id").
		Where("tokens.id = ? AND tokens.user_id = ?", tokenID, userID).
		Where("tokens.deleted_at IS NULL AND users.deleted_at IS NULL").
		Where("tokens.status = ?", common.TokenStatusEnabled).
		Where("(tokens.expired_time = ? OR tokens.expired_time >= ?)", -1, now).
		Where("(tokens.unlimited_quota = ? OR tokens.remain_quota > 0)", true).
		Where("users.status = ?", common.UserStatusEnabled).
		Where("users.role IN ?", []int{common.RoleCommonUser, common.RoleAdminUser, common.RoleRootUser}).
		Where("TRIM(users.username) <> ''").
		Take(&row).Error
	return row.Key, err
}

func RecordImageTokenKeyAccess(userID int, tokenID int, jobID string, attemptID string, relayRequestID string, requestID string, service string) error {
	if userID <= 0 || tokenID <= 0 || jobID == "" || attemptID == "" || relayRequestID == "" || requestID == "" || service == "" {
		return errors.New("invalid image token key audit")
	}
	if LOG_DB == nil {
		return errors.New("log database is unavailable")
	}
	other, err := common.Marshal(map[string]interface{}{
		"action":           "image.token_key.access",
		"attempt_id":       attemptID,
		"event":            "security_audit",
		"job_id":           jobID,
		"relay_request_id": relayRequestID,
		"request_id":       requestID,
		"service":          service,
		"token_id":         tokenID,
		"user_id":          userID,
	})
	if err != nil {
		return err
	}
	return createLog(&Log{
		UserId:    userID,
		CreatedAt: common.GetTimestamp(),
		Type:      LogTypeSystem,
		Content:   "Image integration token key accessed",
		TokenId:   tokenID,
		RequestId: requestID,
		Other:     string(other),
	})
}

func UpdateImageIntegrationOptions(enabled bool, publicURL string) (string, error) {
	imageIntegrationOptionMutex.Lock()
	defer imageIntegrationOptionMutex.Unlock()

	var sidebarModules string
	err := DB.Transaction(func(tx *gorm.DB) error {
		sidebarOption := Option{Key: "SidebarModulesAdmin"}
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where(commonKeyCol+" = ?", sidebarOption.Key).First(&sidebarOption).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			common.OptionMapRWMutex.RLock()
			sidebarOption.Value = common.OptionMap[sidebarOption.Key]
			common.OptionMapRWMutex.RUnlock()
		} else if err != nil {
			return err
		}

		sidebar := make(map[string]interface{})
		if strings.TrimSpace(sidebarOption.Value) != "" {
			if err := common.UnmarshalJsonStr(sidebarOption.Value, &sidebar); err != nil {
				return err
			}
		}
		if sidebar == nil {
			sidebar = make(map[string]interface{})
		}
		chatValue, hasChat := sidebar["chat"]
		chat, ok := chatValue.(map[string]interface{})
		if hasChat && !ok {
			return errors.New("invalid sidebar chat configuration")
		}
		if !hasChat {
			chat = make(map[string]interface{})
			sidebar["chat"] = chat
		}
		chat["image_generation"] = enabled
		sidebarBytes, err := common.Marshal(sidebar)
		if err != nil {
			return err
		}
		sidebarModules = string(sidebarBytes)
		sidebarOption.Value = sidebarModules
		if err := tx.Save(&sidebarOption).Error; err != nil {
			return err
		}

		publicOption := Option{Key: "ImageGenerationPublicUrl"}
		if err := tx.FirstOrCreate(&publicOption, Option{Key: publicOption.Key}).Error; err != nil {
			return err
		}
		publicOption.Value = publicURL
		return tx.Save(&publicOption).Error
	})
	if err != nil {
		return "", err
	}
	common.OptionMapRWMutex.Lock()
	common.OptionMap["ImageGenerationPublicUrl"] = publicURL
	common.OptionMap["SidebarModulesAdmin"] = sidebarModules
	common.OptionMapRWMutex.Unlock()
	return sidebarModules, nil
}

// UpdateSidebarModulesAdminPreservingImage prevents the generic sidebar option
// endpoint from overwriting the dedicated image integration switch with a
// stale form. It shares the same lock as UpdateImageIntegrationOptions so the
// two writers cannot race between reading and committing SidebarModulesAdmin.
func UpdateSidebarModulesAdminPreservingImage(value string) error {
	imageIntegrationOptionMutex.Lock()
	defer imageIntegrationOptionMutex.Unlock()

	var incoming map[string]interface{}
	if err := common.UnmarshalJsonStr(value, &incoming); err != nil {
		return err
	}
	if incoming == nil {
		incoming = make(map[string]interface{})
	}

	incomingChat, ok := incoming["chat"].(map[string]interface{})
	if chatValue, exists := incoming["chat"]; exists && !ok && chatValue != nil {
		return errors.New("invalid sidebar chat configuration")
	}
	if incomingChat == nil {
		incomingChat = make(map[string]interface{})
	}

	var serialized string
	err := DB.Transaction(func(tx *gorm.DB) error {
		option := Option{Key: "SidebarModulesAdmin"}
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where(commonKeyCol+" = ?", option.Key).First(&option).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			common.OptionMapRWMutex.RLock()
			option.Value = common.OptionMap[option.Key]
			common.OptionMapRWMutex.RUnlock()
		} else if err != nil {
			return err
		}

		imageGeneration := false
		if strings.TrimSpace(option.Value) != "" {
			var current map[string]interface{}
			if err := common.UnmarshalJsonStr(option.Value, &current); err != nil {
				return err
			}
			currentChat, ok := current["chat"].(map[string]interface{})
			if chatValue, exists := current["chat"]; exists && !ok && chatValue != nil {
				return errors.New("invalid sidebar chat configuration")
			}
			if ok {
				if currentValue, exists := currentChat["image_generation"]; exists {
					currentEnabled, valid := currentValue.(bool)
					if !valid {
						return errors.New("invalid image generation module configuration")
					}
					imageGeneration = currentEnabled
				}
			}
		}

		incomingChat["image_generation"] = imageGeneration
		incoming["chat"] = incomingChat
		encoded, err := common.Marshal(incoming)
		if err != nil {
			return err
		}
		serialized = string(encoded)
		option.Value = serialized
		return tx.Save(&option).Error
	})
	if err != nil {
		return err
	}
	common.OptionMapRWMutex.Lock()
	common.OptionMap["SidebarModulesAdmin"] = serialized
	common.OptionMapRWMutex.Unlock()
	return nil
}

func ImageTokenEffectiveStatus(token *Token, now int64) string {
	if token == nil {
		return "disabled"
	}
	switch token.Status {
	case common.TokenStatusDisabled:
		return "disabled"
	case common.TokenStatusExpired:
		return "expired"
	case common.TokenStatusExhausted:
		return "exhausted"
	case common.TokenStatusEnabled:
		if token.ExpiredTime != -1 && token.ExpiredTime < now {
			return "expired"
		}
		if !token.UnlimitedQuota && token.RemainQuota <= 0 {
			return "exhausted"
		}
		return "enabled"
	default:
		return "disabled"
	}
}

func validImageBillingIdentity(requestID string, userID int, tokenID int) bool {
	return strings.TrimSpace(requestID) != "" && len(requestID) <= 64 && userID > 0 && tokenID > 0
}

func validImageBillingQuota(value int64) bool {
	return value >= 0 && value <= math.MaxInt32
}

func invalidateImageBillingQuotaCaches(userID int, tokenID int) {
	if !common.RedisEnabled || common.RDB == nil || DB == nil {
		return
	}
	_ = invalidateUserCache(userID)
	if tokenID <= 0 {
		return
	}
	var token Token
	if err := DB.Unscoped().Select(commonKeyCol).Where("id = ? AND user_id = ?", tokenID, userID).Take(&token).Error; err == nil && token.Key != "" {
		_ = cacheDeleteToken(token.Key)
	}
}

// AdjustImageBillingUserQuota bypasses delayed batch accounting for the
// durable image path, then invalidates any stale read cache.
func AdjustImageBillingUserQuota(userID int, delta int64) error {
	if userID <= 0 || delta < -math.MaxInt32 || delta > math.MaxInt32 || DB == nil {
		return errors.New("invalid image user quota adjustment")
	}
	result := DB.Model(&User{}).Where("id = ?", userID).
		Update("quota", gorm.Expr("quota + ?", delta))
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return errors.New("image billing user is unavailable")
	}
	invalidateImageBillingQuotaCaches(userID, 0)
	return nil
}

// AdjustImageBillingTokenQuota bypasses delayed batch accounting for the
// durable image path. A positive delta refunds quota; a negative delta charges.
func AdjustImageBillingTokenQuota(userID int, tokenID int, delta int64) error {
	if userID <= 0 || tokenID <= 0 || delta < -math.MaxInt32 || delta > math.MaxInt32 || DB == nil {
		return errors.New("invalid image token quota adjustment")
	}
	result := DB.Model(&Token{}).
		Where("id = ? AND user_id = ?", tokenID, userID).
		Updates(map[string]interface{}{
			"remain_quota": gorm.Expr("remain_quota + ?", delta),
			"used_quota":   gorm.Expr("used_quota - ?", delta),
		})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return errors.New("image billing token is unavailable")
	}
	invalidateImageBillingQuotaCaches(userID, tokenID)
	return nil
}

func imageBillingTimestampTx(tx *gorm.DB) (int64, error) {
	if tx == nil {
		return 0, errors.New("image billing transaction is unavailable")
	}
	var timestamp int64
	var err error
	switch {
	case common.UsingMainDatabase(common.DatabaseTypePostgreSQL):
		err = tx.Raw("SELECT EXTRACT(EPOCH FROM clock_timestamp())::bigint").Scan(&timestamp).Error
	case common.UsingMainDatabase(common.DatabaseTypeSQLite):
		err = tx.Raw("SELECT strftime('%s','now')").Scan(&timestamp).Error
	default:
		err = tx.Raw("SELECT UNIX_TIMESTAMP()").Scan(&timestamp).Error
	}
	if err != nil {
		return 0, err
	}
	if timestamp <= 0 {
		return 0, errors.New("database clock returned an invalid image billing timestamp")
	}
	return timestamp, nil
}

func validateAtomicImageBillingReservation(input AtomicImageBillingReservation) error {
	if !validImageBillingIdentity(input.RequestID, input.UserID, input.TokenID) ||
		!validImageBillingQuota(input.Amount) ||
		(input.FundingSource != "wallet" && input.FundingSource != "subscription") ||
		strings.TrimSpace(input.HandlerLease) == "" || len(input.HandlerLease) > 64 ||
		strings.TrimSpace(input.ModelName) == "" || len(input.ModelName) > 255 || DB == nil {
		return errors.New("invalid atomic image billing reservation")
	}
	return nil
}

func loadAtomicImageBillingReservationResult(
	tx *gorm.DB,
	operation *ImageBillingOperation,
) (AtomicImageBillingReservationResult, error) {
	if tx == nil || operation == nil {
		return AtomicImageBillingReservationResult{}, errors.New("image billing reservation is unavailable")
	}
	result := AtomicImageBillingReservationResult{
		FundingReserved: operation.FundingReserved,
		FundingSource:   operation.FundingSource,
		HandlerLease:    operation.HandlerLeaseID,
		SubscriptionID:  operation.SubscriptionID,
		TokenReserved:   operation.TokenReserved,
	}
	if operation.FundingSource != "subscription" {
		return result, nil
	}
	var subscription UserSubscription
	if err := tx.Where("id = ? AND user_id = ?", operation.SubscriptionID, operation.UserID).
		First(&subscription).Error; err != nil {
		return AtomicImageBillingReservationResult{}, err
	}
	result.AmountUsedAfter = subscription.AmountUsed
	result.SubscriptionTotal = subscription.AmountTotal
	result.PlanID = subscription.PlanId
	plan, err := getSubscriptionPlanByIdTx(tx, subscription.PlanId)
	if err != nil {
		return AtomicImageBillingReservationResult{}, err
	}
	result.PlanTitle = plan.Title
	return result, nil
}

func existingAtomicImageBillingReservation(
	tx *gorm.DB,
	input AtomicImageBillingReservation,
) (*AtomicImageBillingReservationResult, error) {
	var operation ImageBillingOperation
	query := lockForUpdate(tx).
		Where("request_id = ? AND user_id = ? AND token_id = ?", input.RequestID, input.UserID, input.TokenID).
		Limit(1).
		Find(&operation)
	if query.Error != nil {
		return nil, query.Error
	}
	if query.RowsAffected == 0 {
		return nil, nil
	}
	if operation.Status != imageBillingStatusReserved || operation.Action != "" || operation.DispatchedAt != 0 ||
		operation.FundingSource != input.FundingSource ||
		operation.FundingReserved != input.Amount || operation.TokenReserved != input.Amount ||
		operation.ModelName != input.ModelName {
		return nil, ErrImageBillingReservationExists
	}
	result, err := loadAtomicImageBillingReservationResult(tx, &operation)
	return &result, err
}

func reserveAtomicImageBillingSubscription(
	tx *gorm.DB,
	input AtomicImageBillingReservation,
	now int64,
) (*UserSubscription, *SubscriptionPlan, error) {
	var subscriptions []UserSubscription
	if err := lockForUpdate(tx).
		Where("user_id = ? AND status = ? AND end_time > ?", input.UserID, "active", now).
		Order("end_time asc, id asc").
		Find(&subscriptions).Error; err != nil {
		return nil, nil, err
	}
	for _, candidate := range subscriptions {
		subscription := candidate
		plan, err := getSubscriptionPlanByIdTx(tx, subscription.PlanId)
		if err != nil {
			return nil, nil, err
		}
		if err := maybeResetUserSubscriptionWithPlanTx(tx, &subscription, plan, now); err != nil {
			return nil, nil, err
		}
		if subscription.AmountTotal > 0 && subscription.AmountTotal-subscription.AmountUsed < input.Amount {
			continue
		}
		if input.Amount > 0 {
			record := SubscriptionPreConsumeRecord{
				RequestId:          input.RequestID,
				UserId:             input.UserID,
				UserSubscriptionId: subscription.Id,
				PreConsumed:        input.Amount,
				Status:             "consumed",
			}
			if err := tx.Create(&record).Error; err != nil {
				return nil, nil, err
			}
			subscription.AmountUsed += input.Amount
			if err := tx.Save(&subscription).Error; err != nil {
				return nil, nil, err
			}
		}
		return &subscription, plan, nil
	}
	return nil, nil, ErrImageBillingSubscriptionUnavailable
}

// CreateAtomicImageBillingReservation commits Token, funding and recovery state
// together. The handler lease identifies the dispatch fence. A replay may
// adopt an existing undispatched reservation, but it always receives the
// durable lease that was committed with that reservation.
func CreateAtomicImageBillingReservation(
	input AtomicImageBillingReservation,
) (AtomicImageBillingReservationResult, error) {
	if err := validateAtomicImageBillingReservation(input); err != nil {
		return AtomicImageBillingReservationResult{}, err
	}
	var result AtomicImageBillingReservationResult
	err := DB.Transaction(func(tx *gorm.DB) error {
		existing, err := existingAtomicImageBillingReservation(tx, input)
		if err != nil {
			return err
		}
		if existing != nil {
			result = *existing
			return nil
		}

		now, err := imageBillingTimestampTx(tx)
		if err != nil {
			return err
		}
		var token Token
		if err := lockForUpdate(tx).
			Where("id = ? AND user_id = ?", input.TokenID, input.UserID).
			First(&token).Error; err != nil {
			return err
		}
		if token.Status != common.TokenStatusEnabled ||
			(token.ExpiredTime != -1 && token.ExpiredTime < now) {
			return errors.New("image billing token is unavailable")
		}
		if !token.UnlimitedQuota && int64(token.RemainQuota) < input.Amount {
			return ErrImageBillingTokenQuotaInsufficient
		}
		var user User
		if err := lockForUpdate(tx).Where("id = ?", input.UserID).First(&user).Error; err != nil {
			return err
		}
		if user.Status != common.UserStatusEnabled {
			return errors.New("image billing user is unavailable")
		}

		var subscription *UserSubscription
		var plan *SubscriptionPlan
		if input.FundingSource == "wallet" {
			if int64(user.Quota) < input.Amount {
				return ErrImageBillingUserQuotaInsufficient
			}
			if input.Amount > 0 {
				if err := tx.Model(&user).Update("quota", gorm.Expr("quota - ?", input.Amount)).Error; err != nil {
					return err
				}
			}
		} else {
			subscription, plan, err = reserveAtomicImageBillingSubscription(tx, input, now)
			if err != nil {
				return err
			}
		}

		operation := ImageBillingOperation{
			RequestID:       input.RequestID,
			UserID:          input.UserID,
			TokenID:         input.TokenID,
			FundingSource:   input.FundingSource,
			FundingReserved: input.Amount,
			TokenReserved:   input.Amount,
			ModelName:       input.ModelName,
			HandlerLeaseID:  input.HandlerLease,
			HandlerLeaseEnd: now + imageBillingHandlerLeaseSeconds,
			Status:          imageBillingStatusReserved,
			CreatedAt:       now,
			UpdatedAt:       now,
		}
		if subscription != nil {
			operation.SubscriptionID = subscription.Id
		}
		if err := tx.Create(&operation).Error; err != nil {
			return err
		}
		if input.Amount > 0 {
			if err := tx.Model(&token).Updates(map[string]interface{}{
				"accessed_time": common.GetTimestamp(),
				"remain_quota":  gorm.Expr("remain_quota - ?", input.Amount),
				"used_quota":    gorm.Expr("used_quota + ?", input.Amount),
			}).Error; err != nil {
				return err
			}
		}
		result = AtomicImageBillingReservationResult{
			FundingReserved: input.Amount,
			FundingSource:   input.FundingSource,
			HandlerLease:    input.HandlerLease,
			TokenReserved:   input.Amount,
		}
		if subscription != nil && plan != nil {
			result.AmountUsedAfter = subscription.AmountUsed
			result.PlanID = subscription.PlanId
			result.PlanTitle = plan.Title
			result.SubscriptionID = subscription.Id
			result.SubscriptionTotal = subscription.AmountTotal
		}
		return nil
	})
	if err != nil {
		// A failed COMMIT reply may still mean the transaction committed. Only the
		// invocation-specific lease may adopt that exact durable reservation.
		var operation ImageBillingOperation
		lookup := DB.Where(
			"request_id = ? AND user_id = ? AND token_id = ? AND handler_lease_id = ?",
			input.RequestID,
			input.UserID,
			input.TokenID,
			input.HandlerLease,
		).Limit(1).Find(&operation)
		if lookup.Error != nil || lookup.RowsAffected == 0 || operation.Status != imageBillingStatusReserved ||
			operation.Action != "" || operation.DispatchedAt != 0 ||
			operation.FundingSource != input.FundingSource || operation.FundingReserved != input.Amount ||
			operation.TokenReserved != input.Amount || operation.ModelName != input.ModelName {
			return AtomicImageBillingReservationResult{}, err
		}
		loaded, loadErr := loadAtomicImageBillingReservationResult(DB, &operation)
		if loadErr != nil {
			return AtomicImageBillingReservationResult{}, err
		}
		result = loaded
	}
	invalidateImageBillingQuotaCaches(input.UserID, input.TokenID)
	return result, nil
}

func MarkImageBillingDispatched(requestID string, userID int, tokenID int, handlerLease string) error {
	if !validImageBillingIdentity(requestID, userID, tokenID) || strings.TrimSpace(handlerLease) == "" || DB == nil {
		return errors.New("invalid image billing dispatch identity")
	}
	return DB.Transaction(func(tx *gorm.DB) error {
		var operation ImageBillingOperation
		if err := lockForUpdate(tx).
			Where("request_id = ? AND user_id = ? AND token_id = ?", requestID, userID, tokenID).
			First(&operation).Error; err != nil {
			return err
		}
		if operation.Status != imageBillingStatusReserved || operation.Action != "" ||
			operation.HandlerLeaseID != handlerLease {
			return errors.New("image billing reservation is not dispatchable")
		}
		if operation.DispatchedAt > 0 {
			return nil
		}
		now, err := imageBillingTimestampTx(tx)
		if err != nil {
			return err
		}
		if operation.HandlerLeaseEnd < now {
			return errors.New("image billing handler lease expired")
		}
		return tx.Model(&operation).Updates(map[string]interface{}{
			"dispatched_at": now,
			"updated_at":    now,
		}).Error
	})
}

func scheduleImageBillingOperation(
	requestID string,
	userID int,
	tokenID int,
	action string,
	targetQuota int64,
	modelName string,
) error {
	if !validImageBillingIdentity(requestID, userID, tokenID) ||
		(action != imageBillingActionRefund && action != imageBillingActionSettlement) ||
		!validImageBillingQuota(targetQuota) || len(modelName) > 255 ||
		(action == imageBillingActionRefund && (targetQuota != 0 || modelName != "")) || DB == nil {
		return errors.New("invalid image billing operation")
	}
	return DB.Transaction(func(tx *gorm.DB) error {
		var operation ImageBillingOperation
		if err := lockForUpdate(tx).
			Where("request_id = ? AND user_id = ? AND token_id = ?", requestID, userID, tokenID).
			First(&operation).Error; err != nil {
			return err
		}
		if operation.Action != "" {
			if operation.Action != action || operation.TargetQuota != targetQuota || operation.ModelName != modelName {
				return errors.New("image billing operation already has a different outcome")
			}
			return nil
		}
		if operation.Status != imageBillingStatusReserved {
			return errors.New("image billing reservation is not schedulable")
		}
		now, err := imageBillingTimestampTx(tx)
		if err != nil {
			return err
		}
		return tx.Model(&operation).Updates(map[string]interface{}{
			"action":            action,
			"handler_lease_end": 0,
			"handler_lease_id":  "",
			"model_name":        modelName,
			"status":            imageBillingStatusPending,
			"target_quota":      targetQuota,
			"updated_at":        now,
		}).Error
	})
}

func ScheduleImageBillingRefund(requestID string, userID int, tokenID int) error {
	return scheduleImageBillingOperation(requestID, userID, tokenID, imageBillingActionRefund, 0, "")
}

func ScheduleImageBillingSettlement(
	requestID string,
	userID int,
	tokenID int,
	targetQuota int64,
	modelName string,
) error {
	return scheduleImageBillingOperation(
		requestID,
		userID,
		tokenID,
		imageBillingActionSettlement,
		targetQuota,
		modelName,
	)
}

func applyImageFundingDelta(tx *gorm.DB, operation *ImageBillingOperation, delta int64) error {
	switch operation.FundingSource {
	case "wallet":
		result := tx.Unscoped().Model(&User{}).Where("id = ?", operation.UserID).
			Update("quota", gorm.Expr("quota - ?", delta))
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return errors.New("image billing user is unavailable")
		}
	case "subscription":
		var subscription UserSubscription
		if err := lockForUpdate(tx).Where("id = ? AND user_id = ?", operation.SubscriptionID, operation.UserID).
			First(&subscription).Error; err != nil {
			return err
		}
		nextUsed := subscription.AmountUsed + delta
		if nextUsed < 0 {
			nextUsed = 0
		}
		if subscription.AmountTotal > 0 && nextUsed > subscription.AmountTotal {
			return errors.New("image billing subscription quota is insufficient")
		}
		if err := tx.Model(&subscription).Updates(map[string]interface{}{
			"amount_used": nextUsed,
			"updated_at":  common.GetTimestamp(),
		}).Error; err != nil {
			return err
		}
		if operation.Action == imageBillingActionRefund && operation.FundingReserved > 0 {
			result := tx.Model(&SubscriptionPreConsumeRecord{}).
				Where("request_id = ? AND user_id = ? AND user_subscription_id = ?", operation.RequestID, operation.UserID, operation.SubscriptionID).
				Updates(map[string]interface{}{"status": "refunded", "updated_at": common.GetTimestamp()})
			if result.Error != nil {
				return result.Error
			}
			if result.RowsAffected != 1 {
				return errors.New("image billing subscription reservation is unavailable")
			}
		}
	default:
		return errors.New("image billing funding source is invalid")
	}
	return nil
}

// ApplyImageBillingOperation applies the scheduled quota delta and advances
// the durable row in the same transaction. It is safe after a lost COMMIT reply.
func ApplyImageBillingOperation(requestID string, userID int, tokenID int) error {
	if !validImageBillingIdentity(requestID, userID, tokenID) || DB == nil {
		return errors.New("invalid image billing identity")
	}
	applied := false
	err := DB.Transaction(func(tx *gorm.DB) error {
		var operation ImageBillingOperation
		if err := lockForUpdate(tx).
			Where("request_id = ? AND user_id = ? AND token_id = ?", requestID, userID, tokenID).
			First(&operation).Error; err != nil {
			return err
		}
		if operation.Status == imageBillingStatusApplied || operation.Status == imageBillingStatusFinalizing ||
			operation.Status == imageBillingStatusCompleted {
			applied = true
			return nil
		}
		if operation.Status != imageBillingStatusPending ||
			(operation.Action != imageBillingActionRefund && operation.Action != imageBillingActionSettlement) {
			return errors.New("image billing operation is not pending")
		}
		fundingTarget := operation.TargetQuota
		if operation.Action == imageBillingActionRefund {
			fundingTarget = 0
		}
		if err := applyImageFundingDelta(tx, &operation, fundingTarget-operation.FundingReserved); err != nil {
			return err
		}
		tokenTarget := operation.TargetQuota
		if operation.Action == imageBillingActionRefund {
			tokenTarget = 0
		}
		tokenDelta := tokenTarget - operation.TokenReserved
		if tokenDelta != 0 {
			result := tx.Unscoped().Model(&Token{}).
				Where("id = ? AND user_id = ?", operation.TokenID, operation.UserID).
				Updates(map[string]interface{}{
					"remain_quota": gorm.Expr("remain_quota - ?", tokenDelta),
					"used_quota":   gorm.Expr("used_quota + ?", tokenDelta),
				})
			if result.Error != nil {
				return result.Error
			}
			if result.RowsAffected != 1 {
				return errors.New("image billing token is unavailable")
			}
		}
		now, err := imageBillingTimestampTx(tx)
		if err != nil {
			return err
		}
		if err := tx.Model(&operation).Updates(map[string]interface{}{
			"status":     imageBillingStatusApplied,
			"updated_at": now,
		}).Error; err != nil {
			return err
		}
		applied = true
		return nil
	})
	if err != nil {
		var operation ImageBillingOperation
		probe := DB.Where("request_id = ? AND user_id = ? AND token_id = ?", requestID, userID, tokenID).
			Limit(1).
			Find(&operation)
		if probe.Error != nil || probe.RowsAffected == 0 ||
			(operation.Status != imageBillingStatusApplied &&
				operation.Status != imageBillingStatusFinalizing &&
				operation.Status != imageBillingStatusCompleted) {
			return err
		}
		applied = true
	}
	if applied {
		invalidateImageBillingQuotaCaches(userID, tokenID)
	}
	return nil
}

func recordImageBillingCompletionTx(
	tx *gorm.DB,
	requestID string,
	userID int,
	tokenID int,
	summary common.ImageWorkerBillingSummary,
) error {
	completion := ImageBillingCompletion{
		RequestID:   requestID,
		UserID:      userID,
		TokenID:     tokenID,
		CompletedAt: summary.CompletedAt,
		ModelName:   summary.ModelName,
		NetQuota:    summary.NetQuota,
	}
	if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&completion).Error; err != nil {
		return err
	}
	var stored ImageBillingCompletion
	if err := tx.Where("request_id = ? AND user_id = ? AND token_id = ?", requestID, userID, tokenID).
		First(&stored).Error; err != nil {
		return err
	}
	if stored.ModelName != completion.ModelName || stored.NetQuota != completion.NetQuota {
		return errors.New("billing completion already has different values")
	}
	return nil
}

func completeImageBillingFinalization(requestID string, userID int, tokenID int) error {
	return DB.Transaction(func(tx *gorm.DB) error {
		var operation ImageBillingOperation
		if err := lockForUpdate(tx).
			Where("request_id = ? AND user_id = ? AND token_id = ?", requestID, userID, tokenID).
			First(&operation).Error; err != nil {
			return err
		}
		if operation.Status != imageBillingStatusFinalizing && operation.Status != imageBillingStatusCompleted {
			return errors.New("image billing operation is not finalizing")
		}
		summary := common.ImageWorkerBillingSummary{
			CompletedAt: operation.CompletedAt,
			ModelName:   operation.ModelName,
			NetQuota:    operation.TargetQuota,
		}
		if err := recordImageBillingCompletionTx(tx, requestID, userID, tokenID, summary); err != nil {
			return err
		}
		if operation.Status == imageBillingStatusCompleted {
			return nil
		}
		now, err := imageBillingTimestampTx(tx)
		if err != nil {
			return err
		}
		return tx.Model(&operation).Updates(map[string]interface{}{
			"status":     imageBillingStatusCompleted,
			"updated_at": now,
		}).Error
	})
}

// FinalizeImageBillingOperation durably records finalization intent before it
// writes the completion marker. If the second transaction fails, lookup can
// retry it without touching quota a second time.
func FinalizeImageBillingOperation(
	requestID string,
	userID int,
	tokenID int,
	summary common.ImageWorkerBillingSummary,
) error {
	if !validImageBillingIdentity(requestID, userID, tokenID) || summary.CompletedAt <= 0 ||
		!validImageBillingQuota(summary.NetQuota) || len(summary.ModelName) > 255 || DB == nil {
		return errors.New("invalid image billing finalization")
	}
	fallback := false
	err := DB.Transaction(func(tx *gorm.DB) error {
		var operation ImageBillingOperation
		query := lockForUpdate(tx).
			Where("request_id = ? AND user_id = ? AND token_id = ?", requestID, userID, tokenID).
			Limit(1).Find(&operation)
		if query.Error != nil {
			return query.Error
		}
		if query.RowsAffected == 0 {
			fallback = true
			return nil
		}
		if operation.Status != imageBillingStatusApplied && operation.Status != imageBillingStatusFinalizing &&
			operation.Status != imageBillingStatusCompleted {
			return errors.New("image billing operation is not applied")
		}
		if operation.TargetQuota != summary.NetQuota ||
			(operation.Action == imageBillingActionRefund && summary.ModelName != "") ||
			(operation.Action == imageBillingActionSettlement && operation.ModelName != "" &&
				operation.ModelName != summary.ModelName) {
			return errors.New("image billing finalization does not match the operation")
		}
		if operation.Status == imageBillingStatusFinalizing || operation.Status == imageBillingStatusCompleted {
			return nil
		}
		now, err := imageBillingTimestampTx(tx)
		if err != nil {
			return err
		}
		return tx.Model(&operation).Updates(map[string]interface{}{
			"completed_at": summary.CompletedAt,
			"model_name":   summary.ModelName,
			"status":       imageBillingStatusFinalizing,
			"updated_at":   now,
		}).Error
	})
	if err != nil {
		return err
	}
	if fallback {
		return RecordImageBillingCompletion(requestID, userID, tokenID, summary)
	}
	return completeImageBillingFinalization(requestID, userID, tokenID)
}

func prepareImageBillingRecovery(
	requestID string,
	userID int,
	tokenID int,
) (ImageBillingOperation, bool, error) {
	var selected ImageBillingOperation
	ready := false
	err := DB.Transaction(func(tx *gorm.DB) error {
		var operation ImageBillingOperation
		query := lockForUpdate(tx).
			Where("request_id = ? AND user_id = ? AND token_id = ?", requestID, userID, tokenID).
			Limit(1).
			Find(&operation)
		if query.Error != nil {
			return query.Error
		}
		if query.RowsAffected == 0 {
			return nil
		}
		now, err := imageBillingTimestampTx(tx)
		if err != nil {
			return err
		}
		if operation.Status == imageBillingStatusReserved {
			if operation.DispatchedAt > 0 || operation.HandlerLeaseEnd >= now {
				selected = operation
				return nil
			}
			if err := tx.Model(&operation).Updates(map[string]interface{}{
				"action":            imageBillingActionRefund,
				"handler_lease_end": 0,
				"handler_lease_id":  "",
				"model_name":        "",
				"status":            imageBillingStatusPending,
				"target_quota":      0,
				"updated_at":        now,
			}).Error; err != nil {
				return err
			}
			operation.Action = imageBillingActionRefund
			operation.HandlerLeaseEnd = 0
			operation.HandlerLeaseID = ""
			operation.ModelName = ""
			operation.Status = imageBillingStatusPending
			operation.TargetQuota = 0
			operation.UpdatedAt = now
		}
		selected = operation
		switch operation.Status {
		case imageBillingStatusPending, imageBillingStatusFinalizing, imageBillingStatusCompleted:
			ready = true
		case imageBillingStatusApplied:
			ready = now-operation.UpdatedAt >= imageBillingRecoveryDelaySeconds
		default:
			return errors.New("image billing operation has an invalid status")
		}
		return nil
	})
	return selected, ready, err
}

// RecoverImageBillingOperation is called by the authenticated lookup endpoint.
// It may apply a scheduled delta immediately, but only a stale applied state may
// publish a completion marker. An undispatched reservation is refundable only
// after its handler lease expires; a dispatched reservation stays uncertain.
func RecoverImageBillingOperation(requestID string, userID int, tokenID int) (bool, error) {
	if !validImageBillingIdentity(requestID, userID, tokenID) || DB == nil {
		return false, errors.New("invalid image billing recovery identity")
	}
	operation, ready, err := prepareImageBillingRecovery(requestID, userID, tokenID)
	if err != nil {
		return false, err
	}
	if operation.RequestID == "" || !ready {
		return false, nil
	}
	if operation.Status == imageBillingStatusPending {
		if err := ApplyImageBillingOperation(requestID, userID, tokenID); err != nil {
			return false, err
		}
		return false, nil
	}
	if operation.Status == imageBillingStatusApplied {
		modelName := operation.ModelName
		if operation.Action == imageBillingActionRefund {
			modelName = ""
		}
		if err := FinalizeImageBillingOperation(requestID, userID, tokenID, common.ImageWorkerBillingSummary{
			CompletedAt: common.GetTimestamp(),
			ModelName:   modelName,
			NetQuota:    operation.TargetQuota,
		}); err != nil {
			return false, err
		}
		return true, nil
	}
	if operation.Status == imageBillingStatusFinalizing || operation.Status == imageBillingStatusCompleted {
		if err := completeImageBillingFinalization(requestID, userID, tokenID); err != nil {
			return false, err
		}
		return true, nil
	}
	return false, errors.New("image billing operation has an invalid status")
}

func RecordImageBillingCompletion(
	requestID string,
	userID int,
	tokenID int,
	summary common.ImageWorkerBillingSummary,
) error {
	if requestID == "" || userID <= 0 || tokenID <= 0 || summary.CompletedAt <= 0 ||
		!validImageBillingQuota(summary.NetQuota) || len(summary.ModelName) > 255 {
		return errors.New("invalid billing completion identity")
	}
	if DB == nil {
		return errors.New("database is unavailable")
	}
	return recordImageBillingCompletionTx(DB, requestID, userID, tokenID, summary)
}

func LookupImageBilling(requestID string, userID int, tokenID int) (ImageBillingSummary, error) {
	if requestID == "" || userID <= 0 || tokenID <= 0 {
		return ImageBillingSummary{}, errors.New("invalid billing lookup identity")
	}
	if DB == nil {
		return ImageBillingSummary{}, errors.New("database is unavailable")
	}
	var completions []ImageBillingCompletion
	err := DB.Select("completed_at", "model_name", "net_quota").
		Where("request_id = ? AND user_id = ? AND token_id = ?", requestID, userID, tokenID).
		Limit(1).
		Find(&completions).Error
	if err != nil {
		return ImageBillingSummary{}, err
	}
	if len(completions) == 0 {
		return ImageBillingSummary{}, nil
	}
	if LOG_DB == nil {
		return ImageBillingSummary{}, errors.New("log database is unavailable")
	}

	type billingRow struct {
		CreatedAt int64
		ModelName string
		Quota     int64
		Type      int
	}
	var rows []billingRow
	err = LOG_DB.Model(&Log{}).
		Select("type", "quota", "model_name", "created_at").
		Where("request_id = ? AND user_id = ? AND token_id = ?", requestID, userID, tokenID).
		Where("type IN ?", []int{LogTypeConsume, LogTypeRefund}).
		Order("created_at ASC").
		Limit(imageBillingRowLimit + 1).
		Find(&rows).Error
	if err != nil {
		return ImageBillingSummary{}, err
	}
	if len(rows) > imageBillingRowLimit {
		return ImageBillingSummary{}, errors.New("too many billing rows for request")
	}

	completion := completions[0]
	summary := ImageBillingSummary{CreatedAt: completion.CompletedAt, Found: true}
	if len(rows) == 0 {
		return summary, nil
	}
	logged := ImageBillingSummary{CreatedAt: completion.CompletedAt, Found: true}
	for _, row := range rows {
		if row.Quota < 0 {
			return ImageBillingSummary{}, errors.New("negative billing quota")
		}
		if row.ModelName != "" {
			if logged.ModelName != "" && logged.ModelName != row.ModelName {
				return ImageBillingSummary{}, errors.New("inconsistent billing models")
			}
			logged.ModelName = row.ModelName
		}
		if logged.CreatedAt == 0 || row.CreatedAt < logged.CreatedAt {
			logged.CreatedAt = row.CreatedAt
		}
		switch row.Type {
		case LogTypeConsume:
			if row.Quota > math.MaxInt64-logged.ConsumeQuota {
				return ImageBillingSummary{}, fmt.Errorf("consume quota overflow")
			}
			logged.ConsumeQuota += row.Quota
		case LogTypeRefund:
			if row.Quota > math.MaxInt64-logged.RefundQuota {
				return ImageBillingSummary{}, fmt.Errorf("refund quota overflow")
			}
			logged.RefundQuota += row.Quota
		}
	}

	if logged.ConsumeQuota > logged.RefundQuota {
		logged.NetQuota = logged.ConsumeQuota - logged.RefundQuota
	}
	if logged.NetQuota != completion.NetQuota {
		return ImageBillingSummary{}, errors.New("billing logs do not match completion")
	}
	return logged, nil
}

func ImageBillingTime(createdAt int64) *time.Time {
	if createdAt <= 0 {
		return nil
	}
	value := time.Unix(createdAt, 0).UTC()
	return &value
}
