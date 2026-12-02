import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { AccountInfo, QuotaGroup } from '../src/types';
import { IdeActiveQuotaResult } from '../src/quota/ideLocalAgyClient';
import { reconcileActiveQuota } from '../src/quota/quotaReconciler';
import { synthesizeResetTimeWithPrecision } from '../src/quota/quotaFormatters';

const Module = require('module');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id: string) {
  if (id === 'vscode') {
    return {
      window: {
        showWarningMessage: () => {},
        showInformationMessage: () => {},
        showErrorMessage: () => {},
        state: { focused: true }
      },
      commands: { executeCommand: () => {} },
      ThemeColor: class {}
    };
  }
  return origRequire.apply(this, arguments as any);
};

const { AccountAutoSwitcher } = require('../src/account/accountAutoSwitcher');

function makeGroup(
  id: 'gemini' | 'claude_gpt',
  pct5h: number | undefined,
  reset5h: string | undefined,
  pctWk: number,
  resetWk: string | undefined,
  opts?: {
    precision5h?: 'exact' | 'coarse_min' | 'coarse_hour' | 'none';
    precisionWk?: 'exact' | 'coarse_min' | 'coarse_hour' | 'none';
    desc5h?: string;
    descWk?: string;
  }
): QuotaGroup {
  const fiveHour =
    pct5h !== undefined
      ? {
          bucketId: `${id}-5h`,
          displayName: 'Five Hour Limit Remaining',
          window: '5h' as const,
          percentage: pct5h,
          remainingFraction: pct5h / 100,
          resetTime: reset5h,
          resetTimePrecision: opts?.precision5h,
          description: opts?.desc5h
        }
      : undefined;
  const weekly = {
    bucketId: `${id}-weekly`,
    displayName: 'Weekly Limit Remaining',
    window: 'weekly' as const,
    percentage: pctWk,
    remainingFraction: pctWk / 100,
    resetTime: resetWk,
    resetTimePrecision: opts?.precisionWk,
    description: opts?.descWk
  };
  return {
    id,
    name: id === 'gemini' ? 'Gemini Models' : 'Claude and GPT models',
    fiveHour,
    weekly,
    buckets: fiveHour ? [fiveHour, weekly] : [weekly]
  };
}

function makeAccount(
  geminiGroup: QuotaGroup,
  lastRefreshedAtMs: number,
  tierBadge: AccountInfo['tierBadge'] = 'PRO'
): AccountInfo {
  return {
    id: 'acc-1',
    email: 'active@example.com',
    name: 'Active User',
    accountType: tierBadge === 'STANDARD FREE' ? 'Standard Free' : 'Google AI Pro',
    tierBadge,
    isActive: true,
    addedAt: '2026-10-20T00:00:00.000Z',
    status: 'healthy',
    quotas: [],
    geminiGroup,
    has5HourQuota: tierBadge !== 'STANDARD FREE',
    hasWeeklyQuota: true,
    lastRefreshedAt: new Date(lastRefreshedAtMs).toISOString()
  };
}

function makeIdeResult(
  geminiGroup: QuotaGroup,
  fetchedAt: number,
  isForced: boolean
): IdeActiveQuotaResult {
  const gPct = geminiGroup.fiveHour?.percentage ?? geminiGroup.weekly?.percentage ?? 0;
  return {
    email: 'active@example.com',
    fetchedAt,
    isForced,
    geminiGroup,
    geminiInstantPercentage: gPct,
    claudeInstantPercentage: 0,
    accountInstantPercentage: gPct,
    overallQuotaPercentage: geminiGroup.weekly?.percentage ?? gPct,
    rawGroups: [{ displayName: 'Gemini Models', buckets: geminiGroup.buckets }]
  };
}

