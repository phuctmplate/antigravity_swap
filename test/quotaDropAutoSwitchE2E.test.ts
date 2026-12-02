import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AccountInfo, QuotaGroup } from '../src/types';
import { IdeActiveQuotaResult } from '../src/quota/ideLocalAgyClient';

let lastStatusBarItem: any;
const Module = require('module');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id: string) {
  if (id === 'vscode') {
    return {
      StatusBarAlignment: { Left: 1, Right: 2 },
      ThemeColor: class {
        constructor(public id: string) {}
      },
      MarkdownString: class {
        value = '';
        isTrusted = false;
        supportThemeIcons = false;
        appendMarkdown(str: string) {
          this.value += str;
          return this;
        }
      },
      QuickPickItemKind: { Separator: -1, Default: 0 },
      window: {
        state: { focused: true },
        showWarningMessage: () => {},
        showInformationMessage: () => {},
        showErrorMessage: () => {},
        createStatusBarItem: () => {
          lastStatusBarItem = {
            text: '',
            tooltip: undefined,
            backgroundColor: undefined,
            command: '',
            show: () => {},
            dispose: () => {}
          };
          return lastStatusBarItem;
        }
      },
      commands: { executeCommand: () => {} }
    };
  }
  return origRequire.apply(this, arguments as any);
};

const { AccountAutoSwitcher } = require('../src/account/accountAutoSwitcher');
const { StatusBarService } = require('../src/ui/statusBar');

function makeGroup(
  pct5h: number | undefined,
  reset5h: string | undefined,
  pctWk: number,
  resetWk: string | undefined
): QuotaGroup {
  const fiveHour =
    pct5h !== undefined
      ? {
          bucketId: 'gemini-5h',
          displayName: 'Five Hour Limit Remaining',
          window: '5h' as const,
          percentage: pct5h,
          remainingFraction: pct5h / 100,
          resetTime: reset5h,
          resetTimePrecision: reset5h ? ('exact' as const) : ('none' as const)
        }
      : undefined;
  const weekly = {
    bucketId: 'gemini-weekly',
    displayName: 'Weekly Limit Remaining',
    window: 'weekly' as const,
    percentage: pctWk,
    remainingFraction: pctWk / 100,
    resetTime: resetWk,
    resetTimePrecision: resetWk ? ('exact' as const) : ('none' as const)
  };
  return {
    id: 'gemini',
    name: 'Gemini Models',
    fiveHour,
    weekly,
    buckets: fiveHour ? [fiveHour, weekly] : [weekly]
  };
}

function makeAccount(
  email: string,
  pct5h: number,
  pctWk: number,
  reset5h: string,
  resetWk: string,
  opts?: { isActive?: boolean; refreshedAtMs?: number; tierBadge?: AccountInfo['tierBadge'] }
): AccountInfo {
  const tier = opts?.tierBadge ?? 'PRO';
  const group = makeGroup(tier === 'STANDARD FREE' ? undefined : pct5h, reset5h, pctWk, resetWk);
  return {
    id: email,
    email,
    name: email.split('@')[0],
    accountType: tier === 'STANDARD FREE' ? 'Standard Free' : 'Google AI Pro',
    tierBadge: tier,
    isActive: opts?.isActive ?? false,
    addedAt: '2026-10-20T00:00:00.000Z',
    status: 'healthy',
    quotas: [
      ...(tier === 'STANDARD FREE'
        ? []
        : [
            {
              id: 'gemini-5h',
              displayName: 'Gemini 3.8 Flash',
              groupName: 'Gemini Models',
              windowType: '5h' as const,
              windowLabel: '5-Hour Window',
              percentage: pct5h,
              remainingFraction: pct5h / 100,
              resetTime: reset5h
            }
          ]),
      {
        id: 'gemini-weekly',
        displayName: 'Gemini 2.5 Pro',
        groupName: 'Gemini Models',
        windowType: 'weekly' as const,
        windowLabel: 'Weekly Quota',
        percentage: pctWk,
        remainingFraction: pctWk / 100,
        resetTime: resetWk
      }
    ],
    geminiGroup: group,
    has5HourQuota: tier !== 'STANDARD FREE',
    hasWeeklyQuota: true,
    fiveHourQuotaPercentage: tier === 'STANDARD FREE' ? undefined : pct5h,
    weeklyQuotaPercentage: pctWk,
    averageQuotaPercentage: pctWk,
    lastRefreshedAt: new Date(opts?.refreshedAtMs ?? Date.now()).toISOString()
  };
}

