package controller

import (
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/types"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestImageWorkerRelayDisablesOnlyNewAPIImageRetries(t *testing.T) {
	gin.SetMode(gin.TestMode)
	previousRetryTimes := common.RetryTimes
	common.RetryTimes = 4
	t.Cleanup(func() { common.RetryTimes = previousRetryTimes })

	worker, _ := gin.CreateTestContext(nil)
	worker.Set(common.ImageWorkerRelayContextKey, true)
	assert.Equal(t, 0, relayRetryTimes(worker, types.RelayFormatOpenAIImage))
	assert.Equal(t, 4, relayRetryTimes(worker, types.RelayFormatOpenAI))

	ordinary, _ := gin.CreateTestContext(nil)
	assert.Equal(t, 4, relayRetryTimes(ordinary, types.RelayFormatOpenAIImage))
}

func TestImageWorkerBillingCompletionRequiresDispatch(t *testing.T) {
	mainDB, _ := setupImageIntegrationTestDB(t)
	worker, _ := gin.CreateTestContext(nil)
	worker.Set(common.ImageWorkerRelayContextKey, true)
	info := &relaycommon.RelayInfo{RequestId: "req_dispatch_12345678", UserId: 202, TokenId: 302}

	completeImageWorkerBilling(worker, info)
	var count int64
	require.NoError(t, mainDB.Model(&model.ImageBillingCompletion{}).Count(&count).Error)
	assert.Zero(t, count)

	worker.Set(common.ImageWorkerDispatchedKey, true)
	completeImageWorkerBilling(worker, info)
	require.NoError(t, mainDB.Model(&model.ImageBillingCompletion{}).Count(&count).Error)
	assert.Zero(t, count)

	worker.Set(common.ImageWorkerBillingSummaryKey, common.ImageWorkerBillingSummary{ModelName: "gpt-image-1", NetQuota: 42})
	worker.Set(common.ImageWorkerBillingFinalizedKey, true)
	completeImageWorkerBilling(worker, info)
	require.NoError(t, mainDB.Model(&model.ImageBillingCompletion{}).Count(&count).Error)
	assert.Equal(t, int64(1), count)
	var completion model.ImageBillingCompletion
	require.NoError(t, mainDB.First(&completion).Error)
	assert.Equal(t, int64(42), completion.NetQuota)
	assert.Equal(t, "gpt-image-1", completion.ModelName)

	ordinary, _ := gin.CreateTestContext(nil)
	ordinary.Set(common.ImageWorkerDispatchedKey, true)
	completeImageWorkerBilling(ordinary, &relaycommon.RelayInfo{RequestId: "req_ordinary_12345678", UserId: 203, TokenId: 303})
	require.NoError(t, mainDB.Model(&model.ImageBillingCompletion{}).Count(&count).Error)
	assert.Equal(t, int64(1), count)
}
