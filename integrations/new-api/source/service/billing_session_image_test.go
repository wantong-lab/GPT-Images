package service

import (
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	relaycommon "github.com/QuantumNous/new-api/relay/common"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type imageRefundFunding struct {
	refunded atomic.Bool
}

type blockingImageRefundFunding struct {
	release <-chan struct{}
	started chan<- struct{}
}

type failingImageRefundFunding struct{}

func (*failingImageRefundFunding) Source() string       { return BillingSourceWallet }
func (*failingImageRefundFunding) PreConsume(int) error { return nil }
func (*failingImageRefundFunding) Settle(int) error     { return nil }
func (*failingImageRefundFunding) Refund() error        { return errors.New("refund failed") }

func (*blockingImageRefundFunding) Source() string       { return BillingSourceWallet }
func (*blockingImageRefundFunding) PreConsume(int) error { return nil }
func (*blockingImageRefundFunding) Settle(int) error     { return nil }
func (f *blockingImageRefundFunding) Refund() error {
	f.started <- struct{}{}
	<-f.release
	return nil
}

func (*imageRefundFunding) Source() string       { return BillingSourceWallet }
func (*imageRefundFunding) PreConsume(int) error { return nil }
func (*imageRefundFunding) Settle(int) error     { return nil }
func (f *imageRefundFunding) Refund() error {
	f.refunded.Store(true)
	return nil
}

func TestDispatchedImageWorkerRefundCompletesBeforeReturn(t *testing.T) {
	gin.SetMode(gin.TestMode)
	funding := &imageRefundFunding{}
	session := &BillingSession{
		relayInfo:     &relaycommon.RelayInfo{UserId: 204, IsPlayground: true},
		funding:       funding,
		tokenConsumed: 1,
	}
	ctx, _ := gin.CreateTestContext(nil)
	ctx.Set(common.ImageWorkerRelayContextKey, true)
	ctx.Set(common.ImageWorkerDispatchedKey, true)

	require.NoError(t, session.Refund(ctx))

	assert.True(t, funding.refunded.Load())
}

func TestDispatchedImageWorkerRefundFailureIsReturned(t *testing.T) {
	gin.SetMode(gin.TestMode)
	session := &BillingSession{
		relayInfo:     &relaycommon.RelayInfo{UserId: 206, IsPlayground: true},
		funding:       &failingImageRefundFunding{},
		tokenConsumed: 1,
	}
	ctx, _ := gin.CreateTestContext(nil)
	ctx.Set(common.ImageWorkerRelayContextKey, true)
	ctx.Set(common.ImageWorkerDispatchedKey, true)

	require.Error(t, session.Refund(ctx))
}

func TestOrdinaryRefundRemainsAsynchronous(t *testing.T) {
	gin.SetMode(gin.TestMode)
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	defer close(release)
	session := &BillingSession{
		relayInfo: &relaycommon.RelayInfo{UserId: 205, IsPlayground: true},
		funding: &blockingImageRefundFunding{
			started: started,
			release: release,
		},
		tokenConsumed: 1,
	}
	ctx, _ := gin.CreateTestContext(nil)
	returned := make(chan struct{})
	go func() {
		_ = session.Refund(ctx)
		close(returned)
	}()

	select {
	case <-returned:
	case <-time.After(2 * time.Second):
		t.Fatal("ordinary refund blocked the request path")
	}
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("ordinary refund was not scheduled")
	}
}