function makeIdeQuota(
  email: string,
  pct5h: number,
  pctWk: number,
  reset5h: string,
  resetWk: string,
  fetchedAt: number,
  isForced: boolean,
  instantOverride?: number
): IdeActiveQuotaResult {
  const group = makeGroup(pct5h, reset5h, pctWk, resetWk);
  const inst = instantOverride ?? pct5h;
  return {
    email,
    fetchedAt,
    isForced,
    geminiGroup: group,
    geminiInstantPercentage: inst,
    claudeInstantPercentage: 0,
    accountInstantPercentage: inst,
    overallQuotaPercentage: pctWk,
    rawGroups: [{ displayName: 'Gemini Models', buckets: group.buckets }]
  };
}

describe('End-to-End Quota Drop & Auto-Switch Suite', () => {
  it('E2E 1: Gradual quota drop via IDE (100% -> 45% -> 18% -> 5%) switches even while API lags at 35%', async () => {
    const now = Date.now();
    const reset5h = new Date(now + 3 * 3600 * 1000).toISOString();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

    const acc1 = makeAccount('acc1@example.com', 100, 90, reset5h, resetWk, { isActive: true, refreshedAtMs: now - 35000 });
    const acc2 = makeAccount('acc2@example.com', 85, 85, reset5h, resetWk, { isActive: false, refreshedAtMs: now - 10000 });
    const accounts = [acc1, acc2];
    let currentIdePct = 100;
    const switches: string[] = [];

    const switcher = new AccountAutoSwitcher(
      {
        getAutoSwitchEnabled: () => true,
        getAutoSwitchTarget: () => 'gemini',
        getAutoSwitchThreshold: () => 5,
        renewRefreshLease: () => {}
      } as any,
      {
        getAccounts: () => accounts,
        getActiveAccount: () => accounts.find((a) => a.isActive),
        switchAccount: async (email: string) => {
          switches.push(email);
          for (const a of accounts) a.isActive = a.email === email;
          return true;
        },
        addAccountViaOAuth: async () => null,
        getIdeActiveQuota: async () =>
          makeIdeQuota('acc1@example.com', currentIdePct, 90, reset5h, resetWk, Date.now(), true)
      }
    );

    for (const pct of [100, 45, 18]) {
      currentIdePct = pct;
      acc1.geminiGroup!.fiveHour!.percentage = Math.max(35, pct);
      acc1.lastRefreshedAt = new Date(Date.now() - 35000).toISOString();
      await switcher.checkAutoSwitch();
      assert.strictEqual(switches.length, 0, `Must NOT switch above threshold at ${pct}%`);
    }

    // Drop to 5% on IDE while API lags at 35% (35s old) -> must switch to acc2
    currentIdePct = 5;
    acc1.geminiGroup!.fiveHour!.percentage = 35;
    acc1.lastRefreshedAt = new Date(Date.now() - 35000).toISOString();
    await switcher.checkAutoSwitch();
    assert.deepStrictEqual(switches, ['acc2@example.com']);
    assert.strictEqual(accounts.find((a) => a.email === 'acc2@example.com')?.isActive, true);
  });

  it('E2E 2: Gradual quota drop via API (80% -> 25% -> 4%) triggers switch even while IDE passive RAM lags at 40%', async () => {
    const now = Date.now();
    const reset5h = new Date(now + 3 * 3600 * 1000).toISOString();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

    const acc1 = makeAccount('acc1@example.com', 80, 90, reset5h, resetWk, { isActive: true, refreshedAtMs: now - 2000 });
    const acc2 = makeAccount('acc2@example.com', 85, 85, reset5h, resetWk, { isActive: false, refreshedAtMs: now - 5000 });
    const accounts = [acc1, acc2];
    const switches: string[] = [];

    const switcher = new AccountAutoSwitcher(
      {
        getAutoSwitchEnabled: () => true,
        getAutoSwitchTarget: () => 'gemini',
        getAutoSwitchThreshold: () => 5,
        renewRefreshLease: () => {}
      } as any,
      {
        getAccounts: () => accounts,
        getActiveAccount: () => accounts.find((a) => a.isActive),
        switchAccount: async (email: string) => {
          switches.push(email);
          for (const a of accounts) a.isActive = a.email === email;
          return true;
        },
        addAccountViaOAuth: async () => null,
        getIdeActiveQuota: async () =>
          // Passive IDE RAM stuck at 40% from 25s ago
          makeIdeQuota('acc1@example.com', 40, 90, reset5h, resetWk, now - 25000, false)
      }
    );

    acc1.geminiGroup!.fiveHour!.percentage = 25;
    await switcher.checkAutoSwitch();
    assert.strictEqual(switches.length, 0);

    // API drops to 4% (fresh 2s old) while passive IDE is stuck at 40% -> API decisively wins and switches
    acc1.geminiGroup!.fiveHour!.percentage = 4;
    acc1.lastRefreshedAt = new Date(now - 2000).toISOString();
    await switcher.checkAutoSwitch();
    assert.deepStrictEqual(switches, ['acc2@example.com']);
  });

  it('E2E 3: StatusBar strictly isolates IDE display (shows IDE Syncing... when IDE unavailable, and shows IDE pct even if API differs)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-isolate-'));
    const cacheFilePath = path.join(tmpDir, '.ide-quota-cache.json');
    const now = Date.now();
    const reset5h = new Date(now + 3 * 3600 * 1000).toISOString();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

    const activeAcc = makeAccount('active@example.com', 42, 88, reset5h, resetWk, { isActive: true });
    let mockIdeRes: IdeActiveQuotaResult | null = null;
    const verifiedEmails = new Set<string>();
    const changeListeners: Array<() => void> = [];

    const mockAccountService: any = {
      onDidChangeState: (fn: () => void) => {
        changeListeners.push(fn);
        return { dispose: () => {} };
      },
      getAccounts: () => [activeAcc],
      getActiveAccount: () => activeAcc,
      getOverallSummary: () => ({
        totalAccounts: 1,
        instantPercentage: 42,
        overallPercentage: 88
      }),
      getAutoSwitchTarget: () => 'gemini',
      getAutoSwitchThreshold: () => 5,
      isAutoSwitchEnabled: () => true,
      isStartupSyncingState: () => false,
      getIdeSessionEmail: () => 'active@example.com',
      getAccountTargetQuota: () => 42,
      getActiveAccountIdeQuota: async () => mockIdeRes,
      reportIdeQuotaSnapshot: (res: IdeActiveQuotaResult, meta: { fromForceRefresh: boolean; observedOrganicDrop?: boolean }) => {
        if (res.geminiInstantPercentage <= 5 && (meta.fromForceRefresh || meta.observedOrganicDrop)) {
          verifiedEmails.add(res.email.toLowerCase());
        }
      },
      checkAutoSwitch: async () => {}
    };

    const sb = new StatusBarService(mockAccountService, cacheFilePath);
    try {
      // Wait briefly for initial constructor refresh attempt (mockIdeRes === null)
      await new Promise((r) => setTimeout(r, 30));

      // While IDE hasn't returned data, StatusBar MUST NOT show API's 42% for active account!
      assert.ok(lastStatusBarItem.text.includes('IDE Syncing...'), `Expected IDE Syncing..., got: ${lastStatusBarItem.text}`);
      assert.strictEqual(lastStatusBarItem.text.includes('Gemini Instant: 42%'), false);
      assert.ok(lastStatusBarItem.tooltip.value.includes('Waiting for live quota data from Antigravity IDE'));

      // Now IDE returns 17% (different from API 42%) -> StatusBar strictly shows IDE 17%
      mockIdeRes = makeIdeQuota('active@example.com', 17, 70, reset5h, resetWk, Date.now(), true);
      await sb.refreshIdeQuota();

      assert.ok(lastStatusBarItem.text.includes('Gemini Instant: 17%'), `Expected IDE 17%, got: ${lastStatusBarItem.text}`);
      assert.ok(lastStatusBarItem.tooltip.value.includes('Model Quotas (IDE)'));
    } finally {
      sb.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('E2E 4: StatusBar observedOrganicDrop (30% -> 3%) marks verified and triggers immediate switch even when API stays at 80%', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-organic-'));
    const cacheFilePath = path.join(tmpDir, '.ide-quota-cache.json');
    const now = Date.now();
    const reset5h = new Date(now + 3 * 3600 * 1000).toISOString();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

    const activeAcc = makeAccount('active@example.com', 80, 90, reset5h, resetWk, { isActive: true, refreshedAtMs: now - 15000 });
    const candAcc = makeAccount('cand@example.com', 90, 90, reset5h, resetWk, { isActive: false, refreshedAtMs: now - 5000 });
    const accounts = [activeAcc, candAcc];
    const verified = new Set<string>();
    const switches: string[] = [];
    let ideRes: IdeActiveQuotaResult = makeIdeQuota('active@example.com', 30, 90, reset5h, resetWk, now, true);

    const switcher = new AccountAutoSwitcher(
      {
        getAutoSwitchEnabled: () => true,
        getAutoSwitchTarget: () => 'gemini',
        getAutoSwitchThreshold: () => 5,
        renewRefreshLease: () => {}
      } as any,
      {
        getAccounts: () => accounts,
        getActiveAccount: () => accounts.find((a) => a.isActive),
        switchAccount: async (email: string) => {
          switches.push(email);
          for (const a of accounts) a.isActive = a.email === email;
          return true;
        },
        addAccountViaOAuth: async () => null,
        isIdeQuotaVerified: (email: string) => verified.has(email.toLowerCase()),
        markIdeQuotaVerified: (email: string) => verified.add(email.toLowerCase()),
        getIdeActiveQuota: async () => ideRes
      }
    );

    const mockAccountService: any = {
      onDidChangeState: () => ({ dispose: () => {} }),
      getAccounts: () => accounts,
      getActiveAccount: () => accounts.find((a) => a.isActive),
      getOverallSummary: () => ({ totalAccounts: 2, instantPercentage: 85, overallPercentage: 90 }),
      getAutoSwitchTarget: () => 'gemini',
      getAutoSwitchThreshold: () => 5,
      isAutoSwitchEnabled: () => true,
      isStartupSyncingState: () => false,
      getIdeSessionEmail: () => 'active@example.com',
      getActiveAccountIdeQuota: async () => ideRes,
      reportIdeQuotaSnapshot: (res: IdeActiveQuotaResult, meta: { fromForceRefresh: boolean; observedOrganicDrop?: boolean }) => {
        if (res.geminiInstantPercentage <= 5 && (meta.fromForceRefresh || meta.observedOrganicDrop)) {
          verified.add(res.email.toLowerCase());
        } else if (res.geminiInstantPercentage > 5) {
          verified.delete(res.email.toLowerCase());
        }
      },
      checkAutoSwitch: () => switcher.checkAutoSwitch()
    };

    const sb = new StatusBarService(mockAccountService, cacheFilePath);
    try {
      // Tick 1: forced poll establishes 30% baseline -> no switch
      await sb.refreshIdeQuota();
      assert.strictEqual(switches.length, 0);

      // Tick 2: user burns quota down to 3% passively in agy RAM -> observedOrganicDrop fires -> switches to cand@example.com!
      ideRes = makeIdeQuota('active@example.com', 3, 90, reset5h, resetWk, Date.now(), false);
      await sb.refreshIdeQuota();
      await new Promise((r) => setTimeout(r, 20));

      assert.strictEqual(verified.has('active@example.com'), true);
      assert.deepStrictEqual(switches, ['cand@example.com']);
    } finally {
      sb.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('E2E 5: Weekly reserve exhaustion (5h=90%, Weekly 30% -> 10% -> 1%) modulates Gemini Instant down to <= 5% and switches', async () => {
    const now = Date.now();
    const reset5h = new Date(now + 4 * 3600 * 1000).toISOString();
    const resetWk = new Date(now + 3 * 24 * 3600 * 1000).toISOString();

    const acc1 = makeAccount('acc1@example.com', 90, 30, reset5h, resetWk, { isActive: true, refreshedAtMs: now - 1000 });
    const acc2 = makeAccount('acc2@example.com', 90, 90, reset5h, resetWk, { isActive: false, refreshedAtMs: now - 1000 });
    const accounts = [acc1, acc2];
    const switches: string[] = [];

    const switcher = new AccountAutoSwitcher(
      {
        getAutoSwitchEnabled: () => true,
        getAutoSwitchTarget: () => 'gemini',
        getAutoSwitchThreshold: () => 5,
        renewRefreshLease: () => {}
      } as any,
      {
        getAccounts: () => accounts,
        getActiveAccount: () => accounts.find((a) => a.isActive),
        switchAccount: async (email: string) => {
          switches.push(email);
          for (const a of accounts) a.isActive = a.email === email;
          return true;
        },
        addAccountViaOAuth: async () => null,
        getIdeActiveQuota: async () =>
          makeIdeQuota('acc1@example.com', 90, acc1.geminiGroup!.weekly!.percentage, reset5h, resetWk, Date.now(), true)
      }
    );

    // Weekly at 30% -> instant is 90% (> 5%) -> no switch
    await switcher.checkAutoSwitch();
    assert.strictEqual(switches.length, 0);

    // Weekly drops to 10% -> modulated instant = round(90 * 10 / 25) = 36% (> 5%) -> no switch
    acc1.geminiGroup!.weekly!.percentage = 10;
    await switcher.checkAutoSwitch();
    assert.strictEqual(switches.length, 0);

    // Weekly drops to 1% -> modulated instant = round(90 * 1 / 25) = 4% (<= 5%) -> must switch!
    acc1.geminiGroup!.weekly!.percentage = 1;
    await switcher.checkAutoSwitch();
    assert.deepStrictEqual(switches, ['acc2@example.com']);
  });

  it('E2E 6: Tight 6% vs 5% boundary — unforced passive IDE defers to fresh API, while forced/verified IDE triggers tie-breaker and switches conservatively on 6%/5% deadlock', async () => {
    const now = Date.now();
    const reset5h = new Date(now + 2 * 3600 * 1000).toISOString();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

    const acc1 = makeAccount('acc1@example.com', 6, 80, reset5h, resetWk, { isActive: true, refreshedAtMs: now - 3000 });
    const acc2 = makeAccount('acc2@example.com', 85, 85, reset5h, resetWk, { isActive: false, refreshedAtMs: now - 3000 });
    const accounts = [acc1, acc2];
    const switches: string[] = [];
    let forceApiCount = 0;
    let forceIdeCount = 0;
    let ideVerified = false;

    const switcher = new AccountAutoSwitcher(
      {
        getAutoSwitchEnabled: () => true,
        getAutoSwitchTarget: () => 'gemini',
        getAutoSwitchThreshold: () => 5,
        renewRefreshLease: () => {}
      } as any,
      {
        getAccounts: () => accounts,
        getActiveAccount: () => accounts.find((a) => a.isActive),
        switchAccount: async (email: string) => {
          switches.push(email);
          for (const a of accounts) a.isActive = a.email === email;
          return true;
        },
        addAccountViaOAuth: async () => null,
        isIdeQuotaVerified: () => ideVerified,
        forceRefreshActiveApi: async () => {
          forceApiCount++;
          acc1.lastRefreshedAt = new Date().toISOString();
        },
        getIdeActiveQuota: async (opts?: { forceRefresh?: boolean }) => {
          if (opts?.forceRefresh) forceIdeCount++;
          return makeIdeQuota('acc1@example.com', 5, 80, reset5h, resetWk, Date.now(), Boolean(opts?.forceRefresh));
        }
      }
    );

    // 1. Fresh API (6%, score 95) vs unforced passive IDE (5%, score 65) -> defers to fresh API without unnecessary switch
    await switcher.checkAutoSwitch();
    assert.strictEqual(switches.length, 0);

    // 2. Verified/forced IDE (5%, score 90) vs fresh API (6%, score 95) -> gap < 20 triggers tie-breaker -> switches conservatively on 6%/5% deadlock
    ideVerified = true;
    await switcher.checkAutoSwitch();
    assert.strictEqual(forceApiCount, 1);
    assert.strictEqual(forceIdeCount, 1);
    assert.deepStrictEqual(switches, ['acc2@example.com']);
  });

  it('E2E 7: Immediate switch at 12s before reset (Option B), but blocks switch once resetTime passed > 5s', async () => {
    const now = Date.now();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();
    const expired5h = new Date(now - 8000).toISOString();
    const nearReset5h = new Date(now + 12000).toISOString();

    const accExpired = makeAccount('acc.exp@example.com', 0, 80, expired5h, resetWk, { isActive: true, refreshedAtMs: now - 2000 });
    const cand = makeAccount('cand@example.com', 85, 85, nearReset5h, resetWk, { isActive: false, refreshedAtMs: now - 2000 });
    const accounts = [accExpired, cand];
    const switches: string[] = [];

    const switcher = new AccountAutoSwitcher(
      {
        getAutoSwitchEnabled: () => true,
        getAutoSwitchTarget: () => 'gemini',
        getAutoSwitchThreshold: () => 5,
        renewRefreshLease: () => {}
      } as any,
      {
        getAccounts: () => accounts,
        getActiveAccount: () => accounts.find((a) => a.isActive),
        switchAccount: async (email: string) => {
          switches.push(email);
          for (const a of accounts) a.isActive = a.email === email;
          return true;
        },
        addAccountViaOAuth: async () => null,
        getIdeActiveQuota: async () =>
          makeIdeQuota('acc.exp@example.com', 0, 80, accExpired.geminiGroup!.fiveHour!.resetTime!, resetWk, Date.now(), true)
      }
    );

    // Past resetTime (-8s): pre-reset 0% is expired -> must NOT switch
    await switcher.checkAutoSwitch();
    assert.strictEqual(switches.length, 0);

    // 12s before future resetTime: both confirm 0% -> Option B switches immediately!
    accExpired.geminiGroup!.fiveHour!.resetTime = nearReset5h;
    await switcher.checkAutoSwitch();
    assert.deepStrictEqual(switches, ['cand@example.com']);
  });

  it('E2E 8: Multi-account cascade respects 15s post-switch settle lock, then switches Acc2 -> Acc3 without bouncing back to Acc1', async () => {
    const now = Date.now();
    const reset5h = new Date(now + 3 * 3600 * 1000).toISOString();
    const resetWk = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

    const acc1 = makeAccount('acc1@example.com', 2, 90, reset5h, resetWk, { isActive: true, refreshedAtMs: now - 1000 });
    const acc2 = makeAccount('acc2@example.com', 70, 90, reset5h, resetWk, { isActive: false, refreshedAtMs: now - 1000 });
    const acc3 = makeAccount('acc3@example.com', 60, 90, reset5h, resetWk, { isActive: false, refreshedAtMs: now - 1000 });
    const accounts = [acc1, acc2, acc3];
    const switches: string[] = [];

    let ideQuotaPctByEmail: Record<string, number> = {
      'acc1@example.com': 2,
      'acc2@example.com': 0, // Stale lag in IDE right after switching to acc2!
      'acc3@example.com': 60
    };

    let switcher: InstanceType<typeof AccountAutoSwitcher>;
    switcher = new AccountAutoSwitcher(
      {
        getAutoSwitchEnabled: () => true,
        getAutoSwitchTarget: () => 'gemini',
        getAutoSwitchThreshold: () => 5,
        renewRefreshLease: () => {}
      } as any,
      {
        getAccounts: () => accounts,
        getActiveAccount: () => accounts.find((a) => a.isActive),
        switchAccount: async (email: string) => {
          switches.push(email);
          for (const a of accounts) a.isActive = a.email === email;
          switcher.recordSwitchCompleted();
          return true;
        },
        addAccountViaOAuth: async () => null,
        getIdeActiveQuota: async () => {
          const act = accounts.find((a) => a.isActive)!;
          return makeIdeQuota(act.email, ideQuotaPctByEmail[act.email], 90, reset5h, resetWk, Date.now(), true);
        }
      }
    );

    // 1. Acc1 drops to 2% -> switches to Acc2 (acc1 gets 40s depletion cooldown)
    await switcher.checkAutoSwitch();
    assert.deepStrictEqual(switches, ['acc2@example.com']);

    // 2. Immediately (< 15s settle), IDE lags and reports 0% for Acc2 while Acc2 API is 70% -> settle lock MUST block!
    await switcher.checkAutoSwitch();
    assert.deepStrictEqual(switches, ['acc2@example.com']);

    // 3. Past 15s settle window, Acc2 actually drops to 3% on both -> switches to Acc3 (NEVER bounces back to Acc1!)
    (switcher as any).lastSwitchCompletedAt = Date.now() - 16000;
    acc1.geminiGroup!.fiveHour!.percentage = 80; // Even if stale API cache thinks acc1 recovered, acc1 is in depletedAccountsUntil!
    acc2.geminiGroup!.fiveHour!.percentage = 3;
    ideQuotaPctByEmail['acc2@example.com'] = 3;

    await switcher.checkAutoSwitch();
    assert.deepStrictEqual(switches, ['acc2@example.com', 'acc3@example.com']);
  });
});
