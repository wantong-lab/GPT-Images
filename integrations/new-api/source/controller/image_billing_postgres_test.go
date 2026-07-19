package controller

import (
	"errors"
	"fmt"
	"os"
	"sync"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func TestImageAtomicReservationPostgresSerializesUserBalance(t *testing.T) {
	dsn := os.Getenv("IMAGE_TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("IMAGE_TEST_POSTGRES_DSN is required for the PostgreSQL billing concurrency contract")
	}
	database, err := gorm.Open(postgres.Open(dsn), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	require.NoError(t, err)
	sqlDB, err := database.DB()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, sqlDB.Close()) })

	previousDB := model.DB
	previousMainType := common.MainDatabaseType()
	previousLogType := common.LogDatabaseType()
	previousRedisEnabled := common.RedisEnabled
	model.DB = database
	common.SetDatabaseTypes(common.DatabaseTypePostgreSQL, previousLogType)
	common.RedisEnabled = false
	t.Cleanup(func() {
		model.DB = previousDB
		common.SetDatabaseTypes(previousMainType, previousLogType)
		common.RedisEnabled = previousRedisEnabled
	})

	require.NoError(t, database.Exec(
		"DROP TABLE IF EXISTS image_billing_operations, tokens, users CASCADE",
	).Error)
	t.Cleanup(func() {
		require.NoError(t, database.Exec(
			"DROP TABLE IF EXISTS image_billing_operations, tokens, users CASCADE",
		).Error)
	})
	require.NoError(t, database.AutoMigrate(
		&model.User{},
		&model.Token{},
		&model.ImageBillingOperation{},
	))
	require.NoError(t, database.Create(&model.User{
		Id: 1, Username: "image-pg-user", Password: "unused", AffCode: "image-pg-aff",
		Role: common.RoleCommonUser, Status: common.UserStatusEnabled, Group: "default", Quota: 100,
	}).Error)
	for _, tokenID := range []int{1, 2} {
		require.NoError(t, database.Create(&model.Token{
			Id: tokenID, UserId: 1, Key: fmt.Sprintf("image-pg-token-%d", tokenID),
			Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: 100,
		}).Error)
	}

	start := make(chan struct{})
	errorsByRequest := make(chan error, 2)
	var wait sync.WaitGroup
	for index, tokenID := range []int{1, 2} {
		wait.Add(1)
		go func(index int, tokenID int) {
			defer wait.Done()
			<-start
			_, reserveErr := model.CreateAtomicImageBillingReservation(model.AtomicImageBillingReservation{
				Amount:        100,
				FundingSource: "wallet",
				HandlerLease:  []string{"11111111-1111-4111-8111-111111111110", "22222222-2222-4222-8222-222222222220"}[index],
				ModelName:     "gpt-image-1",
				RequestID:     []string{"img_0198b4cc-f390-7e10-8d4f-04ecf16f3d51", "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d52"}[index],
				TokenID:       tokenID,
				UserID:        1,
			})
			errorsByRequest <- reserveErr
		}(index, tokenID)
	}
	close(start)
	wait.Wait()
	close(errorsByRequest)

	succeeded := 0
	insufficient := 0
	for reserveErr := range errorsByRequest {
		switch {
		case reserveErr == nil:
			succeeded++
		case errors.Is(reserveErr, model.ErrImageBillingUserQuotaInsufficient):
			insufficient++
		default:
			t.Fatalf("unexpected reservation error: %v", reserveErr)
		}
	}
	assert.Equal(t, 1, succeeded)
	assert.Equal(t, 1, insufficient)
	var user model.User
	require.NoError(t, database.Select("quota").First(&user, 1).Error)
	assert.Zero(t, user.Quota)
	var operationCount int64
	require.NoError(t, database.Model(&model.ImageBillingOperation{}).Count(&operationCount).Error)
	assert.Equal(t, int64(1), operationCount)
	var usedQuota int64
	require.NoError(t, database.Model(&model.Token{}).Select("COALESCE(SUM(used_quota), 0)").Scan(&usedQuota).Error)
	assert.Equal(t, int64(100), usedQuota)
}
