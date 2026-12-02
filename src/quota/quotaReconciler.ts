import { AccountInfo, AutoSwitchTarget, QuotaBucket, ResetTimePrecision } from '../types';
import { MODEL_WEIGHTS, SAFE_WEEKLY_THRESHOLDS } from '../constants';
import { calculateModulatedInstantQuota } from './quotaCalculator';
import { synthesizeResetTimeWithPrecision } from './quotaFormatters';
import type { IdeActiveQuotaResult } from './ideLocalAgyClient';

export const RECONCILER_CONSTANTS = {
  RESET_EXPIRED_GRACE_MS: 5000,
  COARSE_MIN_EXPIRED_GRACE_MS: 180000,
  SAME_CYCLE_TOLERANCE_MS: 120000,
  COARSE_HOUR_EPOCH_TOLERANCE_MS: 7200000,
  NEAR_RESET_SKEW_WINDOW_MS: 45000,
  DECISIVE_CONFIDENCE_GAP: 20,
  MIN_TRUST_SCORE: 60,
  POST_SWITCH_IDE_SETTLE_MS: 15000,
  MAX_MONOTONIC_AGE_MS: 120000,
  TIE_BREAKER_COOLDOWN_MS: 15000
} as const;

export type ReconcileSource = 'api' | 'ide' | 'consensus' | 'none';
export type ReconcileDecision = 'switch' | 'hold' | 'tie_break';

export interface BucketReconcileResult {
  key: 'gemini_5h' | 'gemini_weekly' | 'claude_5h' | 'claude_weekly';
  apiPct?: number;
  idePct?: number;
  reconciledPct?: number;
  apiConfidence: number;
  ideConfidence: number;
  winner: ReconcileSource;
  nearResetConflict: boolean;
  epochMismatch: boolean;
  reason: string;
}

export interface ReconcileActiveQuotaInput {
  account: AccountInfo;
  ideQuota?: IdeActiveQuotaResult | null;
  target: AutoSwitchTarget;
  threshold: number;
  now?: number;
  lastSwitchCompletedAt?: number;
  postSwitchSettleMs?: number;
  isIdeQuotaVerified?: boolean;
  postTieBreaker?: boolean;
}

export interface ReconcileActiveQuotaResult {
  apiTargetQuota: number;
  ideTargetQuota?: number;
  reconciledTargetQuota: number;
  hasValidIdeData: boolean;
  apiConfidence: number;
  ideConfidence: number;
  confidenceGap: number;
  winner: ReconcileSource;
  decision: ReconcileDecision;
  nearResetConflict: boolean;
  bucketResults: BucketReconcileResult[];
  summary: string;
}