describe('Confidence-Scored Quota Reconciliation Suite', () => {
  it('Case 1: IDE passive RAM delay (30%) cannot block fresh API depletion (3%) in the same active cycle', () => {
    const now = Date.now();
    const reset5h = new Date(now + 3 * 3600 * 1000).toISOString();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

    const apiAcc = makeAccount(makeGroup('gemini', 3, reset5h, 80, resetWk), now - 3000);
    const ideRes = makeIdeResult(makeGroup('gemini', 30, reset5h, 85, resetWk), now - 20000, false);

    const res = reconcileActiveQuota({
      account: apiAcc,
      ideQuota: ideRes,
      target: 'gemini',
      threshold: 5,
      now
    });

    assert.strictEqual(res.winner, 'api');
    assert.strictEqual(res.decision, 'switch');
    assert.ok(res.confidenceGap >= 20, `Expected gap >= 20, got ${res.confidenceGap}`);
  });

  it('Case 2: Fresh forced IDE depletion (2%) beats stale API (30s old, 25%) in the same active cycle', () => {
    const now = Date.now();
    const reset5h = new Date(now + 3 * 3600 * 1000).toISOString();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

    const apiAcc = makeAccount(makeGroup('gemini', 25, reset5h, 80, resetWk), now - 35000);
    const ideRes = makeIdeResult(makeGroup('gemini', 2, reset5h, 80, resetWk), now - 1000, true);

    const res = reconcileActiveQuota({
      account: apiAcc,
      ideQuota: ideRes,
      target: 'gemini',
      threshold: 5,
      now
    });

    assert.strictEqual(res.winner, 'ide');
    assert.strictEqual(res.decision, 'switch');
    assert.ok(res.confidenceGap >= 20, `Expected gap >= 20, got ${res.confidenceGap}`);
  });

  it('Case 3: Expired exact resetTime (> 5s past) normalizes pre-reset 0% to 100% and forbids false switch', () => {
    const now = Date.now();
    const expired5h = new Date(now - 8000).toISOString();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

    const apiAcc = makeAccount(makeGroup('gemini', 0, expired5h, 80, resetWk, { precision5h: 'exact' }), now - 25000);
    const ideRes = makeIdeResult(makeGroup('gemini', 0, expired5h, 80, resetWk, { precision5h: 'exact' }), now - 15000, true);

    const res = reconcileActiveQuota({
      account: apiAcc,
      ideQuota: ideRes,
      target: 'gemini',
      threshold: 5,
      now
    });

    assert.strictEqual(res.apiTargetQuota, 100);
    assert.strictEqual(res.ideTargetQuota, 100);
    assert.strictEqual(res.decision, 'hold');
  });

  it('Case 4: Epoch override picks newer future resetTime (100%) over stuck older cycle (0%)', () => {
    const now = Date.now();
    const oldCycle5h = new Date(now + 10000).toISOString();
    const newCycle5h = new Date(now + 5 * 3600 * 1000).toISOString();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

    const apiAcc = makeAccount(makeGroup('gemini', 100, newCycle5h, 90, resetWk), now - 5000);
    const ideRes = makeIdeResult(makeGroup('gemini', 0, oldCycle5h, 90, resetWk), now - 2000, true);

    const res = reconcileActiveQuota({
      account: apiAcc,
      ideQuota: ideRes,
      target: 'gemini',
      threshold: 5,
      now
    });

    assert.strictEqual(res.winner, 'api');
    assert.strictEqual(res.apiConfidence, 100);
    assert.strictEqual(res.ideConfidence, 0);
    assert.strictEqual(res.decision, 'hold');
  });

  it('Case 5: Near-reset (< 45s) skew triggers tie_break when one side is 0% and the other already reset to 100%; Option B switches immediately when both confirm 0% even at 12s before reset', () => {
    const now = Date.now();
    const nearReset5h = new Date(now + 12000).toISOString();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

    // Skew conflict at 12s remaining -> must request tie_break rather than blindly dropping
    const apiLow = makeAccount(makeGroup('gemini', 0, nearReset5h, 80, resetWk), now - 15000);
    const ideReset = makeIdeResult(makeGroup('gemini', 100, nearReset5h, 80, resetWk), now - 2000, true);
    const conflictRes = reconcileActiveQuota({
      account: apiLow,
      ideQuota: ideReset,
      target: 'gemini',
      threshold: 5,
      now
    });
    assert.strictEqual(conflictRes.nearResetConflict, true);
    assert.strictEqual(conflictRes.decision, 'tie_break');

    // Consensus 0% at 12s before reset -> Option B: still switch immediately
    const ideLow = makeIdeResult(makeGroup('gemini', 0, nearReset5h, 80, resetWk), now - 1000, true);
    const consensusRes = reconcileActiveQuota({
      account: apiLow,
      ideQuota: ideLow,
      target: 'gemini',
      threshold: 5,
      now
    });
    assert.strictEqual(consensusRes.decision, 'switch');
  });

  it('Case 6: Coarse description resetTimes without seconds expose precision metadata and respect hour tolerance', () => {
    const synthHour = synthesizeResetTimeWithPrecision('it will fully refresh in 6 days, 15 hours.');
    assert.strictEqual(synthHour.precision, 'coarse_hour');
    const synthMin = synthesizeResetTimeWithPrecision('fully refresh in 1 hour, 42 minutes.');
    assert.strictEqual(synthMin.precision, 'coarse_min');

    const now = Date.now();
    const apiResetWk = new Date(now + (6 * 24 + 15) * 3600 * 1000 + 25 * 60 * 1000).toISOString(); // exact (+25m within 1h rounding)
    const ideResetWk = new Date(now + (6 * 24 + 15) * 3600 * 1000).toISOString(); // coarse_hour

    const apiAcc = makeAccount(
      makeGroup('gemini', undefined, undefined, 2, apiResetWk, { precisionWk: 'exact' }),
      now - 2000,
      'STANDARD FREE'
    );
    const ideRes = makeIdeResult(
      makeGroup('gemini', undefined, undefined, 25, ideResetWk, { precisionWk: 'coarse_hour' }),
      now - 20000,
      false
    );

    const res = reconcileActiveQuota({
      account: apiAcc,
      ideQuota: ideRes,
      target: 'gemini',
      threshold: 5,
      now
    });

    // Should NOT treat 25m rounding diff as epoch mismatch; monotonic burn picks API 2%
    assert.strictEqual(res.bucketResults[0].epochMismatch, false);
    assert.strictEqual(res.winner, 'api');
    assert.strictEqual(res.decision, 'switch');
  });

  it('Case 7: Active Tie-Breaker forces parallel API + IDE refresh on ambiguous conflict before deciding', async () => {
    const now = Date.now();
    const reset5h = new Date(now + 3 * 3600 * 1000).toISOString();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

    let apiAcc = makeAccount(makeGroup('gemini', 20, reset5h, 80, resetWk), now - 5000);
    const cand = makeAccount(makeGroup('gemini', 90, reset5h, 90, resetWk), now - 5000);
    cand.id = 'cand-1';
    cand.email = 'cand@example.com';
    cand.isActive = false;

    const accounts = [apiAcc, cand];
    let switchedTo: string | null = null;
    let forceApiCount = 0;
    let forceIdeCount = 0;

    const mockStorage: any = {
      getAutoSwitchEnabled: () => true,
      getAutoSwitchTarget: () => 'gemini',
      getAutoSwitchThreshold: () => 5,
      renewRefreshLease: () => {}
    };

    const switcher = new AccountAutoSwitcher(mockStorage, {
      getAccounts: () => accounts,
      getActiveAccount: () => accounts.find((a) => a.isActive),
      switchAccount: async (email: string) => {
        switchedTo = email;
        return true;
      },
      addAccountViaOAuth: async () => null,
      forceRefreshActiveApi: async () => {
        forceApiCount++;
        apiAcc.geminiGroup!.fiveHour!.percentage = 3;
        apiAcc.lastRefreshedAt = new Date().toISOString();
      },
      getIdeActiveQuota: async (opts?: { forceRefresh?: boolean }) => {
        if (opts?.forceRefresh) {
          forceIdeCount++;
          return makeIdeResult(makeGroup('gemini', 3, reset5h, 80, resetWk), Date.now(), true);
        }
        // Passive IDE reports 4% while API is 20%, both fresh -> gap < 20 triggers tie-breaker!
        return makeIdeResult(makeGroup('gemini', 4, reset5h, 80, resetWk), now - 2000, false);
      }
    });

    await switcher.checkAutoSwitch();

    assert.strictEqual(forceApiCount, 1, 'Tie-breaker must force refresh API');
    assert.strictEqual(forceIdeCount, 1, 'Tie-breaker must force refresh IDE');
    assert.strictEqual(switchedTo, 'cand@example.com');
  });

  it('Case 8: Stuck/desynced source at ANY percentage (100%, 45%, etc.) with drifted resetTime cannot override active mid-cycle depletion', () => {
    const now = Date.now();
    const driftedApi5h = new Date(now + 5 * 3600 * 1000).toISOString();
    const activeIde5h = new Date(now + 2 * 3600 * 1000).toISOString();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

    // 8a. API stuck at 100% with rolling resetTime vs forced IDE burn at 3%
    const apiStuck100 = makeAccount(makeGroup('gemini', 100, driftedApi5h, 100, resetWk), now - 3000);
    const ideBurnedForced = makeIdeResult(makeGroup('gemini', 3, activeIde5h, 90, resetWk), now - 1000, true);
    const res100 = reconcileActiveQuota({
      account: apiStuck100,
      ideQuota: ideBurnedForced,
      target: 'gemini',
      threshold: 5,
      now
    });
    assert.strictEqual(res100.winner, 'ide');
    assert.strictEqual(res100.decision, 'switch');
    assert.ok(res100.ideConfidence >= res100.apiConfidence + 20);

    // 8b. API stuck at 45% (mid-quota, NOT full) with drifted resetTime (+3h ahead) vs forced IDE burn at 3%
    const apiStuck45 = makeAccount(makeGroup('gemini', 45, driftedApi5h, 90, resetWk), now - 3000);
    const res45 = reconcileActiveQuota({
      account: apiStuck45,
      ideQuota: ideBurnedForced,
      target: 'gemini',
      threshold: 5,
      now
    });
    assert.strictEqual(res45.winner, 'ide');
    assert.strictEqual(res45.decision, 'switch');

    // 8c. Unforced passive IDE burn vs stuck API requests active tie-break (1 forced confirm) cleanly
    const ideEarlyCycle = new Date(now + (4 * 60 + 50) * 60 * 1000).toISOString();
    const ideBurnedPassive = makeIdeResult(makeGroup('gemini', 4, ideEarlyCycle, 95, resetWk), now - 5000, false);
    const resPassive = reconcileActiveQuota({
      account: apiStuck45,
      ideQuota: ideBurnedPassive,
      target: 'gemini',
      threshold: 5,
      now
    });
    assert.strictEqual(resPassive.winner, 'ide');
    assert.strictEqual(resPassive.decision, 'tie_break');
  });

  it('Case 9: Google surprise mid-cycle bonus reset (100% on one side vs cached 0% on the other) forces parallel tie-breaker instead of false switch', async () => {
    const now = Date.now();
    const oldCycle4h = new Date(now + 4 * 3600 * 1000).toISOString();
    const bonusReset5h = new Date(now + 5 * 3600 * 1000).toISOString();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

    // Unit check: IDE already picked up Google's bonus 100% reset, while API still holds 0% from 20s ago
    const agedApiZero = makeAccount(makeGroup('gemini', 0, oldCycle4h, 80, resetWk), now - 20000);
    const freshIdeBonus = makeIdeResult(makeGroup('gemini', 100, bonusReset5h, 100, resetWk), now - 1000, true);
    const rec = reconcileActiveQuota({
      account: agedApiZero,
      ideQuota: freshIdeBonus,
      target: 'gemini',
      threshold: 5,
      now
    });
    assert.strictEqual(rec.decision, 'tie_break');

    // End-to-end check in AccountAutoSwitcher: parallel tie-breaker refreshes API to 100% and ABORTS switch
    const apiAcc = makeAccount(makeGroup('gemini', 0, oldCycle4h, 80, resetWk), now - 20000);
    const cand = makeAccount(makeGroup('gemini', 90, bonusReset5h, 90, resetWk), now - 5000);
    cand.id = 'cand-bonus';
    cand.email = 'cand.bonus@example.com';
    cand.isActive = false;

    let switchedTo: string | null = null;
    let forceApiCount = 0;

    const switcher = new AccountAutoSwitcher(
      {
        getAutoSwitchEnabled: () => true,
        getAutoSwitchTarget: () => 'gemini',
        getAutoSwitchThreshold: () => 5,
        renewRefreshLease: () => {}
      } as any,
      {
        getAccounts: () => [apiAcc, cand],
        getActiveAccount: () => apiAcc,
        switchAccount: async (email: string) => {
          switchedTo = email;
          return true;
        },
        addAccountViaOAuth: async () => null,
        forceRefreshActiveApi: async () => {
          forceApiCount++;
          // Server returns bonus-reset 100%!
          apiAcc.geminiGroup!.fiveHour!.percentage = 100;
          apiAcc.geminiGroup!.fiveHour!.resetTime = bonusReset5h;
          apiAcc.lastRefreshedAt = new Date().toISOString();
        },
        getIdeActiveQuota: async () =>
          makeIdeResult(makeGroup('gemini', 100, bonusReset5h, 100, resetWk), Date.now(), true)
      }
    );

    await switcher.checkAutoSwitch();

    assert.strictEqual(forceApiCount, 1, 'Must refresh API via tie-breaker before trusting cached 0% against fresh 100%');
    assert.strictEqual(switchedTo, null, 'Must NOT switch away from an account that just received a global bonus reset');
  });
});
