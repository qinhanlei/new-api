package openai

import (
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/billingexpr"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	hosttypes "github.com/QuantumNous/new-api/types"
	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type realtimeRateReservation struct {
	targets []int
	failure error
}

func (r *realtimeRateReservation) ReserveBeforeSubmit(quota int) error {
	r.targets = append(r.targets, quota)
	return r.failure
}
func (r *realtimeRateReservation) Reserve(quota int) error { return r.ReserveBeforeSubmit(quota) }
func (r *realtimeRateReservation) GetPreConsumedQuota() int {
	if len(r.targets) == 0 || r.failure != nil {
		return 0
	}
	return r.targets[len(r.targets)-1]
}
func (*realtimeRateReservation) Settle(int) error    { return nil }
func (*realtimeRateReservation) Refund(*gin.Context) {}
func (*realtimeRateReservation) NeedsRefund() bool   { return false }

func TestRealtimeRateReservationsUseCumulativeUsageOnceOnClose(t *testing.T) {
	for _, fail := range []bool{false, true} {
		name := "upstream closes after two segments"
		if fail {
			name = "reservation failure closes without recounting the segment"
		}
		t.Run(name, func(t *testing.T) {
			upgrader := websocket.Upgrader{}
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer conn.Close()
				for _, event := range []string{
					`{"type":"response.done","response":{"usage":{"total_tokens":10,"input_tokens":10,"input_token_details":{"text_tokens":10}}}}`,
					`{"type":"response.done","response":{"usage":{"total_tokens":20,"input_tokens":20,"input_token_details":{"text_tokens":20}}}}`,
				} {
					if err := conn.WriteMessage(websocket.TextMessage, []byte(event)); err != nil {
						return
					}
				}
				_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, "done"), time.Now().Add(time.Second))
			}))
			defer upstream.Close()
			billing := &realtimeRateReservation{}
			if fail {
				billing.failure = errors.New("insufficient quota")
			}
			type outcome struct {
				usage *dto.RealtimeUsage
				err   error
			}
			completed := make(chan outcome, 1)
			gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				client, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					completed <- outcome{err: err}
					return
				}
				defer client.Close()
				target, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(upstream.URL, "http"), nil)
				if err != nil {
					completed <- outcome{err: err}
					return
				}
				defer target.Close()
				ctx, _ := gin.CreateTestContext(w)
				ctx.Request = r
				info := &relaycommon.RelayInfo{ClientWs: client, TargetWs: target, Billing: billing, OriginModelName: "realtime-rate-test", ChannelMeta: &relaycommon.ChannelMeta{UpstreamModelName: "realtime-rate-test"}, PriceData: hosttypes.PriceData{ModelRatio: 1, BillingRate: &hosttypes.BillingRateSnapshot{Rate: 0.6, Source: "user", ModelName: "realtime-rate-test"}}}
				apiErr, usage := OpenaiRealtimeHandler(ctx, info)
				if apiErr != nil {
					completed <- outcome{err: apiErr}
					return
				}
				completed <- outcome{usage: usage}
			}))
			defer gateway.Close()
			client, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(gateway.URL, "http"), nil)
			require.NoError(t, err)
			defer client.Close()
			require.NoError(t, client.SetReadDeadline(time.Now().Add(5*time.Second)))
			for {
				if _, _, err := client.ReadMessage(); err != nil {
					break
				}
			}
			result := <-completed
			require.NoError(t, result.err)
			require.NotNil(t, result.usage)
			if fail {
				assert.Equal(t, []int{6}, billing.targets)
				assert.Equal(t, 10, result.usage.TotalTokens)
			} else {
				assert.Equal(t, []int{6, 18}, billing.targets)
				assert.Equal(t, 30, result.usage.TotalTokens)
			}
		})
	}
}

func TestObserveStreamChoicesDedupesFunctionCallNames(t *testing.T) {
	info := &relaycommon.RelayInfo{StreamStatus: relaycommon.NewStreamStatus()}
	seen := make(map[string]struct{})
	var names []string

	chunks := []string{
		`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"get_weather","arguments":""}}]}}]}`,
		`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"q\":"}}]}}]}`,
		`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"x\"}"}}]}}]}`,
		`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"c2","type":"function","function":{"name":"get_time","arguments":""}}]}}]}`,
		`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"function":{"arguments":"{}"}}]}}]}`,
	}
	for _, chunk := range chunks {
		observeStreamChoices(info, chunk, seen, &names)
	}

	require.Len(t, names, 2)
	assert.Equal(t, []string{"get_weather", "get_time"}, names)
	assert.Empty(t, info.StreamStatus.ResponseOutcome(), "tool call deltas carry no finish reason")

	observeStreamChoices(info, `{"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`, seen, &names)
	assert.Equal(t, "completed", info.StreamStatus.ResponseOutcome())
	assert.False(t, info.PerformanceBusinessRejection)

	filtered := &relaycommon.RelayInfo{StreamStatus: relaycommon.NewStreamStatus()}
	observeStreamChoices(filtered, `{"choices":[{"index":0,"delta":{},"finish_reason":"content_filter"}]}`, map[string]struct{}{}, &names)
	assert.True(t, filtered.PerformanceBusinessRejection)
}

