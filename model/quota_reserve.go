package model

import (
	"context"
	"errors"
	"time"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
)

type cacheQuotaResult int

const (
	cacheQuotaInsufficient cacheQuotaResult = iota
	cacheQuotaOK
	cacheQuotaMiss
)

// A single Redis can serve both direct and batch writers. Only the batch
// writer knows when its queue has drained, so keep this marker for the
// lifetime of the counter. Neither marker creates a missing user hash.
const claimWalletCounter = `
redis.call('HSETNX', KEYS[1], 'QuotaGeneration', ARGV[4])
if ARGV[5] == '1' then
  redis.call('HSETNX', KEYS[1], 'BatchQuota', '1')
end
`

const userQuotaReserveScript = `
if tonumber(redis.call('HGET', KEYS[1], 'Id') or '0') ~= tonumber(ARGV[2])
  or tonumber(redis.call('HGET', KEYS[1], 'CacheSchema') or '0') ~= tonumber(ARGV[3])
  or redis.call('HEXISTS', KEYS[1], 'Quota') == 0 then
  return 'miss'
end
local quota = tonumber(redis.call('HGET', KEYS[1], 'Quota'))
if quota == nil or quota < tonumber(ARGV[1]) then
  return 'insufficient'
end
redis.call('HINCRBY', KEYS[1], 'Quota', -tonumber(ARGV[1]))
` + claimWalletCounter + `
return redis.call('HGET', KEYS[1], 'QuotaGeneration')`

const userQuotaDeltaScript = `
if tonumber(redis.call('HGET', KEYS[1], 'Id') or '0') ~= tonumber(ARGV[2])
  or tonumber(redis.call('HGET', KEYS[1], 'CacheSchema') or '0') ~= tonumber(ARGV[3])
  or redis.call('HEXISTS', KEYS[1], 'Quota') == 0 then
  return -1
end
redis.call('HINCRBY', KEYS[1], 'Quota', ARGV[1])
` + claimWalletCounter + `
return 1`

// Reload a stale direct-only balance from SQL. If this counter also
// includes queued changes, undo only the rejected reservation.
const rejectedWalletReservationScript = matchQuotaGeneration + `
if redis.call('HEXISTS', KEYS[1], 'BatchQuota') == 0 then
  return redis.call('DEL', KEYS[1])
end
` + userQuotaDeltaScript

const tokenQuotaReserveScript = `
if tonumber(redis.call('HGET', KEYS[1], 'Id') or '0') ~= tonumber(ARGV[2])
  or redis.call('HEXISTS', KEYS[1], 'RemainQuota') == 0
  or redis.call('HEXISTS', KEYS[1], 'UsedQuota') == 0 then
  return -1
end
local remain = tonumber(redis.call('HGET', KEYS[1], 'RemainQuota'))
local unlimited = ARGV[4] == '1' and redis.call('HGET', KEYS[1], 'UnlimitedQuota') == 'true'
if remain == nil or (not unlimited and remain < tonumber(ARGV[1])) then
  return 0
end
redis.call('HINCRBY', KEYS[1], 'RemainQuota', -tonumber(ARGV[1]))
redis.call('HINCRBY', KEYS[1], 'UsedQuota', tonumber(ARGV[1]))
redis.call('HSET', KEYS[1], 'AccessedTime', ARGV[3])
return 1`

const tokenQuotaDeltaScript = `
if tonumber(redis.call('HGET', KEYS[1], 'Id') or '0') ~= tonumber(ARGV[2])
  or redis.call('HEXISTS', KEYS[1], 'RemainQuota') == 0
  or redis.call('HEXISTS', KEYS[1], 'UsedQuota') == 0 then
  return -1
end
redis.call('HINCRBY', KEYS[1], 'RemainQuota', tonumber(ARGV[1]))
redis.call('HINCRBY', KEYS[1], 'UsedQuota', -tonumber(ARGV[1]))
redis.call('HSET', KEYS[1], 'AccessedTime', ARGV[3])
return 1`