interface NormalizedBucket {
  rawPct: number;
  effectivePct: number;
  rawResetMs?: number;
  precision: ResetTimePrecision;
  isExpiredCycle: boolean;
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function resolvePrecision(bucket: QuotaBucket): ResetTimePrecision {
  if (bucket.resetTimePrecision) return bucket.resetTimePrecision;
  if (bucket.resetTime) return 'exact';
  if (bucket.description) {
    return synthesizeResetTimeWithPrecision(bucket.description).precision;
  }
  return 'none';
}

function normalizeBucket(bucket: QuotaBucket | undefined, now: number): NormalizedBucket | undefined {
  if (!bucket || bucket.disabled || bucket.percentage < 0) return undefined;
  const rawPct = bucket.percentage;
  let precision = resolvePrecision(bucket);
  let rawResetMs: number | undefined;

  if (bucket.resetTime) {
    const parsed = Date.parse(bucket.resetTime);
    if (!Number.isNaN(parsed)) {
      rawResetMs = parsed;
    } else {
      precision = 'none';
    }
  } else if (bucket.description) {
    const synth = synthesizeResetTimeWithPrecision(bucket.description);
    if (synth.resetTime) {
      const parsed = Date.parse(synth.resetTime);
      if (!Number.isNaN(parsed)) {
        rawResetMs = parsed;
        precision = synth.precision;
      }
    }
  }

  let isExpiredCycle = false;
  if (rawResetMs !== undefined) {
    if (precision === 'exact' && now - rawResetMs > RECONCILER_CONSTANTS.RESET_EXPIRED_GRACE_MS) {
      isExpiredCycle = true;
    } else if (precision === 'coarse_min' && now - rawResetMs > RECONCILER_CONSTANTS.COARSE_MIN_EXPIRED_GRACE_MS) {
      isExpiredCycle = true;
    }
  }

  return {
    rawPct,
    effectivePct: isExpiredCycle ? 100 : rawPct,
    rawResetMs,
    precision,
    isExpiredCycle
  };
}

function computeAgeDecay(ageMs: number): number {
  if (ageMs <= 10000) return 0;
  if (ageMs <= 30000) return ((ageMs - 10000) / 20000) * 15;
  if (ageMs <= 90000) return 15 + ((ageMs - 30000) / 60000) * 20;
  return 50;
}

function computeResetGrounding(b: NormalizedBucket): number {
  if (b.isExpiredCycle) return 0;
  if (b.rawResetMs !== undefined) {
    if (b.precision === 'exact') return 10;
    if (b.precision === 'coarse_min') return 5;
    if (b.precision === 'coarse_hour') return 2;
  }
  return b.effectivePct < 100 ? -20 : 0;
}

function getEpochToleranceMs(p1: ResetTimePrecision, p2: ResetTimePrecision): number {
  if (p1 === 'coarse_hour' || p2 === 'coarse_hour') {
    return RECONCILER_CONSTANTS.COARSE_HOUR_EPOCH_TOLERANCE_MS;
  }
  return RECONCILER_CONSTANTS.SAME_CYCLE_TOLERANCE_MS;
}

function resolveGroupBucketsFromAccount(account: AccountInfo): {
  isFreeLike: boolean;
  gemini5h?: QuotaBucket;
  geminiWeekly?: QuotaBucket;
  claude5h?: QuotaBucket;
  claudeWeekly?: QuotaBucket;
} {
  const isFree = !account.tierBadge || account.tierBadge === 'STANDARD FREE' || account.accountType?.toLowerCase().includes('free') === true;
  const isPlus = account.tierBadge === 'PLUS' || account.accountType?.toLowerCase().includes('plus') === true;
  const quotas = account.quotas || [];
  const weeklyQuotas = quotas.filter((q) => q.windowType === 'weekly' && !q.disabled && q.percentage >= 0);
  const fiveHourQuotas = isFree ? [] : quotas.filter((q) => q.windowType === '5h' && !q.disabled && q.percentage >= 0);

  const geminiGroup = account.geminiGroup || account.quotaGroups?.find((g) => g.id === 'gemini' || g.name.toLowerCase().includes('gemini'));
  const claudeGroup = account.claudeGptGroup || account.quotaGroups?.find((g) => g.id === 'claude_gpt' || g.name.toLowerCase().includes('claude') || g.name.toLowerCase().includes('gpt'));

  const toFallbackBucket = (q: any, window: '5h' | 'weekly', id: string): QuotaBucket | undefined => {
    if (!q) return undefined;
    return {
      bucketId: id,
      displayName: q.displayName || id,
      window,
      remainingFraction: q.remainingFraction ?? q.percentage / 100,
      percentage: q.percentage,
      resetTime: q.resetTime,
      description: q.description,
      disabled: q.disabled
    };
  };

  const gemini5h = isFree
    ? undefined
    : geminiGroup?.fiveHour || toFallbackBucket(fiveHourQuotas.find((q) => q.displayName.toLowerCase().includes('gemini') || q.displayName.toLowerCase().includes('flash')), '5h', 'gemini-5h');
  const geminiWeekly = geminiGroup?.weekly || toFallbackBucket(weeklyQuotas.find((q) => q.displayName.toLowerCase().includes('gemini') || q.displayName.toLowerCase().includes('pro')), 'weekly', 'gemini-weekly');
  const claude5h = isFree
    ? undefined
    : claudeGroup?.fiveHour || toFallbackBucket(fiveHourQuotas.find((q) => q.displayName.toLowerCase().includes('claude') || q.displayName.toLowerCase().includes('gpt')), '5h', '3p-5h');
  const claudeWeekly = claudeGroup?.weekly || toFallbackBucket(weeklyQuotas.find((q) => q.displayName.toLowerCase().includes('claude') || q.displayName.toLowerCase().includes('gpt')), 'weekly', '3p-weekly');

  const isPlusWeeklyOnly = isPlus && !gemini5h && !claude5h;
  return {
    isFreeLike: isFree || isPlusWeeklyOnly,
    gemini5h,
    geminiWeekly,
    claude5h,
    claudeWeekly
  };
}

function hasUsableIdeGroupPayload(ideQuota: IdeActiveQuotaResult, target: AutoSwitchTarget): boolean {
  if (!Array.isArray(ideQuota.rawGroups) || ideQuota.rawGroups.length === 0) {
    return Boolean(
      ideQuota.geminiGroup?.fiveHour ||
      ideQuota.geminiGroup?.weekly ||
      ideQuota.claudeGptGroup?.fiveHour ||
      ideQuota.claudeGptGroup?.weekly
    );
  }
  if (target === 'gemini') {
    return Boolean(ideQuota.geminiGroup?.fiveHour || ideQuota.geminiGroup?.weekly);
  }
  if (target === 'claude') {
    return Boolean(ideQuota.claudeGptGroup?.fiveHour || ideQuota.claudeGptGroup?.weekly);
  }
  return Boolean(
    ideQuota.geminiGroup?.fiveHour ||
    ideQuota.geminiGroup?.weekly ||
    ideQuota.claudeGptGroup?.fiveHour ||
    ideQuota.claudeGptGroup?.weekly
  );
}

function reconcileSingleBucket(
  key: BucketReconcileResult['key'],
  apiRaw: QuotaBucket | undefined,
  ideRaw: QuotaBucket | undefined,
  ctx: {
    now: number;
    apiAgeMs: number;
    ideAgeMs: number;
    ideIsForcedOrVerified: boolean;
    insideSettleWindow: boolean;
    threshold: number;
  }
): BucketReconcileResult {
  const api = normalizeBucket(apiRaw, ctx.now);
  const ide = normalizeBucket(ideRaw, ctx.now);

  if (!api && !ide) {
    return {
      key,
      apiConfidence: 0,
      ideConfidence: 0,
      winner: 'none',
      nearResetConflict: false,
      epochMismatch: false,
      reason: 'no_data'
    };
  }

  if (api && !ide) {
    const score = clampScore(85 - computeAgeDecay(ctx.apiAgeMs) + computeResetGrounding(api));
    return {
      key,
      apiPct: api.effectivePct,
      reconciledPct: api.effectivePct,
      apiConfidence: score,
      ideConfidence: 0,
      winner: 'api',
      nearResetConflict: false,
      epochMismatch: false,
      reason: api.isExpiredCycle ? 'api_expired_reset_to_100' : 'api_only'
    };
  }

  if (!api && ide) {
    const base = ctx.ideIsForcedOrVerified ? 80 : 55;
    const settle = ctx.insideSettleWindow ? 40 : 0;
    const score = clampScore(base - computeAgeDecay(ctx.ideAgeMs) - settle + computeResetGrounding(ide));
    return {
      key,
      idePct: ide.effectivePct,
      reconciledPct: ide.effectivePct,
      apiConfidence: 0,
      ideConfidence: score,
      winner: 'ide',
      nearResetConflict: false,
      epochMismatch: false,
      reason: ide.isExpiredCycle ? 'ide_expired_reset_to_100' : 'ide_only'
    };
  }

  // Both API and IDE have data for this bucket
  const a = api!;
  const b = ide!;

  // Expired vs active cycle resolution
  if (a.isExpiredCycle && !b.isExpiredCycle && b.effectivePct >= 100) {
    return {
      key,
      apiPct: a.effectivePct,
      idePct: b.effectivePct,
      reconciledPct: b.effectivePct,
      apiConfidence: 0,
      ideConfidence: 100,
      winner: 'ide',
      nearResetConflict: false,
      epochMismatch: true,
      reason: 'api_cycle_expired_ide_fresh_100'
    };
  }
  if (b.isExpiredCycle && !a.isExpiredCycle && a.effectivePct >= 100) {
    return {
      key,
      apiPct: a.effectivePct,
      idePct: b.effectivePct,
      reconciledPct: a.effectivePct,
      apiConfidence: 100,
      ideConfidence: 0,
      winner: 'api',
      nearResetConflict: false,
      epochMismatch: true,
      reason: 'ide_cycle_expired_api_fresh_100'
    };
  }

  // Epoch override ONLY triggers on a genuine post-reset cycle transition:
  // 1) Reset timestamps differ across cycles (> tolMs), AND
  // 2) The older cycle has actually ended or reached its reset boundary (<= tolMs from now), AND
  // 3) The newer-cycle source reports >= quota than the older-cycle source.
  // If the older-timer side still has plenty of time left in its active cycle (> tolMs),
  // NO reset happened — the further-future source (at 100%, 60%, 45%, etc.) is desynced/stale, not a newer epoch.
  const tolMs = getEpochToleranceMs(a.precision, b.precision);
  let aEpochDesync = false;
  let bEpochDesync = false;

  if (!a.isExpiredCycle && !b.isExpiredCycle && a.rawResetMs !== undefined && b.rawResetMs !== undefined) {
    const diffMs = a.rawResetMs - b.rawResetMs;
    if (Math.abs(diffMs) > tolMs) {
      if (diffMs > 0) {
        const bCycleEndedOrAtBoundary = b.rawResetMs - ctx.now <= tolMs;
        if (bCycleEndedOrAtBoundary && a.effectivePct >= b.effectivePct) {
          return {
            key,
            apiPct: a.effectivePct,
            idePct: b.effectivePct,
            reconciledPct: a.effectivePct,
            apiConfidence: 100,
            ideConfidence: 0,
            winner: 'api',
            nearResetConflict: false,
            epochMismatch: true,
            reason: 'api_newer_reset_epoch'
          };
        }
        // `b` is still mid-cycle while `a` has a higher pct + drifted resetTime -> `a` is desynced/unstarted (any %)
        if (a.effectivePct > b.effectivePct && !bCycleEndedOrAtBoundary) {
          aEpochDesync = true;
        }
      } else {
        const aCycleEndedOrAtBoundary = a.rawResetMs - ctx.now <= tolMs;
        if (aCycleEndedOrAtBoundary && b.effectivePct >= a.effectivePct) {
          return {
            key,
            apiPct: a.effectivePct,
            idePct: b.effectivePct,
            reconciledPct: b.effectivePct,
            apiConfidence: 0,
            ideConfidence: 100,
            winner: 'ide',
            nearResetConflict: false,
            epochMismatch: true,
            reason: 'ide_newer_reset_epoch'
          };
        }
        if (b.effectivePct > a.effectivePct && !aCycleEndedOrAtBoundary) {
          bEpochDesync = true;
        }
      }
    }
  } else if (a.effectivePct > b.effectivePct && a.rawResetMs === undefined && !b.isExpiredCycle && b.rawResetMs !== undefined && b.rawResetMs - ctx.now > tolMs) {
    aEpochDesync = true;
  } else if (b.effectivePct > a.effectivePct && b.rawResetMs === undefined && !a.isExpiredCycle && a.rawResetMs !== undefined && a.rawResetMs - ctx.now > tolMs) {
    bEpochDesync = true;
  }

  // Determine exact reset timestamp (ignore desynced source's drifted timestamp; prefer active cycle)
  let exactResetMs: number | undefined;
  if (!aEpochDesync && a.precision === 'exact' && a.rawResetMs !== undefined && !a.isExpiredCycle) {
    exactResetMs = a.rawResetMs;
  } else if (!bEpochDesync && b.precision === 'exact' && b.rawResetMs !== undefined && !b.isExpiredCycle) {
    exactResetMs = b.rawResetMs;
  }

  const timeToExactResetMs = exactResetMs !== undefined ? exactResetMs - ctx.now : undefined;
  const isNearResetWindow =
    timeToExactResetMs !== undefined &&
    timeToExactResetMs > 0 &&
    timeToExactResetMs <= RECONCILER_CONSTANTS.NEAR_RESET_SKEW_WINDOW_MS;

  const isResetSkewRisk =
    isNearResetWindow ||
    (timeToExactResetMs !== undefined &&
      timeToExactResetMs > 0 &&
      timeToExactResetMs <= 60000 &&
      (a.effectivePct >= 100 || b.effectivePct >= 100));

  const apiBase = 85;
  const ideBase = ctx.ideIsForcedOrVerified ? 80 : 55;

  let apiScore = apiBase - computeAgeDecay(ctx.apiAgeMs) + computeResetGrounding(a);
  let ideScore =
    ideBase -
    computeAgeDecay(ctx.ideAgeMs) -
    (ctx.insideSettleWindow ? 40 : 0) +
    computeResetGrounding(b);

  if (aEpochDesync) {
    apiScore -= 20;
  }
  if (bEpochDesync) {
    ideScore -= 20;
  }

  // Same-cycle monotonic burn bonus: within an active cycle (> 45s before reset), quota only drops
  if (!isResetSkewRisk && !a.isExpiredCycle && !b.isExpiredCycle) {
    const sameOrderDropApi = a.effectivePct + 2 <= b.effectivePct && ctx.apiAgeMs <= RECONCILER_CONSTANTS.MAX_MONOTONIC_AGE_MS;
    const sameOrderDropIde = b.effectivePct + 2 <= a.effectivePct && ctx.ideAgeMs <= RECONCILER_CONSTANTS.MAX_MONOTONIC_AGE_MS;

    if (sameOrderDropApi && !ctx.insideSettleWindow) {
      apiScore += a.rawResetMs === undefined && b.precision === 'exact' ? 15 : 25;
    } else if (sameOrderDropApi && ctx.insideSettleWindow) {
      apiScore += 25;
    }

    if (sameOrderDropIde && !ctx.insideSettleWindow) {
      ideScore += b.rawResetMs === undefined && a.precision === 'exact' ? 15 : 25;
    }
  }

  let nearResetConflict = false;
  if (isNearResetWindow) {
    const apiLowIde100 = a.effectivePct <= ctx.threshold && b.effectivePct >= 100;
    const ideLowApi100 = b.effectivePct <= ctx.threshold && a.effectivePct >= 100;
    if (apiLowIde100) {
      apiScore -= 25;
      nearResetConflict = true;
    } else if (ideLowApi100) {
      ideScore -= 25;
      nearResetConflict = true;
    }
  }

  const finalApiScore = clampScore(apiScore);
  const finalIdeScore = clampScore(ideScore);

  let winner: ReconcileSource;
  let reconciledPct: number;
  if (a.effectivePct === b.effectivePct) {
    winner = 'consensus';
    reconciledPct = a.effectivePct;
  } else if (finalApiScore > finalIdeScore) {
    winner = 'api';
    reconciledPct = a.effectivePct;
  } else if (finalIdeScore > finalApiScore) {
    winner = 'ide';
    reconciledPct = b.effectivePct;
  } else {
    winner = a.effectivePct <= b.effectivePct ? 'api' : 'ide';
    reconciledPct = isNearResetWindow
      ? Math.max(a.effectivePct, b.effectivePct)
      : Math.min(a.effectivePct, b.effectivePct);
  }

  return {
    key,
    apiPct: a.effectivePct,
    idePct: b.effectivePct,
    reconciledPct,
    apiConfidence: finalApiScore,
    ideConfidence: finalIdeScore,
    winner,
    nearResetConflict,
    epochMismatch: false,
    reason: nearResetConflict
      ? 'near_reset_skew_conflict'
      : winner === 'consensus'
        ? 'consensus'
        : `${winner}_higher_confidence`
  };
}

function computeFamilyInstant(
  p5h: number | undefined,
  pWk: number | undefined,
  safeThreshold: number,
  isFreeLike: boolean
): number | undefined {
  if (isFreeLike) {
    return pWk ?? p5h;
  }
  if (p5h !== undefined && pWk !== undefined) {
    return calculateModulatedInstantQuota(p5h, pWk, safeThreshold);
  }
  return p5h ?? pWk;
}

function combineFamilies(
  target: AutoSwitchTarget,
  geminiInst: number | undefined,
  claudeInst: number | undefined
): number {
  if (target === 'gemini') return geminiInst ?? 0;
  if (target === 'claude') return claudeInst ?? 0;
  if (geminiInst !== undefined && claudeInst !== undefined) {
    return Math.round(geminiInst * MODEL_WEIGHTS.GEMINI + claudeInst * MODEL_WEIGHTS.CLAUDE);
  }
  return geminiInst ?? claudeInst ?? 0;
}

/**
 * Computes confidence scores and reconciles active account quota between Direct API and local IDE (agy.exe).
 * Used strictly under the hood for auto-switch decisions without mutating Sidebar (API) or Status Bar (IDE) displays.
 */
export function reconcileActiveQuota(input: ReconcileActiveQuotaInput): ReconcileActiveQuotaResult {
  const now = input.now ?? Date.now();
  const settleMs = input.postSwitchSettleMs ?? RECONCILER_CONSTANTS.POST_SWITCH_IDE_SETTLE_MS;
  const insideSettleWindow = Boolean(
    input.lastSwitchCompletedAt &&
    input.lastSwitchCompletedAt > 0 &&
    now - input.lastSwitchCompletedAt < settleMs
  );

  const apiAgeMs = input.account.lastRefreshedAt
    ? Math.max(0, now - (Date.parse(input.account.lastRefreshedAt) || now))
    : 120000;

  const ideMatchesEmail = Boolean(
    input.ideQuota &&
    input.ideQuota.email &&
    input.ideQuota.email.trim().toLowerCase() === input.account.email.trim().toLowerCase()
  );
  const hasValidIdeData = Boolean(
    ideMatchesEmail &&
    input.ideQuota &&
    hasUsableIdeGroupPayload(input.ideQuota, input.target)
  );

  const ideAgeMs =
    hasValidIdeData && input.ideQuota?.fetchedAt
      ? Math.max(0, now - input.ideQuota.fetchedAt)
      : input.ideQuota?.isForced
        ? 0
        : 20000;
  const ideIsForcedOrVerified = Boolean(input.ideQuota?.isForced || input.isIdeQuotaVerified);

  const apiBuckets = resolveGroupBucketsFromAccount(input.account);
  const ideBuckets = hasValidIdeData && input.ideQuota
    ? {
        gemini5h: apiBuckets.isFreeLike ? undefined : input.ideQuota.geminiGroup?.fiveHour,
        geminiWeekly: input.ideQuota.geminiGroup?.weekly,
        claude5h: apiBuckets.isFreeLike ? undefined : input.ideQuota.claudeGptGroup?.fiveHour,
        claudeWeekly: input.ideQuota.claudeGptGroup?.weekly
      }
    : {};

  const scoreCtx = {
    now,
    apiAgeMs,
    ideAgeMs,
    ideIsForcedOrVerified,
    insideSettleWindow,
    threshold: input.threshold
  };

  const results: BucketReconcileResult[] = [];
  if (input.target === 'gemini' || input.target === 'instant') {
    if (!apiBuckets.isFreeLike) {
      const r = reconcileSingleBucket('gemini_5h', apiBuckets.gemini5h, ideBuckets.gemini5h, scoreCtx);
      if (r.winner !== 'none') results.push(r);
    }
    const rw = reconcileSingleBucket('gemini_weekly', apiBuckets.geminiWeekly, ideBuckets.geminiWeekly, scoreCtx);
    if (rw.winner !== 'none') results.push(rw);
  }
  if (input.target === 'claude' || input.target === 'instant') {
    if (!apiBuckets.isFreeLike) {
      const r = reconcileSingleBucket('claude_5h', apiBuckets.claude5h, ideBuckets.claude5h, scoreCtx);
      if (r.winner !== 'none') results.push(r);
    }
    const rw = reconcileSingleBucket('claude_weekly', apiBuckets.claudeWeekly, ideBuckets.claudeWeekly, scoreCtx);
    if (rw.winner !== 'none') results.push(rw);
  }

  const byKey = new Map(results.map((r) => [r.key, r]));
  const g5 = byKey.get('gemini_5h');
  const gw = byKey.get('gemini_weekly');
  const c5 = byKey.get('claude_5h');
  const cw = byKey.get('claude_weekly');

  const apiTargetQuota = combineFamilies(
    input.target,
    computeFamilyInstant(g5?.apiPct, gw?.apiPct, SAFE_WEEKLY_THRESHOLDS.GEMINI, apiBuckets.isFreeLike),
    computeFamilyInstant(c5?.apiPct, cw?.apiPct, SAFE_WEEKLY_THRESHOLDS.CLAUDE_GPT, apiBuckets.isFreeLike)
  );

  const ideTargetQuota = hasValidIdeData
    ? combineFamilies(
        input.target,
        computeFamilyInstant(g5?.idePct, gw?.idePct, SAFE_WEEKLY_THRESHOLDS.GEMINI, apiBuckets.isFreeLike),
        computeFamilyInstant(c5?.idePct, cw?.idePct, SAFE_WEEKLY_THRESHOLDS.CLAUDE_GPT, apiBuckets.isFreeLike)
      )
    : undefined;

  const reconciledTargetQuota = combineFamilies(
    input.target,
    computeFamilyInstant(g5?.reconciledPct, gw?.reconciledPct, SAFE_WEEKLY_THRESHOLDS.GEMINI, apiBuckets.isFreeLike),
    computeFamilyInstant(c5?.reconciledPct, cw?.reconciledPct, SAFE_WEEKLY_THRESHOLDS.CLAUDE_GPT, apiBuckets.isFreeLike)
  );

  // Aggregate confidence across threshold/modulation-relevant diverging buckets first so
  // non-critical noise (e.g. 95% vs 100% weekly above safe threshold) does not dilute the bucket in conflict.
  const comparedBuckets = results.filter((r) => r.apiPct !== undefined && r.idePct !== undefined);
  const divergingBuckets = comparedBuckets.filter((r) => r.apiPct !== r.idePct);
  const criticalBuckets = divergingBuckets.filter((r) => {
    const safeThresh = r.key.startsWith('claude') ? SAFE_WEEKLY_THRESHOLDS.CLAUDE_GPT : SAFE_WEEKLY_THRESHOLDS.GEMINI;
    const isWeekly = r.key.endsWith('_weekly');
    const crossesThreshold = (r.apiPct! <= input.threshold) !== (r.idePct! <= input.threshold);
    if (!isWeekly) return crossesThreshold || Math.abs(r.apiPct! - r.idePct!) >= 10;
    const missingPartner5h = r.key === 'gemini_weekly' ? g5 === undefined : c5 === undefined;
    if (apiBuckets.isFreeLike || missingPartner5h) return crossesThreshold || Math.abs(r.apiPct! - r.idePct!) >= 10;
    return Math.min(r.apiPct!, r.idePct!) < safeThresh;
  });
  const scoringPool =
    criticalBuckets.length > 0
      ? criticalBuckets
      : divergingBuckets.length > 0
        ? divergingBuckets
        : comparedBuckets;

  const avgApiConf =
    scoringPool.length > 0
      ? Math.round(scoringPool.reduce((s, r) => s + r.apiConfidence, 0) / scoringPool.length)
      : results.length > 0
        ? Math.round(results.reduce((s, r) => s + r.apiConfidence, 0) / results.length)
        : 85;
  const avgIdeConf =
    scoringPool.length > 0
      ? Math.round(scoringPool.reduce((s, r) => s + r.ideConfidence, 0) / scoringPool.length)
      : 0;

  const confidenceGap = Math.abs(avgApiConf - avgIdeConf);
  const nearResetConflict = results.some((r) => r.nearResetConflict);
  const anyEpochMismatch = scoringPool.some((r) => r.epochMismatch);

  const apiDepleted = apiTargetQuota <= input.threshold;
  const ideDepleted = ideTargetQuota !== undefined ? ideTargetQuota <= input.threshold : apiDepleted;

  let winner: ReconcileSource = 'api';
  let decision: ReconcileDecision;
  let summary = '';

  if (!hasValidIdeData || ideTargetQuota === undefined) {
    winner = 'api';
    decision = apiDepleted ? 'switch' : 'hold';
    summary = `No valid IDE payload; following API (${apiTargetQuota}%).`;
  } else if (apiDepleted === ideDepleted) {
    winner = avgApiConf >= avgIdeConf ? 'api' : 'ide';
    decision = apiDepleted ? 'switch' : 'hold';
    summary = `API (${apiTargetQuota}%) and IDE (${ideTargetQuota}%) agree (${decision}).`;
  } else {
    // Disagreement across threshold boundary!
    if (insideSettleWindow && !apiDepleted && ideDepleted) {
      winner = 'api';
      decision = 'hold';
      summary = `Post-switch IDE settle guard blocking IDE override (${ideTargetQuota}%) vs healthy API (${apiTargetQuota}%).`;
    } else if (nearResetConflict) {
      if (input.postTieBreaker) {
        // After active tie-breaker in <= 45s near-reset window, prefer reset 100% if one side already reset
        winner = apiTargetQuota > ideTargetQuota ? 'api' : 'ide';
        decision = Math.max(apiTargetQuota, ideTargetQuota) <= input.threshold ? 'switch' : 'hold';
        summary = `Near-reset conflict post-tie-break: ${decision} (API=${apiTargetQuota}%, IDE=${ideTargetQuota}%).`;
      } else {
        winner = avgApiConf >= avgIdeConf ? 'api' : 'ide';
        decision = 'tie_break';
        summary = `Near-reset clock-skew risk (API=${apiTargetQuota}%, IDE=${ideTargetQuota}%); tie-breaker required.`;
      }
    } else {
      const maxConf = Math.max(avgApiConf, avgIdeConf);
      const apiWins = avgApiConf >= avgIdeConf;
      const isDecisive =
        anyEpochMismatch ||
        (confidenceGap >= RECONCILER_CONSTANTS.DECISIVE_CONFIDENCE_GAP && maxConf >= RECONCILER_CONSTANTS.MIN_TRUST_SCORE);

      // Surprise-reset guard: if one side claims a full/fresh 98-100% quota while the other claims <= threshold,
      // never switch purely on an un-forced or aged (> 5s) snapshot — run 1 parallel tie-breaker first so a global
      // mid-cycle reset from Google updates both sides before deciding.
      const hasFullJumpMismatch =
        (apiDepleted && ideTargetQuota >= 98) ||
        (ideDepleted && apiTargetQuota >= 98);
      const bothLiveForcedFresh = apiAgeMs <= 5000 && ideIsForcedOrVerified && ideAgeMs <= 5000;

      if (!input.postTieBreaker && !anyEpochMismatch && hasFullJumpMismatch && !bothLiveForcedFresh) {
        winner = apiWins ? 'api' : 'ide';
        decision = 'tie_break';
        summary = `Full-vs-depleted mismatch before live verification (API=${apiTargetQuota}%, IDE=${ideTargetQuota}%); tie-breaker required to rule out mid-cycle bonus reset.`;
      } else if (isDecisive) {
        winner = apiWins ? 'api' : 'ide';
        const chosenPct = apiWins ? apiTargetQuota : ideTargetQuota;
        decision = chosenPct <= input.threshold ? 'switch' : 'hold';
        summary = `Decisive ${winner.toUpperCase()} (${winner === 'api' ? avgApiConf : avgIdeConf} vs ${winner === 'api' ? avgIdeConf : avgApiConf}): ${decision} (API=${apiTargetQuota}%, IDE=${ideTargetQuota}%).`;
      } else if (!input.postTieBreaker) {
        winner = apiWins ? 'api' : 'ide';
        decision = 'tie_break';
        summary = `Ambiguous conflict (gap=${confidenceGap}, API=${avgApiConf}/${apiTargetQuota}%, IDE=${avgIdeConf}/${ideTargetQuota}%); tie-breaker required.`;
      } else {
        // Post tie-breaker deadlock inside same active cycle (> 45s from reset):
        // Quota only drops monotonically in an active cycle, so use reconciled / min(API, IDE)
        const resolvedPct = Math.min(reconciledTargetQuota, Math.min(apiTargetQuota, ideTargetQuota));
        winner = apiTargetQuota <= ideTargetQuota ? 'api' : 'ide';
        decision = resolvedPct <= input.threshold ? 'switch' : 'hold';
        summary = `Post-tie-break conservative monotonic resolution: ${decision} (API=${apiTargetQuota}%, IDE=${ideTargetQuota}%).`;
      }
    }
  }

  return {
    apiTargetQuota,
    ideTargetQuota,
    reconciledTargetQuota,
    hasValidIdeData,
    apiConfidence: avgApiConf,
    ideConfidence: avgIdeConf,
    confidenceGap,
    winner,
    decision,
    nearResetConflict,
    bucketResults: results,
    summary
  };
}