func TestRealtimeImageCachePricing(t *testing.T) {
	ctx, _ := gin.CreateTestContext(httptest.NewRecorder())
	const expr = `tier("base", p*5 + cr*1.25 + img*8 + img_cr*2 + img_o*3)`
	rate := &hosttypes.BillingRateSnapshot{Rate: 1, Source: "user"}
	billing := &realtimeRateReservation{}
	info := &relaycommon.RelayInfo{
		Billing: billing, PriceData: hosttypes.PriceData{BillingRate: rate},
		TieredBillingSnapshot: &billingexpr.BillingSnapshot{
			BillingMode: "tiered_expr", ExprString: expr, ExprHash: billingexpr.ExprHashString(expr),
			QuotaPerUnit: 1_000_000, GroupRatio: 1, BillingRate: rate,
		},
	}
	var tracker realtimeUsageTracker
	usage := &dto.RealtimeUsage{InputTokens: 100, TotalTokens: 100, InputTokenDetails: dto.InputTokenDetails{
		ImageTokens: 40, CachedTokens: 25, CachedTokensDetails: &dto.CachedTokenDetails{ImageTokens: new(25), TextTokens: new(0)},
	}}
	quota, err := tracker.chargeResponse(ctx, info, usage)
	require.NoError(t, err)
	assert.Equal(t, 470, quota) // 60 text, 15 uncached images, 25 cached images.
	_, err = tracker.chargeResponse(ctx, info, usage)
	require.NoError(t, err)
	// A later segment without a breakdown must not reclassify earlier images.
	_, err = tracker.chargeResponse(ctx, info, &dto.RealtimeUsage{
		InputTokens: 12, OutputTokens: 5, TotalTokens: 17,
		InputTokenDetails:  dto.InputTokenDetails{CachedTokens: 4, ImageTokens: 2},
		OutputTokenDetails: dto.OutputTokenDetails{ImageTokens: 5},
	})
	require.NoError(t, err)
	// An impossible cached count would look valid once merged with earlier usage.
	_, err = tracker.chargeResponse(ctx, info, &dto.RealtimeUsage{
		InputTokens: 12, TotalTokens: 12,
		InputTokenDetails: dto.InputTokenDetails{CachedTokens: 4, ImageTokens: 2, CachedTokensDetails: &dto.CachedTokenDetails{ImageTokens: new(3)}},
	})
	require.NoError(t, err)
	// Without a cache split, this segment alone uses the generic overlap fallback.
	_, err = tracker.chargeResponse(ctx, info, &dto.RealtimeUsage{
		InputTokens: 100, TotalTokens: 100,
		InputTokenDetails: dto.InputTokenDetails{CachedTokens: 100, ImageTokens: 100},
	})
	require.NoError(t, err)
	assert.Equal(t, []int{470, 940, 1006, 1057, 1982}, billing.targets)
	total := tracker.finish(ctx, info)
	require.NotNil(t, total.InputTokenDetails.CachedTokensDetails)
	assert.Equal(t, &dto.CachedTokenDetails{ImageTokens: new(50), TextTokens: new(0)}, total.InputTokenDetails.CachedTokensDetails)
	assert.Equal(t, 5, total.OutputTokenDetails.ImageTokens)
	assert.Equal(t, 25, *usage.InputTokenDetails.CachedTokensDetails.ImageTokens)
}

func TestRealtimeResponseCostsAndFinalUsage(t *testing.T) {
	ctx, _ := gin.CreateTestContext(httptest.NewRecorder())
	info := &relaycommon.RelayInfo{OriginModelName: "realtime-rate-test", PriceData: hosttypes.PriceData{
		ModelRatio: 1, BillingRate: &hosttypes.BillingRateSnapshot{Rate: 0.6, Source: "user"},
	}}
	segment := &dto.RealtimeUsage{InputTokens: 10, TotalTokens: 10, InputTokenDetails: dto.InputTokenDetails{TextTokens: 10}}
	t.Run("report each response and include unfinished local input once", func(t *testing.T) {
		billing := &realtimeRateReservation{}
		info.Billing = billing
		var tracker realtimeUsageTracker
		for range 2 {
			cost, err := tracker.chargeResponse(ctx, info, segment)
			require.NoError(t, err)
			assert.Equal(t, 6, cost)
		}
		tracker.record(5, 0, true)
		assert.Equal(t, 25, tracker.finish(ctx, info).TotalTokens)
		assert.Equal(t, 25, tracker.finish(ctx, info).TotalTokens)
		assert.Equal(t, []int{6, 12, 15}, billing.targets)
	})
	t.Run("invalid usage cannot wrap or overwrite a prior response", func(t *testing.T) {
		billing := &realtimeRateReservation{}
		info.Billing = billing
		var tracker realtimeUsageTracker
		_, err := tracker.chargeResponse(ctx, info, segment)
		require.NoError(t, err)
		for _, invalid := range []int{-1, math.MaxInt} {
			_, err = tracker.chargeResponse(ctx, info, &dto.RealtimeUsage{TotalTokens: invalid, InputTokens: invalid})
			require.Error(t, err)
		}
		assert.Equal(t, 10, tracker.finish(ctx, info).TotalTokens)
		assert.Equal(t, []int{6}, billing.targets)
	})
	t.Run("no retry after ambiguous commit", func(t *testing.T) {
		billing := &realtimeRateReservation{failure: model.ErrSettlementCommitUnknown}
		info.Billing = billing
		var tracker realtimeUsageTracker
		_, err := tracker.chargeResponse(ctx, info, segment)
		require.ErrorIs(t, err, model.ErrSettlementCommitUnknown)
		assert.Equal(t, 10, tracker.finish(ctx, info).TotalTokens)
		assert.True(t, info.RealtimeCommitUnknown)
		assert.Equal(t, []int{6}, billing.targets)
	})
}