func quotaResultFromLua(result int, err error) (cacheQuotaResult, error) {
	if err != nil {
		return cacheQuotaMiss, err
	}
	switch result {
	case 1:
		return cacheQuotaOK, nil
	case 0:
		return cacheQuotaInsufficient, nil
	default:
		return cacheQuotaMiss, nil
	}
}

func cacheTryReserveUserQuota(userID int, amount int64) (cacheQuotaResult, string, error) {
	result, err := common.RDB.Eval(context.Background(), userQuotaReserveScript,
		[]string{getUserCacheKey(userID)}, amount, userID, userCacheSchemaVersion, common.GetUUID(), common.BatchUpdateEnabled).Text()
	if err != nil || result == "miss" {
		return cacheQuotaMiss, "", err
	}
	if result == "insufficient" {
		return cacheQuotaInsufficient, "", nil
	}
	return cacheQuotaOK, result, nil
}

func cacheApplyUserQuotaDelta(userID int, delta int64) (cacheQuotaResult, error) {
	result, err := common.RDB.Eval(context.Background(), userQuotaDeltaScript,
		[]string{getUserCacheKey(userID)}, delta, userID, userCacheSchemaVersion, common.GetUUID(), common.BatchUpdateEnabled).Int()
	return quotaResultFromLua(result, err)
}

func cacheTryReserveTokenQuota(id int, key string, amount int64) (cacheQuotaResult, error) {
	result, err := common.RDB.Eval(context.Background(), tokenQuotaReserveScript,
		[]string{getTokenCacheKey(key)}, amount, id, common.GetTimestamp()).Int()
	return quotaResultFromLua(result, err)
}

func cacheApplyTokenQuotaDelta(id int, key string, delta int64) (cacheQuotaResult, error) {
	result, err := common.RDB.Eval(context.Background(), tokenQuotaDeltaScript,
		[]string{getTokenCacheKey(key)}, delta, id, common.GetTimestamp()).Int()
	return quotaResultFromLua(result, err)
}

func applyUserQuotaDelta(tx *gorm.DB, id, delta int) error {
	result := tx.Model(&User{}).Where("id = ?", id).Update("quota", gorm.Expr("quota + ?", delta))
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

func persistTokenQuotaDelta(id int, delta int) error {
	if common.BatchUpdateEnabled {
		addNewRecord(BatchUpdateTypeTokenQuota, id, delta)
		return nil
	}
	return applyTokenQuotaDelta(DB, id, delta)
}

func applyTokenQuotaDelta(tx *gorm.DB, id, delta int) error {
	result := tx.Model(&Token{}).Where("id = ?", id).Updates(
		map[string]any{
			"remain_quota":  gorm.Expr("remain_quota + ?", delta),
			"used_quota":    gorm.Expr("used_quota - ?", delta),
			"accessed_time": common.GetTimestamp(),
		},
	)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

func reserveUserQuotaDB(id int, quota int) (bool, error) {
	result := DB.Model(&User{}).
		Where("id = ? AND quota >= ?", id, quota).
		Update("quota", gorm.Expr("quota - ?", quota))
	return result.RowsAffected == 1, result.Error
}

func reserveTokenQuotaDB(id int, quota int) (bool, error) {
	result := DB.Model(&Token{}).
		Where("id = ? AND remain_quota >= ?", id, quota).
		Updates(map[string]any{
			"remain_quota":  gorm.Expr("remain_quota - ?", quota),
			"used_quota":    gorm.Expr("used_quota + ?", quota),
			"accessed_time": common.GetTimestamp(),
		})
	return result.RowsAffected == 1, result.Error
}

// TryReserveUserQuota atomically checks and deducts a user's wallet quota.
// Batch mode trusts the live counter until flush. In direct mode another
// instance may already have charged the same wallet through a different Redis.
func TryReserveUserQuota(id int, quota int) (bool, error) {
	if quota < 0 {
		return false, errors.New("quota cannot be negative")
	}
	if quota == 0 {
		return true, nil
	}
	if !common.RedisEnabled {
		return reserveUserQuotaDB(id, quota)
	}

	result, generation, err := cacheTryReserveUserQuota(id, int64(quota))
	if err == nil && result == cacheQuotaMiss {
		if _, hydrateErr := GetUserCache(id); hydrateErr == nil {
			result, generation, err = cacheTryReserveUserQuota(id, int64(quota))
		}
	}
	if err != nil || result == cacheQuotaMiss {
		if err != nil {
			common.SysLog(common.LogText("user quota cache reserve unavailable, falling back to database: %s", err.Error()))
		}
		return reserveUserQuotaDB(id, quota)
	}
	if result == cacheQuotaInsufficient {
		return false, nil
	}
	if common.BatchUpdateEnabled {
		addNewRecord(BatchUpdateTypeUserQuota, id, -quota)
		return true, nil
	}

	reserved, err := reserveUserQuotaDB(id, quota)
	if reserved && err == nil {
		return true, nil
	}
	if err == nil {
		// Only a rejected UPDATE needs to distinguish a deleted user from
		// insufficient funds. Never refund the reservation into a newer hash.
		err = DB.Select("id").Take(&User{}, "id = ?", id).Error
	}
	script := matchQuotaGeneration + userQuotaDeltaScript
	if err == nil {
		script = rejectedWalletReservationScript
	}
	if cacheErr := common.RDB.Eval(context.Background(), script, []string{getUserCacheKey(id)},
		quota, id, userCacheSchemaVersion, generation).Err(); cacheErr != nil {
		common.SysError(common.LogText("failed to sync settlement for user %d: %s", id, cacheErr))
	}
	return false, err
}

// TryReserveTokenQuota atomically checks and deducts a token quota. Unlimited
// tokens skip the balance check but still update remain/used accounting.
func TryReserveTokenQuota(id int, key string, quota int, unlimited bool) (bool, error) {
	if quota < 0 {
		return false, errors.New("quota cannot be negative")
	}
	if quota == 0 {
		return true, nil
	}
	if unlimited {
		return true, DecreaseTokenQuota(id, key, quota)
	}
	if !common.RedisEnabled {
		return reserveTokenQuotaDB(id, quota)
	}

	result, err := cacheTryReserveTokenQuota(id, key, int64(quota))
	if err == nil && result == cacheQuotaMiss {
		if _, hydrateErr := GetTokenByKey(key, true); hydrateErr == nil {
			result, err = cacheTryReserveTokenQuota(id, key, int64(quota))
		}
	}
	if err != nil || result == cacheQuotaMiss {
		if err != nil {
			common.SysLog(common.LogText("token quota cache reserve unavailable, falling back to database: %s", err.Error()))
		}
		return reserveTokenQuotaDB(id, quota)
	}
	if result == cacheQuotaInsufficient {
		return false, nil
	}
	if err = persistTokenQuotaDelta(id, -quota); err != nil {
		compensated, compensateErr := cacheApplyTokenQuotaDelta(id, key, int64(quota))
		if compensateErr != nil || compensated != cacheQuotaOK {
			common.SysError(common.LogText("failed to compensate reserved token quota: result=%d error=%v", compensated, compensateErr))
		}
		return false, err
	}
	return true, nil
}

// ReserveRealtimeQuota checks the available balance and reserves both sides
// of a live response together. A lost COMMIT acknowledgement must not turn
// into a second debit on disconnect. Redis batch writers keep their queues.
func ReserveRealtimeQuota(walletID, subscriptionID, delta int, token *SettlementToken) error {
	if delta <= 0 || delta > common.MaxQuota || (walletID > 0) == (subscriptionID > 0) || token != nil && token.ID <= 0 {
		return errors.New("invalid realtime reservation")
	}
	var unlimited bool
	// Hydrate before taking any SQL locks. Cache misses inside a transaction
	// could otherwise need a second connection or load a pre-commit balance.
	if common.RedisEnabled {
		if walletID > 0 {
			if _, err := GetUserCache(walletID); err != nil {
				return err
			}
		}
		if token != nil {
			current, err := GetTokenByKey(token.Key, false)
			if err != nil {
				return err
			}
			unlimited = current.UnlimitedQuota
		}
	}

	var err error
	batch := common.BatchUpdateEnabled && common.RedisEnabled
	if batch && walletID > 0 {
		if err := reserveRealtimeCounters(walletID, delta, token, unlimited); err != nil {
			return err
		}
		addNewRecord(BatchUpdateTypeUserQuota, walletID, -delta)
	} else {
		err = settlementTransaction(func(tx *gorm.DB) error {
			if subscriptionID > 0 {
				if err := postConsumeUserSubscriptionDeltaTx(tx, subscriptionID, int64(delta)); err != nil {
					return err
				}
			} else if err := applyUserQuotaDelta(tx.Where("quota >= ?", delta), walletID, -delta); err != nil {
				return err
			}
			if token != nil && !batch {
				// A token can change limits during a live connection.
				tokenDB := tx.Where("(unlimited_quota = ? OR remain_quota >= ?)", true, delta)
				if err := applyTokenQuotaDelta(tokenDB, token.ID, -delta); err != nil {
					return err
				}
			}
			if common.RedisEnabled {
				return reserveRealtimeCounters(walletID, delta, token, unlimited)
			}
			return nil
		})
	}
	// A lost subscription COMMIT reply does not undo the confirmed Redis
	// token debit. Persist that debit once, without retrying the subscription.
	if batch && token != nil && (err == nil || errors.Is(err, ErrSettlementCommitUnknown)) {
		addNewRecord(BatchUpdateTypeTokenQuota, token.ID, -delta)
	}
	return err
}

// A lost EVAL reply can trigger both a Redis client retry and a final debit
// on disconnect. Return the same result for the lifetime of this operation.
// The receipt shares the counter's slot and outlives the bounded retry.
func realtimeCounter(script, key string, args ...any) (string, error) {
	const before = `
local previous = redis.call('GET', KEYS[2])
if previous then return previous end
local function apply()
`
	const after = `
end
local result = tostring(apply())
redis.call('SET', KEYS[2], result, 'EX', 60)
return result`
	receipt := "realtime:{" + key + "}:" + common.GetUUID()
	keys := []string{key, receipt}
	for range 2 {
		ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
		result, err := common.RDB.Eval(ctx, before+script+after, keys, args...).Text()
		cancel()
		if err == nil {
			return result, nil
		}
	}
	// The cache may still be readable after losing both command replies.
	ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer cancel()
	return common.RDB.Get(ctx, receipt).Result()
}

// Other writers may have unflushed debits. A miss after hydration must
// stop the stream rather than bypassing the live balance with a SQL debit.
func reserveRealtimeCounters(walletID, delta int, token *SettlementToken, unlimited bool) error {
	var generation string
	if walletID > 0 {
		result, err := realtimeCounter(userQuotaReserveScript, getUserCacheKey(walletID),
			delta, walletID, userCacheSchemaVersion, common.GetUUID(), common.BatchUpdateEnabled)
		if err != nil {
			return err
		}
		if result == "insufficient" || result == "miss" {
			return errors.New("insufficient realtime wallet quota")
		}
		generation = result
	}
	if token == nil {
		return nil
	}
	// Only verified metadata and the current Redis hash can grant unlimited use.
	result, err := realtimeCounter(tokenQuotaReserveScript, getTokenCacheKey(token.Key),
		delta, token.ID, common.GetTimestamp(), unlimited)
	if err == nil && result != "1" {
		err = errors.New("insufficient realtime token quota")
	}
	if err != nil && generation != "" {
		// Compensate this reservation only while its generation is live.
		if _, rollback := realtimeCounter(matchQuotaGeneration+userQuotaDeltaScript, getUserCacheKey(walletID),
			delta, walletID, userCacheSchemaVersion, generation); rollback != nil {
			common.SysError(common.LogText("failed to sync settlement for user %d: %s", walletID, rollback))
		}
	}
	return err
}
