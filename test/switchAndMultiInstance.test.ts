import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { AccountInfo, OAuthTokens, ModelQuota } from '../src/types';

// MUST mock vscode before local modules importing vscode are loaded via require
const Module = require('module');
const origRequire = Module.prototype.require;

const executedCommands: string[] = [];
const pushedUpdates: any[] = [];
let mockOAuthTokenInfo: any = null;

const mockVscode = {
  ProgressLocation: {
    Notification: 15
  },
  StatusBarAlignment: {
    Left: 1,
    Right: 2
  },
  ThemeColor: class {
    constructor(public readonly id: string) {}
  },
  MarkdownString: class {
    public value = '';
    public isTrusted = false;
    public supportThemeIcons = false;
    constructor(v = '') { this.value = v; }
    appendMarkdown(s: string) { this.value += s; return this; }
  },
  EventEmitter: class {
    private listeners: Function[] = [];
    event = (listener: Function) => {
      this.listeners.push(listener);
      return { dispose: () => {} };
    };
    fire = (data: any) => {
      this.listeners.forEach((l) => l(data));
    };
  },
  window: {
    state: { focused: true },
    showWarningMessage: async () => undefined,
    showErrorMessage: async () => undefined,
    showInformationMessage: async () => undefined,
    createStatusBarItem: () => ({
      show: () => {},
      dispose: () => {},
      text: '',
      tooltip: '',
      command: '',
      backgroundColor: undefined
    }),
    withProgress: async (_opts: any, task: any) =>
      task({ report: () => {} }, { onCancellationRequested: () => {} }),
    onDidChangeWindowState: () => ({ dispose: () => {} }),
    activeColorTheme: { kind: 2 }
  },
  commands: {
    getCommands: async () => [
      'antigravity.handleAuthRefresh',
      'antigravity.reconnect',
      'antigravity.internal.getAuthStatus'
    ],
    executeCommand: async (cmd: string, ...args: any[]) => {
      executedCommands.push(cmd);
      if (cmd === 'antigravity.internal.getAuthStatus') {
        return { hasValidAuth: true };
      }
      return undefined;
    }
  },
  antigravityUnifiedStateSync: {
    UserStatus: {
      getUserStatus: async () => ''
    },
    OAuthPreferences: {
      setOAuthTokenInfo: async (info: any) => {
        mockOAuthTokenInfo = info;
      }
    },
    pushUpdate: async (update: any) => {
      pushedUpdates.push(update);
    }
  }
};

Module.prototype.require = function (id: string, ...args: any[]) {
  if (id === 'vscode') {
    return mockVscode;
  }
  return origRequire.apply(this, [id, ...args]);
};

const { UssHotSwitchService } = require('../src/storage/ussHotSwitch');
const { DistributedSyncManager } = require('../src/storage/distributedSync');
const { AccountAutoSwitcher } = require('../src/account/accountAutoSwitcher');

function createMockAccount(email: string, overrides: Partial<AccountInfo> = {}): AccountInfo {
  return {
    id: Buffer.from(email).toString('base64').substring(0, 16),
    email,
    name: email.split('@')[0],
    isActive: true,
    status: 'healthy',
    accountType: 'Google AI Pro',
    tierBadge: 'PRO',
    addedAt: new Date().toISOString(),
    quotas: [],
    hasWeeklyQuota: true,
    has5HourQuota: true,
    ...overrides
  };
}

describe('Account Switch and Multi-Instance Sync Suite', () => {
  it('UssHotSwitchService never calls internal.logout and pushes signedIn authState', async () => {
    executedCommands.length = 0;
    pushedUpdates.length = 0;
    mockOAuthTokenInfo = null;

    const service = new UssHotSwitchService();
    const account: AccountInfo = createMockAccount('active.switch@example.com', { name: 'Active Switch' });
    const tokens: OAuthTokens = {
      accessToken: 'ya29.mock_switch_token',
      refreshToken: '1//mock_refresh',
      expiresAt: Date.now() + 3600000
    };

    const result = await service.liveSwitchOAuthToken(account, tokens, true);

    // 1. Must never execute antigravity.internal.logout
    assert.strictEqual(
      executedCommands.includes('antigravity.internal.logout'),
      false,
      'antigravity.internal.logout MUST NOT be called as it destroys chat session'
    );

    // 2. Must never execute antigravity.internal.getAuthStatus (causes LS to clear project/tier and invalidate session)
    assert.strictEqual(
      executedCommands.includes('antigravity.internal.getAuthStatus'),
      false,
      'antigravity.internal.getAuthStatus MUST NOT be triggered as it clears project/tier in LS and invalidates session'
    );
    assert.strictEqual(
      executedCommands.includes('antigravity.handleAuthRefresh'),
      true,
      'antigravity.handleAuthRefresh should be triggered'
    );

    // 3. Must push signedIn authState to uss-oauth
    const authStateUpdate = pushedUpdates.find(
      (u: any) => u.topicName === 'uss-oauth' && u.appliedUpdate?.key === 'authStateWithContextSentinelKey'
    );
    assert.ok(authStateUpdate, 'Must push authStateWithContextSentinelKey');
    const parsedState = JSON.parse(authStateUpdate.appliedUpdate.newRow.value);
    assert.strictEqual(parsedState.state, 'signedIn');
  });

  it('DistributedSyncManager broadcasts switch event and detects external switch', () => {
    let externalSwitchReceived: any = null;
    let externalAccountsChanged = 0;

    const mockSecrets: any = {
      onDidChange: () => ({ dispose: () => {} })
    };

    const tmpDir = path.join(os.homedir(), '.antigravity-swap');
    if (!fs.existsSync(tmpDir)) {
      fs.mkdirSync(tmpDir, { recursive: true });
    }
    const accountsFile = path.join(tmpDir, 'accounts.json');

    const manager = new DistributedSyncManager(
      mockSecrets,
      () => {
        externalAccountsChanged++;
      },
      () => {},
      (data: any) => {
        externalSwitchReceived = data;
      },
      () => 0,
      () => accountsFile
    );

    // Test switch event broadcast
    manager.broadcastSwitchCompleted('switched.user@example.com');
    const switchFile = manager.getSwitchEventFilePath();
    assert.strictEqual(fs.existsSync(switchFile), true, 'Switch event file must exist');

    const content = JSON.parse(fs.readFileSync(switchFile, 'utf-8'));
    assert.strictEqual(content.email, 'switched.user@example.com');

    // Simulate external process switch event
    content.pid = process.pid + 999; // Different PID (different instance)
    content.timestamp = Date.now();
    fs.writeFileSync(switchFile, JSON.stringify(content), 'utf-8');

    manager.checkExternalSwitchEvent();
    assert.ok(externalSwitchReceived, 'Must detect external switch event');
    assert.strictEqual(externalSwitchReceived.email, 'switched.user@example.com');
  });

  it('UssHotSwitchService with skipKeyring=true succeeds and updates USS without touching keyring', async () => {
    executedCommands.length = 0;
    pushedUpdates.length = 0;
    mockOAuthTokenInfo = null;

    const service = new UssHotSwitchService();
    const account: AccountInfo = createMockAccount('multi.instance@example.com', { name: 'Multi Instance' });
    const tokens: OAuthTokens = {
      accessToken: 'ya29.multi_instance_token',
      refreshToken: '1//multi_instance_refresh',
      expiresAt: Date.now() + 3600000
    };

    const result = await service.liveSwitchOAuthToken(account, tokens, true);
    assert.strictEqual(result, true, 'Hot switch with skipKeyring must succeed');
    assert.strictEqual(mockOAuthTokenInfo.accessToken, 'ya29.multi_instance_token');
    assert.strictEqual(executedCommands.includes('antigravity.handleAuthRefresh'), true);
  });

  it('AccountQuotaSync proactively refreshes active token near expiration and syncs IDE', async () => {
    let savedTokens: any = null;
    let liveSwitchedAccount: any = null;
    let syncedIdeAccount: any = null;
    let refreshCount = 0;

    const mockStorage: any = {
      tryAcquireRefreshLease: () => false, // simulate lease held by other tick
      getAccountTokens: async () => ({
        accessToken: 'ya29.old_expiring_token',
        refreshToken: '1//valid_refresh',
        expiresAt: Date.now() + 2 * 60 * 1000 // expiring in 2m (< 10m threshold)
      }),
      saveAccountTokens: async (email: string, tokens: any) => {
        savedTokens = tokens;
      },
      liveSwitchOAuthToken: async (acc: any, tokens: any) => {
        liveSwitchedAccount = acc;
      },
      syncToIdeStateDb: async (acc: any, tokens: any) => {
        syncedIdeAccount = acc;
      }
    };

    const mockQuotaService: any = {
      refreshAccessToken: async () => {
        refreshCount++;
        return {
          accessToken: 'ya29.brand_new_proactive_token',
          refreshToken: '1//valid_refresh',
          expiresAt: Date.now() + 3600 * 1000,
          tokenType: 'Bearer'
        };
      }
    };

    const activeAcc: AccountInfo = createMockAccount('proactive.test@example.com', { name: 'Proactive Test' });

    const { AccountQuotaSync } = require('../src/account/accountQuotaSync');
    const sync = new AccountQuotaSync(mockStorage, mockQuotaService, {
      getAccounts: () => [activeAcc],
      setAccounts: () => {},
      getActiveAccount: () => activeAcc,
      reloadFromStorage: async () => {},
      checkAutoSwitch: async () => {},
      checkExternalIdeSession: async () => {},
      notifyStateChange: () => {}
    });

    await sync.runHeartbeatTick();

    assert.strictEqual(refreshCount, 1, 'Must proactively refresh token nearing expiration');
    assert.ok(savedTokens, 'Must save refreshed tokens');
    assert.strictEqual(savedTokens.accessToken, 'ya29.brand_new_proactive_token');
    assert.strictEqual(liveSwitchedAccount.email, 'proactive.test@example.com');
    assert.strictEqual(syncedIdeAccount.email, 'proactive.test@example.com');
  });

  it('UssHotSwitchService overrides agentOnboardingCompleted=2 permanently to allow agent execution', async () => {
    // Build a realistic UserStatus proto payload (>50 bytes) with agentOnboardingCompleted = 0 (field 5)
    // Using pre-computed base64 of a 76-byte payload:
    // field1(pro=1), field3(name="Previous User"), field5(agentOnboarding=0),
    // field7(email="prev@example.com"), field31(has_used=1), field34(accepted_tos=1), field26(avatarUrl)
    const userStatusWithOnboarding0 = 'CAEaDVByZXZpb3VzIFVzZXIoADoQcHJldkBleGFtcGxlLmNvbfgBAZACAdIBHmh0dHBzOi8vZXhhbXBsZS5jb20vYXZhdGFyLnBuZw==';

    const localPushedUpdates: any[] = [];

    // Override global mockVscode USS properties directly (module already references mockVscode via require mock)
    const originalGetUserStatus = mockVscode.antigravityUnifiedStateSync.UserStatus.getUserStatus;
    const originalPushUpdate = mockVscode.antigravityUnifiedStateSync.pushUpdate;
    mockVscode.antigravityUnifiedStateSync.UserStatus.getUserStatus = async () => userStatusWithOnboarding0;
    mockVscode.antigravityUnifiedStateSync.pushUpdate = async (update: any) => {
      localPushedUpdates.push(update);
    };

    try {
      const service = new UssHotSwitchService();
      const acc: AccountInfo = createMockAccount('ftue.test@example.com', { name: 'FTUE Test' });
      const toks: OAuthTokens = { accessToken: 'ya29.ftue_tok', refreshToken: '1//ftue', expiresAt: Date.now() + 3600000 };

      await service.liveSwitchOAuthToken(acc, toks, true);

      // 1. pushUpdate to uss-userStatus must have agentOnboardingCompleted = 2 (COMPLETED) in Antigravity IDE 2.7
      const userStatusUpdate = localPushedUpdates.find(
        (u: any) => u.topicName === 'uss-userStatus' && u.appliedUpdate?.key === 'userStatusSentinelKey'
      );
      assert.ok(userStatusUpdate, 'Must push userStatus update during switch');

      const patchedBytes = Buffer.from(userStatusUpdate.appliedUpdate.newRow.value, 'base64');
      const { parseProtoFields } = require('../src/storage/protoUtils');
      const fields = parseProtoFields(patchedBytes);
      const field5 = fields.find((f: any) => f.fieldNum === 5 && f.wireType === 0);
      assert.ok(field5, 'Patched userStatus must contain field 5 (agentOnboardingCompleted)');
      assert.strictEqual(Number(field5.data), 2, 'agentOnboardingCompleted must be set to 2 permanently (COMPLETED enum in IDE 2.7)');

      // 2. Must push uss-onboardingState with agentOnboardingStateSentinelKey = EAI= (COMPLETED)
      const onboardingUpdate = localPushedUpdates.find(
        (u: any) => u.topicName === 'uss-onboardingState' && u.appliedUpdate?.key === 'agentOnboardingStateSentinelKey'
      );
      assert.ok(onboardingUpdate, 'Must push uss-onboardingState during switch');
      assert.strictEqual(onboardingUpdate.appliedUpdate.newRow.value, 'EAI=', 'agentOnboardingState value must be EAI= (COMPLETED)');
    } finally {
      mockVscode.antigravityUnifiedStateSync.UserStatus.getUserStatus = originalGetUserStatus;
      mockVscode.antigravityUnifiedStateSync.pushUpdate = originalPushUpdate;
    }
  });

  it('UssHotSwitchService syncCoreExtensionStorage updates in-memory google.google-antigravity state', async () => {
    let capturedSetValue: { shared: boolean; key: string; value: any } | null = null;
    const mockStorage = {
      initializeExtensionStorage: async (shared: boolean, key: string, defVal: any) => ({
        'antigravity-storage': {
          'agy.onboarding.lastLoginUsername': 'old@example.com',
          'jetski.onboarding.lastLoginUsername': 'old@example.com'
        }
      }),
      setValue: async (shared: boolean, key: string, value: any) => {
        capturedSetValue = { shared, key, value };
      }
    };

    const mockContext = {
      globalState: {
        _storage: mockStorage
      }
    } as any;

    const service = new UssHotSwitchService(mockContext);
    const targetEmail = 'new.user@example.com';

    const ok = await service.syncCoreExtensionStorage(targetEmail);
    assert.strictEqual(ok, true, 'syncCoreExtensionStorage should return true');
    assert.ok(capturedSetValue, 'setValue should be called on mockStorage');
    assert.strictEqual((capturedSetValue as any).shared, true, 'Must target global storage (shared: true)');
    assert.strictEqual((capturedSetValue as any).key, 'google.google-antigravity', 'Must target google.google-antigravity extension ID');

    const agyStorage = (capturedSetValue as any).value['antigravity-storage'];
    assert.strictEqual(agyStorage['agy.onboarding.lastLoginUsername'], targetEmail);
    assert.strictEqual(agyStorage['agy.onboarding.lastLoginIsGcpTos'], 'false');
    assert.strictEqual(agyStorage['agy.onboarding.lastLoginStrategy'], 'google');
    assert.strictEqual(agyStorage['jetski.onboarding.lastLoginUsername'], targetEmail);
    assert.strictEqual(agyStorage['jetski.onboarding.lastLoginIsGcpTos'], 'false');
    assert.strictEqual(agyStorage['jetski.onboarding.lastLoginStrategy'], 'google');
  });

  it('liveSwitchOAuthToken with triggerReconnect=false suppresses antigravity.reconnect and preserves chat webview', async () => {
    executedCommands.length = 0;
    pushedUpdates.length = 0;

    const service = new UssHotSwitchService();
    const account: AccountInfo = createMockAccount('silent.refresh@example.com', { name: 'Silent Refresh' });
    const tokens: OAuthTokens = {
      accessToken: 'ya29.silent_refresh_token',
      refreshToken: '1//silent_refresh',
      expiresAt: Date.now() + 3600000
    };

    // When triggerReconnect = false and pushOnboarding = false (background token refresh of active account):
    const result = await service.liveSwitchOAuthToken(account, tokens, true, false, false);
    assert.strictEqual(result, true);

    // 1. MUST trigger antigravity.handleAuthRefresh quietly
    assert.strictEqual(
      executedCommands.includes('antigravity.handleAuthRefresh'),
      true,
      'antigravity.handleAuthRefresh MUST be called to update auth headers'
    );

    // 2. MUST NOT trigger antigravity.reconnect (which reloads the chat webview and shows loading screen)
    assert.strictEqual(
      executedCommands.includes('antigravity.reconnect'),
      false,
      'antigravity.reconnect MUST NOT be called on background token refresh'
    );

    // 3. MUST NOT push uss-onboardingState update when pushOnboarding=false
    const onboardingUpdate = pushedUpdates.find(
      (u: any) => u.topicName === 'uss-onboardingState'
    );
    assert.strictEqual(onboardingUpdate, undefined, 'uss-onboardingState must not be pushed on silent token refresh');
  });

  it('liveSwitchOAuthToken with pushOnboarding=true pushes uss-onboardingState COMPLETED on secondary window', async () => {
    executedCommands.length = 0;
    pushedUpdates.length = 0;

    const service = new UssHotSwitchService();
    const account: AccountInfo = createMockAccount('instance2.switched@example.com', { name: 'Instance 2 Switched' });
    const tokens: OAuthTokens = {
      accessToken: 'ya29.instance2_token',
      refreshToken: '1//instance2_refresh',
      expiresAt: Date.now() + 3600000
    };

    // When triggerReconnect = false but pushOnboarding = true (as in syncActiveAccountToCurrentWindow):
    const result = await service.liveSwitchOAuthToken(account, tokens, true, false, true);
    assert.strictEqual(result, true);

    // 1. MUST NOT call antigravity.reconnect (protecting chat streams)
    assert.strictEqual(
      executedCommands.includes('antigravity.reconnect'),
      false,
      'antigravity.reconnect must not be called'
    );

    // 2. MUST push uss-onboardingState with agentOnboardingState = COMPLETED (EAI=) to suppress chat dialog
    const onboardingUpdate = pushedUpdates.find(
      (u: any) => u.topicName === 'uss-onboardingState'
    );
    assert.ok(onboardingUpdate, 'uss-onboardingState MUST be pushed to suppress chat dialog');
    assert.strictEqual(
      onboardingUpdate.appliedUpdate.key,
      'agentOnboardingStateSentinelKey'
    );
    assert.strictEqual(
      onboardingUpdate.appliedUpdate.newRow.value,
      'EAI='
    );
  });

  it('New window instance startup immediately hydrates Unified State Sync for active account', async () => {
    executedCommands.length = 0;
    pushedUpdates.length = 0;
    mockOAuthTokenInfo = null;

    const service = new UssHotSwitchService();
    const activeAccount: AccountInfo = createMockAccount('instance2.active@example.com', { name: 'Instance Two User' });
    const activeTokens: OAuthTokens = {
      accessToken: 'ya29.instance2_boot_token',
      refreshToken: '1//instance2_refresh',
      expiresAt: Date.now() + 3600000
    };

    // Simulate window startup hydration (skipKeyring=true, triggerReconnect=true)
    const success = await service.liveSwitchOAuthToken(activeAccount, activeTokens, true, true);
    assert.strictEqual(success, true, 'Window startup hydration must succeed');

    // Verify token info populated in USS
    assert.strictEqual(mockOAuthTokenInfo.accessToken, 'ya29.instance2_boot_token');

    // Verify auth status refresh triggered
    assert.strictEqual(executedCommands.includes('antigravity.handleAuthRefresh'), true);
    assert.strictEqual(executedCommands.includes('antigravity.reconnect'), true);

    // Verify onboarding completed state pushed to avoid FTUE dialog
    const obUpdate = pushedUpdates.find((u: any) => u.topicName === 'uss-onboardingState');
    assert.ok(obUpdate, 'Must push onboardingState COMPLETED on startup');
  });

  it('AccountSwitcher prevents switching to accounts whose tokens lack required IDE scopes and marks needsReauth', async () => {
    const { AccountSwitcher } = require('../src/account/accountSwitcher');

    let savedAccounts: AccountInfo[] = [];
    const mockStorage: any = {
      getAccounts: () => [
        createMockAccount('missing.scopes@example.com', { name: 'Legacy User', isActive: false })
      ],
      getAccountTokens: async () => ({
        accessToken: 'ya29.legacy_token_missing_scopes',
        refreshToken: '1//legacy_refresh',
        expiresAt: Date.now() + 3600000,
        hasRequiredScopes: false
      }),
      saveAccounts: async (accs: AccountInfo[]) => { savedAccounts = accs; },
      saveAccountTokens: async () => {},
      renewRefreshLease: () => {},
      syncGoogleAccountsJson: async () => {},
      liveSwitchOAuthToken: async () => true,
      syncToIdeStateDb: async () => {},
      syncToCloudAccountsDb: async () => {},
      broadcastSwitchCompleted: () => {},
      setActiveAccountEmail: async () => {},
      setAutoSwitchEnabled: async () => {}
    };

    const mockOAuth: any = {
      refreshAccessToken: async () => ({ accessToken: 'new' }),
      verifyTokenScopes: async () => ({ valid: true, scopes: [], hasRequiredScopes: false, hasAiCode: false })
    };

    let notifiedState = false;
    const switcher = new AccountSwitcher(mockStorage, mockOAuth, {
      getAccounts: () => mockStorage.getAccounts(),
      setAccounts: () => {},
      getActiveEmail: () => undefined,
      setActiveEmail: () => {},
      notifyStateChange: () => { notifiedState = true; }
    });

    const success = await switcher.switchAccount('missing.scopes@example.com', false);
    assert.strictEqual(success, false, 'Must reject switch for account lacking required IDE scopes');
    assert.ok(notifiedState, 'Must notify state change to update UI badges');
    const target = savedAccounts.find((a) => a.email === 'missing.scopes@example.com');
    assert.strictEqual(target?.needsReauth, true, 'Account must be flagged with needsReauth=true');
    assert.strictEqual(target?.status, 'auth_failed', 'Account status must be updated to auth_failed');
  });

  it('AccountSwitcher allows switching IDE-compatible 5-scope tokens without requiring legacy aicode scope', async () => {
    const { AccountSwitcher } = require('../src/account/accountSwitcher');
    const { OAUTH_CONFIG } = require('../src/constants');

    let activeEmailSet: string | undefined = undefined;
    let savedTokens: any = null;
    const mockStorage: any = {
      getAccounts: () => [
        createMockAccount('ide.user@example.com', { name: 'IDE User', isActive: false })
      ],
      getAccountTokens: async () => ({
        accessToken: 'ya29.ide_5scope_token',
        refreshToken: '1//ide_refresh'
        // expiresAt intentionally omitted to verify missing-expiry refresh path
      }),
      saveAccounts: async () => {},
      saveAccountTokens: async (_email: string, toks: any) => { savedTokens = toks; },
      renewRefreshLease: () => {},
      syncGoogleAccountsJson: async () => {},
      liveSwitchOAuthToken: async () => true,
      syncToIdeStateDb: async () => true,
      syncToCloudAccountsDb: async () => true,
      broadcastSwitchCompleted: () => {},
      setActiveAccountEmail: async () => {},
      setAutoSwitchEnabled: async () => {}
    };

    const mockOAuth: any = {
      refreshAccessToken: async () => ({
        accessToken: 'ya29.refreshed_5scope_token',
        refreshToken: '1//ide_refresh',
        expiresAt: Date.now() + 3600000,
        scopes: [...OAUTH_CONFIG.IDE_REQUIRED_SCOPES],
        hasRequiredScopes: true,
        hasAiCode: false
      }),
      verifyTokenScopes: async () => ({
        valid: true,
        scopes: [...OAUTH_CONFIG.IDE_REQUIRED_SCOPES],
        missingScopes: [],
        hasRequiredScopes: true,
        hasAiCode: false
      })
    };

    const switcher = new AccountSwitcher(mockStorage, mockOAuth, {
      getAccounts: () => mockStorage.getAccounts(),
      setAccounts: () => {},
      getActiveEmail: () => activeEmailSet,
      setActiveEmail: (e: string | undefined) => { activeEmailSet = e; },
      notifyStateChange: () => {}
    });

    const success = await switcher.switchAccount('ide.user@example.com', true);
    assert.strictEqual(success, true, 'Must allow switching with the 5 core IDE scopes even if aicode is absent');
    assert.strictEqual(activeEmailSet, 'ide.user@example.com');
    assert.strictEqual(savedTokens?.accessToken, 'ya29.refreshed_5scope_token');
  });

  it('syncActiveAccountToCurrentWindow uses triggerReconnect=true to trigger clean re-handshake and suppress onboarding dialog', async () => {
    let passedTriggerReconnect: boolean | undefined = undefined;
    let passedPushOnboarding: boolean | undefined = undefined;
    let liveSwitched = false;

    const mockStorage: any = {
      isValidEmail: () => true,
      getAccounts: () => [
        createMockAccount('active.in.win1@example.com', { name: 'Win 1 Active', isActive: true })
      ],
      getAccountTokens: async () => ({
        accessToken: 'ya29.win1_active_token',
        expiresAt: Date.now() + 3600000,
        hasAiCode: true
      }),
      saveAccountTokens: async () => {},
      liveSwitchOAuthToken: async (acc: any, tokens: any, skipKeyring: boolean, triggerReconnect: boolean, pushOnboarding?: boolean) => {
        liveSwitched = true;
        passedTriggerReconnect = triggerReconnect;
        passedPushOnboarding = pushOnboarding;
        return true;
      },
      onDidAccountsChange: () => {},
      onDidExternalSwitchComplete: () => {},
      onDidExternalOAuthComplete: () => {},
      getActiveAccountEmail: () => 'active.in.win1@example.com'
    };

    const mockOAuth: any = {};
    const mockQuota: any = {
      getLiveLanguageServerEmail: () => null,
      invalidateLanguageServerConnection: () => {},
      fetchActiveAccountQuotaFromIde: async () => null
    };

    const { AccountService } = require('../src/account/accountService');
    const service = new AccountService(mockStorage, mockOAuth, mockQuota);

    const result = await service.syncActiveAccountToCurrentWindow('active.in.win1@example.com');
    assert.strictEqual(result, true, 'Hot-sync must succeed');
    assert.strictEqual(liveSwitched, true, 'liveSwitchOAuthToken must be invoked');
    assert.strictEqual(
      passedTriggerReconnect,
      true,
      'triggerReconnect must be true in secondary window to trigger clean Language Server handshake'
    );
    assert.strictEqual(
      passedPushOnboarding,
      true,
      'pushOnboarding must be true in secondary window to suppress chat onboarding dialog'
    );
  });

  it('AccountAutoSwitcher automatically excludes candidates with needsReauth=true or missing aicode scope', async () => {
    const depletedActive = createMockAccount('active.depleted@example.com', {
      name: 'Active Depleted',
      isActive: true,
      status: 'healthy',
      averageQuotaPercentage: 0,
      lastRefreshedAt: new Date().toISOString(),
      quotas: [
        {
          id: 'gemini-2.5-pro',
          displayName: 'Gemini 2.5 Pro',
          percentage: 0,
          remainingFraction: 0,
          windowType: '5h',
          windowLabel: '5h Window'
        }
      ]
    });

    const unauthorizedCandidate = createMockAccount('candidate.unauthorized@example.com', {
      name: 'Candidate Unauthorized',
      isActive: false,
      status: 'healthy',
      needsReauth: true, // Marked as needs reauth
      averageQuotaPercentage: 90,
      lastRefreshedAt: new Date().toISOString(),
      quotas: [
        {
          id: 'gemini-2.5-pro',
          displayName: 'Gemini 2.5 Pro',
          percentage: 90,
          remainingFraction: 0.9,
          windowType: '5h',
          windowLabel: '5h Window'
        }
      ]
    });

    const healthyCandidate = createMockAccount('candidate.healthy@example.com', {
      name: 'Candidate Healthy',
      isActive: false,
      status: 'healthy',
      needsReauth: false,
      averageQuotaPercentage: 85,
      lastRefreshedAt: new Date().toISOString(),
      quotas: [
        {
          id: 'gemini-2.5-pro',
          displayName: 'Gemini 2.5 Pro',
          percentage: 85,
          remainingFraction: 0.85,
          windowType: '5h',
          windowLabel: '5h Window'
        }
      ]
    });

    let switchedTo: string | null = null;
    const mockStorage: any = {
      getAutoSwitchEnabled: () => true,
      getAutoSwitchTarget: () => 'instant',
      getAutoSwitchThreshold: () => 5,
      renewRefreshLease: () => {}
    };

    const { AccountAutoSwitcher } = require('../src/account/accountAutoSwitcher');
    const autoSwitcher = new AccountAutoSwitcher(mockStorage, {
      getAccounts: () => [depletedActive, unauthorizedCandidate, healthyCandidate],
      getActiveAccount: () => depletedActive,
      switchAccount: async (email: string) => {
        switchedTo = email;
        return true;
      },
      addAccountViaOAuth: async () => null,
      getIdeActiveQuota: async () => 0
    });

    await autoSwitcher.checkAutoSwitch();
    assert.strictEqual(
      switchedTo,
      'candidate.healthy@example.com',
      'Auto-switcher must skip unauthorizedCandidate (needsReauth: true) and select candidate.healthy'
    );
  });

  it('checkMissingScopes dynamically detects missing scopes against required configuration', () => {
    const { checkMissingScopes } = require('../src/auth/oauthService');
    const required = [
      'https://www.googleapis.com/auth/cloud-platform',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/aicode',
      'https://www.googleapis.com/auth/future-scope'
    ];

    // Case 1: All present
    const grantedFull = [
      'https://www.googleapis.com/auth/cloud-platform',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/aicode',
      'https://www.googleapis.com/auth/future-scope'
    ];
    assert.deepStrictEqual(checkMissingScopes(grantedFull, required), []);

    // Case 2: Missing 'future-scope' and 'aicode'
    const grantedPartial = [
      'https://www.googleapis.com/auth/cloud-platform',
      'email'
    ];
    const missing = checkMissingScopes(grantedPartial, required);
    assert.strictEqual(missing.includes('https://www.googleapis.com/auth/aicode'), true);
    assert.strictEqual(missing.includes('https://www.googleapis.com/auth/future-scope'), true);
    assert.strictEqual(missing.includes('https://www.googleapis.com/auth/cloud-platform'), false);

    // Case 3: Empty granted list
    assert.strictEqual(checkMissingScopes([], required).length, required.length);
  });

  it('Model A+ AccountLifecycle never auto-activates matching IDE session when unlinked, and releases control on external sign-out/switch', async () => {
    const { AccountLifecycle } = require('../src/account/accountLifecycle');

    let accounts: AccountInfo[] = [
      createMockAccount('matching.ide@example.com', { isActive: false }),
      createMockAccount('other@example.com', { isActive: false })
    ];
    let activeEmail: string | undefined = undefined;
    let ideSessionEmail: string | undefined = undefined;
    let liveIdeState: { authState: 'signedIn' | 'signedOut' | 'unknown'; email?: string } = {
      authState: 'signedIn',
      email: 'matching.ide@example.com'
    };
    let recentExternalSwitch = false;

    const mockStorage: any = {
      isValidEmail: (e: string) => Boolean(e && e.includes('@')),
      getAccounts: () => accounts,
      saveAccounts: async (accs: AccountInfo[]) => { accounts = accs; },
      getActiveAccountEmail: () => activeEmail,
      setActiveAccountEmail: async (e: string | undefined) => { activeEmail = e; },
      getLiveIdeAuthState: async () => liveIdeState,
      hasRecentSwitchEvent: () => recentExternalSwitch
    };

    const lifecycle = new AccountLifecycle(mockStorage, {} as any, {
      getAccounts: () => accounts,
      setAccounts: (accs: AccountInfo[]) => { accounts = accs; },
      getActiveEmail: () => activeEmail,
      setActiveEmail: (e: string | undefined) => { activeEmail = e; },
      getIdeSessionEmail: () => ideSessionEmail,
      setIdeSessionEmail: (e: string | undefined) => { ideSessionEmail = e; },
      switchAccount: async () => true,
      refreshAccountQuota: async () => {},
      notifyStateChange: () => {}
    });

    // 1. Unlinked state: IDE signed into matching.ide@example.com -> hint updated, active stays undefined
    await lifecycle.handleIdeSessionChange();
    assert.strictEqual(activeEmail, undefined, 'Must NOT auto-activate when user has not clicked Switch');
    assert.strictEqual(accounts.some((a) => a.isActive), false, 'No card should be marked active automatically');
    assert.strictEqual(ideSessionEmail, 'matching.ide@example.com', 'Should detect matching IDE session email for UI hint');

    // 2. Simulate user manually clicked Switch -> extension now owns active account
    activeEmail = 'matching.ide@example.com';
    accounts = accounts.map((a) => ({ ...a, isActive: a.email === 'matching.ide@example.com' }));

    // 2a. Multi-instance broadcast guard: if another IDE window just switched, ignore mismatch
    recentExternalSwitch = true;
    liveIdeState = { authState: 'signedIn', email: 'other@example.com' };
    await lifecycle.handleIdeSessionChange();
    assert.strictEqual(activeEmail, 'matching.ide@example.com', 'Must ignore session changes while another window broadcast switch is recent');
    recentExternalSwitch = false;

    // 2b. Manual IDE sign-out -> extension releases active control cleanly
    liveIdeState = { authState: 'signedOut', email: undefined };
    await lifecycle.handleIdeSessionChange();
    assert.strictEqual(activeEmail, undefined, 'Manual IDE sign-out must clear extension activeEmail');
    assert.strictEqual(accounts.every((a) => !a.isActive), true, 'All account cards must have isActive=false after IDE sign-out');
    assert.strictEqual(ideSessionEmail, undefined);

    // 2c. Re-establish active account, then user manually logs into another account in IDE UI
    activeEmail = 'matching.ide@example.com';
    accounts = accounts.map((a) => ({ ...a, isActive: a.email === 'matching.ide@example.com' }));
    liveIdeState = { authState: 'signedIn', email: 'external.user@example.com' };
    await lifecycle.handleIdeSessionChange();
    assert.strictEqual(activeEmail, undefined, 'Manual IDE switch to another email must release extension active control');
    assert.strictEqual(ideSessionEmail, 'external.user@example.com');
  });

  it('AccountService reloadFromStorage clears stale activeEmail when another IDE instance released control', async () => {
    let diskAccounts: AccountInfo[] = [
      createMockAccount('win1@example.com', { isActive: true })
    ];
    let savedActiveEmail: string | undefined = 'win1@example.com';
    let liveIdeState: { authState: 'signedIn' | 'signedOut' | 'unknown'; email?: string } = {
      authState: 'signedIn',
      email: 'win1@example.com'
    };

    const mockStorage: any = {
      isValidEmail: () => true,
      getAccounts: () => diskAccounts,
      getActiveAccountEmail: () => savedActiveEmail,
      setActiveAccountEmail: async (e: string | undefined) => { savedActiveEmail = e; },
      getLiveIdeAuthState: async () => liveIdeState,
      onDidAccountsChange: () => {},
      onDidExternalSwitchComplete: () => {},
      onDidExternalOAuthComplete: () => {}
    };

    const { AccountService } = require('../src/account/accountService');
    const service = new AccountService(mockStorage, {} as any, {
      getLiveLanguageServerEmail: async () => undefined,
      invalidateLanguageServerConnection: () => {},
      fetchActiveAccountQuotaFromIde: async () => null,
      calculateOverallSummary: () => ({ totalAccounts: 1 })
    } as any);

    assert.strictEqual(service.getActiveAccount()?.email, 'win1@example.com');

    // Simulate Instance 1 releasing active control (accounts.json now has all isActive=false),
    // even if globalState in Instance 2 still momentarily holds old savedActiveEmail.
    diskAccounts = [createMockAccount('win1@example.com', { isActive: false })];
    liveIdeState = { authState: 'signedOut', email: undefined };

    await service.reloadFromStorage();
    assert.strictEqual(service.getActiveAccount(), undefined, 'Instance 2 must release active account when accounts.json has no active flag');
    assert.strictEqual(savedActiveEmail, undefined, 'Local activeEmail cache should align to undefined');
  });

  it('AccountSwitcher catches revoked cached token via live verifyTokenScopes and refreshes or flags NOT VERIFIED', async () => {
    const { AccountSwitcher } = require('../src/account/accountSwitcher');

    let accounts: AccountInfo[] = [
      createMockAccount('revoked.cached@example.com', { name: 'Revoked User', isActive: false })
    ];
    let savedTokens: any = null;
    const mockStorage: any = {
      getAccounts: () => accounts,
      getAccountTokens: async () => ({
        accessToken: 'ya29.revoked_cached_token',
        refreshToken: '1//revoked_refresh',
        expiresAt: Date.now() + 3600000,
        hasRequiredScopes: true
      }),
      saveAccounts: async (accs: AccountInfo[]) => { accounts = accs; },
      saveAccountTokens: async (_email: string, toks: any) => { savedTokens = toks; },
      renewRefreshLease: () => {},
      syncGoogleAccountsJson: async () => {},
      liveSwitchOAuthToken: async () => true,
      syncToIdeStateDb: async () => {},
      syncToCloudAccountsDb: async () => {},
      broadcastSwitchCompleted: () => {},
      setActiveAccountEmail: async () => {},
      setAutoSwitchEnabled: async () => {}
    };

    const mockOAuth: any = {
      verifyTokenScopes: async () => ({ valid: false, scopes: [], missingScopes: [], hasRequiredScopes: false, hasAiCode: false }),
      refreshAccessToken: async () => {
        throw new Error('AUTH_EXPIRED: invalid_grant');
      }
    };

    let activeEmail: string | undefined = undefined;
    const switcher = new AccountSwitcher(mockStorage, mockOAuth, {
      getAccounts: () => accounts,
      setAccounts: (accs: AccountInfo[]) => { accounts = accs; },
      getActiveEmail: () => activeEmail,
      setActiveEmail: (e: string | undefined) => { activeEmail = e; },
      notifyStateChange: () => {}
    });

    const ok = await switcher.switchAccount('revoked.cached@example.com', true, true);
    assert.strictEqual(ok, false, 'Must reject switch when live verifyTokenScopes fails and refresh fails with invalid_grant');
    const updated = accounts.find((a) => a.email === 'revoked.cached@example.com');
    assert.strictEqual(updated?.needsReauth, true);
    assert.strictEqual(updated?.status, 'auth_failed');
    assert.strictEqual(savedTokens?.hasRequiredScopes, false);
    assert.strictEqual(activeEmail, undefined);
  });

  it('AccountSwitcher marks NOT VERIFIED and releases active state if IDE signs out after switch', async () => {
    const { AccountSwitcher } = require('../src/account/accountSwitcher');

    let accounts: AccountInfo[] = [
      createMockAccount('prev.active@example.com', { name: 'Previous', isActive: true }),
      createMockAccount('rejected.by.ide@example.com', { name: 'Rejected', isActive: false })
    ];
    let activeEmail: string | undefined = 'prev.active@example.com';
    let savedActiveEmail: string | undefined = 'prev.active@example.com';
    let savedTokens: any = null;
    let broadcastCalled = false;

    const mockStorage: any = {
      getAccounts: () => accounts,
      getAccountTokens: async () => ({
        accessToken: 'ya29.valid_looking_token',
        refreshToken: '1//refresh',
        expiresAt: Date.now() + 3600000,
        hasRequiredScopes: true
      }),
      saveAccounts: async (accs: AccountInfo[]) => { accounts = accs; },
      saveAccountTokens: async (_email: string, toks: any) => { savedTokens = toks; },
      renewRefreshLease: () => {},
      syncGoogleAccountsJson: async () => {},
      liveSwitchOAuthToken: async () => true,
      syncToIdeStateDb: async () => {},
      syncToCloudAccountsDb: async () => {},
      getLiveIdeAuthState: async () => ({ authState: 'signedOut', email: undefined }),
      broadcastSwitchCompleted: () => { broadcastCalled = true; },
      setActiveAccountEmail: async (e: string | undefined) => { savedActiveEmail = e; },
      setAutoSwitchEnabled: async () => {}
    };

    const mockOAuth: any = {
      verifyTokenScopes: async () => ({ valid: true, scopes: [], missingScopes: [], hasRequiredScopes: true, hasAiCode: true })
    };

    let ideSessionEmail: string | undefined = 'prev.active@example.com';
    const switcher = new AccountSwitcher(mockStorage, mockOAuth, {
      getAccounts: () => accounts,
      setAccounts: (accs: AccountInfo[]) => { accounts = accs; },
      getActiveEmail: () => activeEmail,
      setActiveEmail: (e: string | undefined) => { activeEmail = e; },
      setIdeSessionEmail: (e: string | undefined) => { ideSessionEmail = e; },
      notifyStateChange: () => {}
    });

    const ok = await switcher.switchAccount('rejected.by.ide@example.com', true, true);
    assert.strictEqual(ok, false, 'Must fail switch when IDE enters signedOut state');
    assert.strictEqual(broadcastCalled, false, 'Must NOT broadcast switch completion when IDE rejected the session');
    assert.strictEqual(activeEmail, undefined, 'Must release activeEmail on rejection');
    assert.strictEqual(ideSessionEmail, undefined, 'Must clear stale IN IDE session email hint when IDE signs out');
    assert.strictEqual(savedActiveEmail, undefined, 'Must clear persisted activeEmail on rejection');
    assert.strictEqual(accounts.some((a) => a.isActive), false, 'All cards must have isActive=false');
    const rejectedAcc = accounts.find((a) => a.email === 'rejected.by.ide@example.com');
    assert.strictEqual(rejectedAcc?.needsReauth, true);
    assert.strictEqual(rejectedAcc?.status, 'auth_failed');
    assert.strictEqual(savedTokens?.hasRequiredScopes, false);
  });

  it('AccountLifecycle.reloginAccount verifies standby account without hijacking IDE, and force-syncs when already active', async () => {
    const { AccountLifecycle } = require('../src/account/accountLifecycle');

    let accounts: AccountInfo[] = [
      createMockAccount('standby.recover@example.com', {
        isActive: false,
        status: 'auth_failed',
        needsReauth: true,
        statusMessage: 'Session not verified. Click Re-login to verify.'
      }),
      createMockAccount('active.current@example.com', {
        isActive: true,
        status: 'auth_failed',
        needsReauth: true
      })
    ];
    let switchedCalls: Array<{ email: string; force?: boolean }> = [];
    let currentActive: string | undefined = 'active.current@example.com';

    const mockStorage: any = {
      saveAccountTokens: async () => {},
      saveAccounts: async (accs: AccountInfo[]) => { accounts = accs; },
      broadcastOAuthCompleted: () => {}
    };
    const mockOAuth: any = {
      loginWithGoogle: async (email: string) => ({
        tokens: {
          accessToken: `ya29.fresh_${email}`,
          refreshToken: '1//fresh_refresh',
          expiresAt: Date.now() + 3600000,
          hasRequiredScopes: true
        },
        userInfo: {
          email,
          name: 'Recovered User',
          avatarUrl: ''
        }
      }),
      cancelCurrentLogin: () => {}
    };

    const lifecycle = new AccountLifecycle(mockStorage, mockOAuth, {
      getAccounts: () => accounts,
      setAccounts: (accs: AccountInfo[]) => { accounts = accs; },
      getActiveEmail: () => currentActive,
      setActiveEmail: (e: string | undefined) => { currentActive = e; },
      switchAccount: async (email: string, _isManual?: boolean, _isSilent?: boolean, force?: boolean) => {
        switchedCalls.push({ email, force });
        return true;
      },
      refreshAccountQuota: async () => {},
      notifyStateChange: () => {}
    });

    // 1. Standby account re-login must NOT hijack active account
    const okStandby = await lifecycle.reloginAccount('standby.recover@example.com', true);
    assert.strictEqual(okStandby, true);
    assert.strictEqual(switchedCalls.length, 0, 'Standby relogin must NOT auto-switch while another account is active');
    assert.strictEqual(accounts[0].status, 'healthy');
    assert.strictEqual(accounts[0].needsReauth, false);

    // 2. Active account re-login MUST force-sync refreshed token to IDE
    const lifecycleForActive = new AccountLifecycle(mockStorage, mockOAuth, {
      getAccounts: () => accounts,
      setAccounts: (accs: AccountInfo[]) => { accounts = accs; },
      getActiveEmail: () => currentActive,
      setActiveEmail: (e: string | undefined) => { currentActive = e; },
      switchAccount: async (email: string, _isManual?: boolean, _isSilent?: boolean, force?: boolean) => {
        switchedCalls.push({ email, force });
        return true;
      },
      refreshAccountQuota: async () => {},
      notifyStateChange: () => {}
    });
    const okActive = await lifecycleForActive.reloginAccount('active.current@example.com', true);
    assert.strictEqual(okActive, true);
    assert.deepStrictEqual(switchedCalls, [{ email: 'active.current@example.com', force: true }]);
  });

  it('AccountSwitcher preserves existing active account when target fails pre-flight verification', async () => {
    const { AccountSwitcher } = require('../src/account/accountSwitcher');

    let accounts: AccountInfo[] = [
      createMockAccount('active.healthy@example.com', { isActive: true, status: 'healthy' }),
      createMockAccount('bad.target@example.com', { isActive: false, status: 'healthy' })
    ];
    let activeEmail: string | undefined = 'active.healthy@example.com';

    const mockStorage: any = {
      getAccounts: () => accounts,
      getAccountTokens: async (email: string) =>
        email === 'bad.target@example.com'
          ? { accessToken: 'ya29.revoked', refreshToken: '1//bad', expiresAt: Date.now() + 3600000 }
          : { accessToken: 'ya29.ok', expiresAt: Date.now() + 3600000 },
      saveAccounts: async (accs: AccountInfo[]) => { accounts = accs; },
      saveAccountTokens: async () => {},
      renewRefreshLease: () => {},
      setActiveAccountEmail: async (e: string | undefined) => { activeEmail = e; }
    };

    const mockOAuth: any = {
      verifyTokenScopes: async () => ({ valid: false, scopes: [], missingScopes: [], hasRequiredScopes: false, hasAiCode: false }),
      refreshAccessToken: async () => { throw new Error('invalid_grant'); }
    };

    const switcher = new AccountSwitcher(mockStorage, mockOAuth, {
      getAccounts: () => accounts,
      setAccounts: (accs: AccountInfo[]) => { accounts = accs; },
      getActiveEmail: () => activeEmail,
      setActiveEmail: (e: string | undefined) => { activeEmail = e; },
      notifyStateChange: () => {}
    });

    const ok = await switcher.switchAccount('bad.target@example.com', false, true);
    assert.strictEqual(ok, false);
    assert.strictEqual(activeEmail, 'active.healthy@example.com', 'Pre-flight target failure must NOT clear existing active account');
    assert.strictEqual(accounts.find((a) => a.email === 'active.healthy@example.com')?.isActive, true);
    const badAcc = accounts.find((a) => a.email === 'bad.target@example.com');
    assert.strictEqual(badAcc?.status, 'auth_failed');
    assert.strictEqual(badAcc?.needsReauth, true);
  });

  it('AccountService relogin recovery handles C1 fail -> C2 active vs 2-candidate failure stop vs manual switch intent', async () => {
    const { AccountService } = require('../src/account/accountService');

    let diskAccounts: AccountInfo[] = [
      createMockAccount('active.depleted@example.com', {
        isActive: true,
        tierBadge: 'PRO',
        fiveHourQuotaPercentage: 2,
        weeklyQuotaPercentage: 50,
        quotas: [{ id: 'q1', displayName: 'Gemini 3 Flash', percentage: 2, remainingFraction: 0.02, windowType: '5h', windowLabel: '5h', disabled: false }],
        lastRefreshedAt: new Date().toISOString()
      }),
      createMockAccount('cand1.notverified@example.com', {
        isActive: false,
        tierBadge: 'PRO',
        fiveHourQuotaPercentage: 90,
        weeklyQuotaPercentage: 90,
        quotas: [{ id: 'q2', displayName: 'Gemini 3 Flash', percentage: 90, remainingFraction: 0.9, windowType: '5h', windowLabel: '5h', disabled: false }],
        lastRefreshedAt: new Date().toISOString()
      }),
      createMockAccount('cand2.standby@example.com', {
        isActive: false,
        tierBadge: 'PRO',
        fiveHourQuotaPercentage: 75,
        weeklyQuotaPercentage: 80,
        quotas: [{ id: 'q3', displayName: 'Gemini 3 Flash', percentage: 75, remainingFraction: 0.75, windowType: '5h', windowLabel: '5h', disabled: false }],
        lastRefreshedAt: new Date().toISOString()
      })
    ];
    let tokensByEmail: Record<string, any> = {
      'active.depleted@example.com': { accessToken: 'ya29.active', expiresAt: Date.now() + 3600000, hasRequiredScopes: true },
      'cand1.notverified@example.com': { accessToken: 'ya29.revoked', expiresAt: Date.now() + 3600000, hasRequiredScopes: true },
      'cand2.standby@example.com': { accessToken: 'ya29.cand2', expiresAt: Date.now() + 3600000, hasRequiredScopes: true }
    };
    let autoSwitchEnabled = true;

    const mockStorage: any = {
      isValidEmail: (e: string) => Boolean(e && e.includes('@')),
      getAccounts: () => diskAccounts,
      saveAccounts: async (accs: AccountInfo[]) => { diskAccounts = accs; },
      getActiveAccountEmail: () => diskAccounts.find((a) => a.isActive)?.email,
      setActiveAccountEmail: async () => {},
      getAutoSwitchEnabled: () => autoSwitchEnabled,
      setAutoSwitchEnabled: async (v: boolean) => { autoSwitchEnabled = v; },
      getAutoSwitchTarget: () => 'instant',
      getAutoSwitchThreshold: () => 5,
      getAccountTokens: async (email: string) => tokensByEmail[email],
      saveAccountTokens: async (email: string, toks: any) => { tokensByEmail[email] = toks; },
      renewRefreshLease: () => {},
      syncToIdeStateDb: async () => {},
      syncToCloudAccountsDb: async () => {},
      syncGoogleAccountsJson: async () => {},
      liveSwitchOAuthToken: async () => true,
      broadcastSwitchCompleted: () => {},
      broadcastOAuthCompleted: () => {},
      onDidAccountsChange: () => {},
      onDidExternalSwitchComplete: () => {},
      onDidExternalOAuthComplete: () => {}
    };

    const mockOAuth: any = {
      verifyTokenScopes: async (tok: string) =>
        tok === 'ya29.revoked'
          ? { valid: false, scopes: [], missingScopes: [], hasRequiredScopes: false, hasAiCode: false }
          : { valid: true, scopes: [], missingScopes: [], hasRequiredScopes: true, hasAiCode: true },
      loginWithGoogle: async (email: string) => ({
        tokens: { accessToken: `ya29.fresh_${email}`, refreshToken: '1//fresh', expiresAt: Date.now() + 3600000, hasRequiredScopes: true },
        userInfo: { email, name: email.split('@')[0], avatarUrl: '' }
      }),
      cancelCurrentLogin: () => {}
    };

    const mockQuota: any = {
      getLiveLanguageServerEmail: async () => undefined,
      invalidateLanguageServerConnection: () => {},
      fetchActiveAccountQuotaFromIde: async () => null,
      probeJitCandidate: async (acc: AccountInfo) => ({
        ok: true,
        isDepleted: false,
        fiveHourPercentage: acc.fiveHourQuotaPercentage ?? 90,
        weeklyPercentage: acc.weeklyQuotaPercentage ?? 90
      }),
      refreshAccountQuota: async (acc: AccountInfo) => ({
        quotas: acc.quotas,
        averagePercentage: acc.averageQuotaPercentage ?? 90,
        fiveHourPercentage: acc.fiveHourQuotaPercentage ?? 90,
        weeklyPercentage: acc.weeklyQuotaPercentage ?? 90,
        hasWeeklyQuota: true,
        has5HourQuota: true,
        accountType: 'Google AI Pro',
        tierBadge: 'PRO',
        status: 'healthy' as const,
        isBanned: false
      }),
      calculateOverallSummary: () => ({ totalAccounts: diskAccounts.length })
    };

    const service = new AccountService(mockStorage, mockOAuth, mockQuota);

    // Step 1: Auto-switch tries cand1 (revoked -> NOT VERIFIED pre-flight), must immediately fall back to cand2 (succeeds!)
    await service.checkAutoSwitch();
    assert.strictEqual(service.getActiveAccount()?.email, 'cand2.standby@example.com', 'Auto-switch must land on cand2 when cand1 fails');
    assert.strictEqual(service.getAccounts().find((a: AccountInfo) => a.email === 'cand1.notverified@example.com')?.status, 'auth_failed');

    // Step 2: User clicks Re-login on cand1 while cand2 is healthy active -> MUST NOT yank active away from cand2!
    const relogOk = await service.reloginAccount('cand1.notverified@example.com', true);
    assert.strictEqual(relogOk, true);
    assert.strictEqual(service.getActiveAccount()?.email, 'cand2.standby@example.com', 'Relogging C1 while C2 is healthy active must keep C2 active');
    assert.strictEqual(service.getAccounts().find((a: AccountInfo) => a.email === 'cand1.notverified@example.com')?.status, 'healthy');

    // Step 3: Turn Auto-Switch OFF, make cand1 NOT VERIFIED, click Manual Switch on cand1 -> fails -> Re-login cand1 -> completes pending manual switch!
    autoSwitchEnabled = false;
    tokensByEmail['cand1.notverified@example.com'] = { accessToken: 'ya29.revoked', expiresAt: Date.now() + 3600000 };
    await new Promise((r) => setTimeout(r, 2050)); // Wait past SWITCH_COOLDOWN_MS from Step 1 switch to cand2
    const manualTry = await service.switchAccount('cand1.notverified@example.com', true, true);
    assert.strictEqual(manualTry, false);
    assert.strictEqual(service.getActiveAccount()?.email, 'cand2.standby@example.com');

    const recoverManual = await service.reloginAccount('cand1.notverified@example.com', true);
    assert.strictEqual(recoverManual, true);
    assert.strictEqual(service.getActiveAccount()?.email, 'cand1.notverified@example.com', 'Relogging the account just rejected during an explicit manual Switch must complete the switch');
  });

  it('AccountDiscoveryService.getLiveIdeAuthState trusts live agy server over stale USS/SQLite and supports skipDiskFallback', async () => {
    const { AccountDiscoveryService } = require('../src/storage/accountDiscovery');
    const mockDbService: any = { getSqliteDb: () => null };

    // 1. Live agy server says signedOut (hasValidAuth: false) -> MUST return signedOut even when USS/disk might hold old data
    let serverResponse: any = { reachable: true, authState: 'signedOut', email: undefined, hasValidAuth: false };
    const discovery = new AccountDiscoveryService(mockDbService, async () => serverResponse);

    const signedOutState = await discovery.getLiveIdeAuthState({ skipDiskFallback: true, forceServerRefresh: true });
    assert.strictEqual(signedOutState.authState, 'signedOut', 'Must report signedOut when agy server hasValidAuth is false');
    assert.strictEqual(signedOutState.email, undefined);

    // 2. Live agy server reports actual signed-in email -> MUST return that email
    serverResponse = { reachable: true, authState: 'signedIn', email: 'real.live.ide@gmail.com', hasValidAuth: true };
    const signedInState = await discovery.getLiveIdeAuthState({ skipDiskFallback: true, forceServerRefresh: true });
    assert.strictEqual(signedInState.authState, 'signedIn');
    assert.strictEqual(signedInState.email, 'real.live.ide@gmail.com');

    // 3. When agy server is unreachable and skipDiskFallback=true -> returns unknown (never reads self-written state.vscdb)
    serverResponse = { reachable: false, authState: 'unknown' };
    const unknownState = await discovery.getLiveIdeAuthState({ skipDiskFallback: true });
    assert.strictEqual(unknownState.authState, 'unknown');
    assert.strictEqual(unknownState.email, undefined);
  });

  it('AccountSwitcher keeps switchingEmail active during intermediate verify polls and rejects delayed signedOut', async () => {
    const { AccountSwitcher } = require('../src/account/accountSwitcher');

    let accounts: AccountInfo[] = [
      createMockAccount('old.active@example.com', { name: 'Old Active', isActive: true }),
      createMockAccount('delayed.reject@example.com', { name: 'Delayed Reject', isActive: false })
    ];
    let activeEmail: string | undefined = 'old.active@example.com';
    let pollCount = 0;
    const observedSwitchingStates: Array<string | undefined> = [];

    const mockStorage: any = {
      isValidEmail: () => true,
      getAccounts: () => accounts,
      getAccountTokens: async () => ({
        accessToken: 'ya29.delayed_reject_token',
        refreshToken: '1//refresh',
        expiresAt: Date.now() + 3600000,
        hasRequiredScopes: true
      }),
      saveAccounts: async (accs: AccountInfo[]) => { accounts = accs; },
      saveAccountTokens: async () => {},
      renewRefreshLease: () => {},
      syncGoogleAccountsJson: async () => {},
      liveSwitchOAuthToken: async () => true,
      syncToIdeStateDb: async () => true,
      syncToCloudAccountsDb: async () => true,
      getLiveIdeAuthState: async () => {
        pollCount++;
        // First 2 polls return 'unknown' while agy reconnects; poll 3+ confirms IDE rejected with signedOut
        if (pollCount <= 2) {
          observedSwitchingStates.push(switcher.getSwitchingEmail());
          return { authState: 'unknown', email: undefined };
        }
        observedSwitchingStates.push(switcher.getSwitchingEmail());
        return { authState: 'signedOut', email: undefined, rejectionMessage: 'Account requires browser sign-in.' };
      },
      broadcastSwitchCompleted: () => {},
      setActiveAccountEmail: async () => {},
      setAutoSwitchEnabled: async () => {}
    };

    const mockOAuth: any = {
      verifyTokenScopes: async () => ({ valid: true, scopes: [], missingScopes: [], hasRequiredScopes: true, hasAiCode: true })
    };

    const switcher = new AccountSwitcher(mockStorage, mockOAuth, {
      getAccounts: () => accounts,
      setAccounts: (accs: AccountInfo[]) => { accounts = accs; },
      getActiveEmail: () => activeEmail,
      setActiveEmail: (e: string | undefined) => { activeEmail = e; },
      notifyStateChange: () => {
        observedSwitchingStates.push(switcher.getSwitchingEmail());
      }
    });

    const ok = await switcher.switchAccount('delayed.reject@example.com', true, true);
    assert.strictEqual(ok, false, 'Must NOT treat initial unknown poll as accepted when later poll confirms signedOut');
    assert.strictEqual(switcher.getSwitchingEmail(), undefined, 'Must clear switchingEmail after switch finishes');
    assert.ok(pollCount >= 3, 'Must continue polling beyond unknown poll 0');
    assert.ok(
      observedSwitchingStates.slice(0, -1).every((s) => s === 'delayed.reject@example.com'),
      'Intermediate notify/poll ticks must preserve switchingEmail until checks complete'
    );
    assert.strictEqual(observedSwitchingStates[observedSwitchingStates.length - 1], undefined);
    const target = accounts.find((a) => a.email === 'delayed.reject@example.com');
    assert.strictEqual(target?.status, 'auth_failed');
    assert.strictEqual(target?.statusMessage, 'Account requires browser sign-in.');
  });

  it('AccountLifecycle fastPoll skips disk reads when steady and detects IDE sign-out via non-forced probe', async () => {
    const { AccountLifecycle } = require('../src/account/accountLifecycle');
    const { HeartbeatService } = require('../src/heartbeat/heartbeatService');

    let accounts: AccountInfo[] = [
      createMockAccount('steady.user@example.com', { name: 'Steady User', isActive: true })
    ];
    let activeEmail: string | undefined = 'steady.user@example.com';
    let ideSessionEmail: string | undefined = 'steady.user@example.com';
    let getAccountsCalls = 0;
    let notifyCount = 0;
    const probeOptions: any[] = [];
    let liveState: { authState: 'signedIn' | 'signedOut' | 'unknown'; email?: string } = {
      authState: 'signedIn',
      email: 'steady.user@example.com'
    };

    const mockStorage: any = {
      isValidEmail: (e: string) => Boolean(e && e.includes('@')),
      getAccounts: () => {
        getAccountsCalls++;
        return accounts;
      },
      saveAccounts: async (accs: AccountInfo[]) => { accounts = accs; },
      setActiveAccountEmail: async (e: string | undefined) => { activeEmail = e; },
      hasRecentSwitchEvent: () => false,
      getLiveIdeAuthState: async (opts?: any) => {
        probeOptions.push(opts);
        return liveState;
      }
    };

    const lifecycle = new AccountLifecycle(mockStorage, {} as any, {
      getAccounts: () => accounts,
      setAccounts: (accs: AccountInfo[]) => { accounts = accs; },
      getActiveEmail: () => activeEmail,
      setActiveEmail: (e: string | undefined) => { activeEmail = e; },
      getIdeSessionEmail: () => ideSessionEmail,
      setIdeSessionEmail: (e: string | undefined) => { ideSessionEmail = e; },
      switchAccount: async () => true,
      refreshAccountQuota: async () => {},
      notifyStateChange: () => { notifyCount++; }
    });

    // 1. Steady-state fastPoll -> zero disk reads, zero UI notifications, forceServerRefresh: false
    await lifecycle.handleIdeSessionChange({ fastPoll: true });
    assert.strictEqual(getAccountsCalls, 0, 'Steady-state fastPoll must skip accounts.json disk reads');
    assert.strictEqual(notifyCount, 0, 'Steady-state fastPoll must not trigger redundant state notifications');
    assert.deepStrictEqual(probeOptions[0], { skipDiskFallback: true, forceServerRefresh: false });

    // 2. IDE signs out -> fastPoll immediately releases active account & updates IN IDE hint
    liveState = { authState: 'signedOut', email: undefined };
    await lifecycle.handleIdeSessionChange({ fastPoll: true });
    assert.strictEqual(activeEmail, undefined, 'Fast poll must release activeEmail upon IDE sign-out');
    assert.strictEqual(ideSessionEmail, undefined, 'Fast poll must clear ideSessionEmail upon IDE sign-out');
    assert.strictEqual(accounts.every((a) => !a.isActive), true);
    assert.strictEqual(notifyCount, 1);

    // 3. HeartbeatService runs fast IDE session poll independently of 30s quota heartbeat
    let fastPolls = 0;
    const mockAccountService: any = {
      runHeartbeatTick: async () => {},
      pollIdeSessionFast: async () => { fastPolls++; },
      getActiveAccount: () => undefined
    };
    const hb = new HeartbeatService(mockAccountService);
    hb.start(30, 40);
    await new Promise((r) => setTimeout(r, 150));
    hb.stop();
    assert.ok(fastPolls >= 2, `Expected fast IDE session polls >= 2 within 150ms, got ${fastPolls}`);
  });

  it('Multi-instance switch lock pauses secondary window fastPoll during transitional switch verification', async () => {
    const { DistributedSyncManager } = require('../src/storage/distributedSync');
    const { AccountLifecycle } = require('../src/account/accountLifecycle');

    const mockSecrets: any = { onDidChange: () => ({ dispose: () => {} }) };
    const tmpDir = path.join(os.homedir(), '.antigravity-swap');
    const accountsFile = path.join(tmpDir, 'accounts.json');
    const manager = new DistributedSyncManager(
      mockSecrets,
      () => {},
      () => {},
      () => {},
      () => 0,
      () => accountsFile
    );

    manager.broadcastSwitchStarted('target.acc@example.com');
    assert.strictEqual(manager.hasSwitchInProgress(), true, 'Cross-window switch lock must be active');

    let accounts: AccountInfo[] = [
      createMockAccount('old.active@example.com', { isActive: true }),
      createMockAccount('target.acc@example.com', { isActive: false })
    ];
    let activeEmail: string | undefined = 'old.active@example.com';

    const mockStorage: any = {
      isValidEmail: (e: string) => Boolean(e && e.includes('@')),
      getAccounts: () => accounts,
      saveAccounts: async (accs: AccountInfo[]) => { accounts = accs; },
      setActiveAccountEmail: async (e: string | undefined) => { activeEmail = e; },
      hasSwitchInProgress: () => manager.hasSwitchInProgress(),
      hasRecentSwitchEvent: () => false,
      getLiveIdeAuthState: async () => ({ authState: 'signedOut', email: undefined })
    };

    const lifecycle = new AccountLifecycle(mockStorage, {} as any, {
      getAccounts: () => accounts,
      setAccounts: (accs: AccountInfo[]) => { accounts = accs; },
      getActiveEmail: () => activeEmail,
      setActiveEmail: (e: string | undefined) => { activeEmail = e; },
      switchAccount: async () => true,
      refreshAccountQuota: async () => {},
      notifyStateChange: () => {}
    });

    // Window 2's 2.5s poll fires while Window 1 holds the switch lock and IDE momentarily shows signedOut
    await lifecycle.handleIdeSessionChange({ fastPoll: true });
    assert.strictEqual(
      activeEmail,
      'old.active@example.com',
      'Secondary window fastPoll MUST NOT release activeEmail while another window holds .switch-lock.json'
    );
    assert.strictEqual(accounts[0].isActive, true);

    manager.clearSwitchInProgress();
    assert.strictEqual(manager.hasSwitchInProgress(), false, 'Switch lock must clear cleanly');
  });

  it('AccountLifecycle treats manual IDE sign-out after reload or recent switch without rejection error as clean logout (NOT auth_failed)', async () => {
    const { AccountLifecycle } = require('../src/account/accountLifecycle');

    let accounts: AccountInfo[] = [
      createMockAccount('logout.test@example.com', { name: 'Logout Test', isActive: true, status: 'healthy' })
    ];
    let activeEmail: string | undefined = 'logout.test@example.com';

    const mockStorage: any = {
      isValidEmail: (e: string) => Boolean(e && e.includes('@')),
      getAccounts: () => accounts,
      saveAccounts: async (accs: AccountInfo[]) => { accounts = accs; },
      setActiveAccountEmail: async (e: string | undefined) => { activeEmail = e; },
      hasSwitchInProgress: () => false,
      hasRecentSwitchEvent: () => false,
      getLiveIdeAuthState: async () => ({ authState: 'signedOut', email: undefined })
    };

    const lifecycle = new AccountLifecycle(mockStorage, {} as any, {
      getAccounts: () => accounts,
      setAccounts: (accs: AccountInfo[]) => { accounts = accs; },
      getActiveEmail: () => activeEmail,
      setActiveEmail: (e: string | undefined) => { activeEmail = e; },
      switchAccount: async () => true,
      refreshAccountQuota: async () => {},
      notifyStateChange: () => {}
    });

    // Simulate startup cooldown + recent manual switch, followed by manual IDE sign-out >2.5s later
    lifecycle.recordSessionSyncCooldown();
    lifecycle.recordManualSwitch('logout.test@example.com');
    (lifecycle as any).lastManualSwitchTime = Date.now() - 4000;

    await lifecycle.handleIdeSessionChange({ fastPoll: true });
    assert.strictEqual(activeEmail, undefined, 'Manual IDE sign-out must release activeEmail');
    assert.strictEqual(accounts[0].isActive, false);
    assert.strictEqual(accounts[0].status, 'healthy', 'Manual IDE sign-out without rejection error MUST keep account healthy (not auth_failed)');
    assert.notStrictEqual(accounts[0].needsReauth, true);
  });

  it('QuotaService uses unified Google direct API for both active and standby accounts while AutoSwitcher retains IDE guard', async () => {
    const { AccountService } = require('../src/account/accountService');
    const { QuotaService } = require('../src/quota/quotaService');

    const quotaService = new QuotaService({} as any);
    let ideQuotaCalls = 0;
    let directApiCalls = 0;

    (quotaService as any).fetchActiveAccountQuotaFromIde = async () => {
      ideQuotaCalls++;
      return { email: 'active.user@example.com', rawGroups: [{ displayName: 'Gemini Models', buckets: [] }] };
    };
    (quotaService as any).apiClient.fetchLiveQuotaData = async () => {
      directApiCalls++;
      return {
        userTier: { id: 'standard-free' },
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [{ bucketId: 'gemini-weekly', remainingFraction: 0.7 }]
          }
        ]
      };
    };

    const tokens: OAuthTokens = { accessToken: 'ya29.unified', expiresAt: Date.now() + 3600000 };
    const activeAcc = createMockAccount('active.user@example.com', { isActive: true });
    const standbyAcc = createMockAccount('standby.user@example.com', { isActive: false });

    // Both active and standby accounts read strictly from the unified Google Direct API (preventing IDE vs API display jumps)
    await quotaService.fetchAccountQuotas(activeAcc, tokens);
    await quotaService.fetchAccountQuotas(standbyAcc, tokens);
    assert.strictEqual(directApiCalls, 2, 'Both active and standby accounts must use Google direct API');
    assert.strictEqual(ideQuotaCalls, 0, 'QuotaService UI fetch must not mix IDE agy.exe quota source');

    // AutoSwitcher secondary confirmation guard reads live agy.exe RAM (forceRefresh=false, skipCacheRead=true)
    const guardCalls: Array<{ forceRefresh: boolean; bypassSharedCache?: boolean; skipCacheRead?: boolean }> = [];
    const mockStorage: any = {
      isValidEmail: (e: string) => Boolean(e && e.includes('@')),
      getAccounts: () => [activeAcc],
      saveAccounts: async () => {},
      getActiveAccountEmail: () => 'active.user@example.com',
      setActiveAccountEmail: async () => {},
      getAutoSwitchEnabled: () => false,
      getAutoSwitchTarget: () => 'gemini',
      getAutoSwitchThreshold: () => 5,
      onDidAccountsChange: () => {},
      onDidExternalSwitchComplete: () => {},
      onDidExternalOAuthComplete: () => {}
    };
    const mockQuota: any = {
      getLiveLanguageServerEmail: async () => undefined,
      invalidateLanguageServerConnection: () => {},
      fetchActiveAccountQuotaFromIde: async (_timeoutMs: number, forceRefresh: boolean, opts?: any) => {
        guardCalls.push({
          forceRefresh,
          bypassSharedCache: opts?.bypassSharedCache,
          skipCacheRead: opts?.skipCacheRead
        });
        return null;
      },
      calculateOverallSummary: () => ({ totalAccounts: 1 })
    };
    const service = new AccountService(mockStorage, {} as any, mockQuota);
    await service.getActiveAccountIdeQuota(2500, { expectedEmail: activeAcc.email, cacheTtlMs: 25000 });
    assert.strictEqual(guardCalls[0]?.forceRefresh, true, 'StatusBar initial/forced IDE telemetry uses forceRefresh=true');

    await (service as any).autoSwitcher.ctx.getIdeActiveQuota();
    assert.strictEqual(guardCalls[1]?.forceRefresh, false, 'AutoSwitcher guard must read agy RAM without forceRefresh=true');
    assert.strictEqual(guardCalls[1]?.skipCacheRead, true);
  });

  it('StatusBarService polls agy.exe passively every 5s and only triggers forceRefresh=true after 20s without organic changes', async () => {
    const { StatusBarService } = require('../src/ui/statusBar');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sb-test-'));
    const cacheFilePath = path.join(tmpDir, '.ide-quota-cache.json');

    let geminiPct = 90;
    const stateChangeEmitter = new mockVscode.EventEmitter();
    const activeAcc = createMockAccount('sb.smart@example.com', { isActive: true, averageQuotaPercentage: 50 });
    const ideCalls: Array<{ forceRefresh?: boolean; skipCacheRead?: boolean; bypassSharedCache?: boolean; cacheTtlMs?: number }> = [];

    const mockAccountService: any = {
      onDidChangeState: stateChangeEmitter.event,
      getAccounts: () => [activeAcc],
      getActiveAccount: () => activeAcc,
      getOverallSummary: () => ({ instantPercentage: 50, overallPercentage: 50, totalAccounts: 1 }),
      getAutoSwitchTarget: () => 'gemini',
      getAccountTargetQuota: () => 50,
      getIdeSessionEmail: () => 'sb.smart@example.com',
      getActiveAccountIdeQuota: async (_timeoutMs: number, opts?: any) => {
        ideCalls.push({
          forceRefresh: opts?.forceRefresh,
          skipCacheRead: opts?.skipCacheRead,
          bypassSharedCache: opts?.bypassSharedCache,
          cacheTtlMs: opts?.cacheTtlMs
        });
        return {
          email: 'sb.smart@example.com',
          geminiInstantPercentage: geminiPct,
          claudeInstantPercentage: 100,
          accountInstantPercentage: 92,
          overallQuotaPercentage: 95,
          fetchedAt: Date.now(),
          isForced: Boolean(opts?.forceRefresh),
          rawGroups: []
        };
      }
    };

    const sb = new StatusBarService(mockAccountService, cacheFilePath);
    try {
      await new Promise((r) => setTimeout(r, 30)); // Wait for initial load (forceRefresh: true)
      assert.strictEqual(ideCalls.length, 1);
      assert.strictEqual(ideCalls[0].forceRefresh, true);

      // 1. Organic agy update (90 -> 82) within < 20s -> caught via passive (forceRefresh: false) & resets 20s timer
      geminiPct = 82;
      await sb.refreshIdeQuota();
      assert.strictEqual(ideCalls.length, 2, 'Must NOT follow up with forceRefresh when passive read caught organic change');
      assert.strictEqual(ideCalls[1].forceRefresh, false);
      assert.strictEqual(ideCalls[1].skipCacheRead, true);
      assert.strictEqual(ideCalls[1].bypassSharedCache, true);

      // 2. Unchanged & < 20s -> passive check only, zero forced refresh, shared cache mtime untouched
      const cacheMtimeBeforeUnchanged = fs.statSync(cacheFilePath).mtimeMs;
      await sb.refreshIdeQuota();
      assert.strictEqual(ideCalls.length, 3);
      assert.strictEqual(ideCalls[2].forceRefresh, false);
      assert.strictEqual(ideCalls[2].bypassSharedCache, true);
      assert.strictEqual(fs.statSync(cacheFilePath).mtimeMs, cacheMtimeBeforeUnchanged);

      // 3. Unchanged & >= 19.5s (4th 5s tick with timer/RPC jitter) -> passive check + single forceRefresh: true fallback
      (sb as any).lastIdeSyncAt = Date.now() - 19600;
      await sb.refreshIdeQuota();
      assert.strictEqual(ideCalls.length, 5);
      assert.strictEqual(ideCalls[3].forceRefresh, false);
      assert.strictEqual(ideCalls[3].bypassSharedCache, true);
      assert.strictEqual(ideCalls[4].forceRefresh, true);
      assert.strictEqual(ideCalls[4].cacheTtlMs, 19500);
    } finally {
      sb.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('AccountAutoSwitcher ignores concurrent checkAutoSwitch calls and bypasses candidates whose JIT probe falls <= threshold', async () => {
    const { AccountAutoSwitcher } = require('../src/account/accountAutoSwitcher');

    let accounts: AccountInfo[] = [
      createMockAccount('depleted@example.com', { isActive: true, averageQuotaPercentage: 0, fiveHourQuotaPercentage: 0, quotas: [] }),
      createMockAccount('just.above5@example.com', {
        isActive: false,
        averageQuotaPercentage: 80,
        fiveHourQuotaPercentage: 80,
        weeklyQuotaPercentage: 100,
        quotas: [{ id: 'g', displayName: 'Gemini 2.5 Flash', windowType: '5h', windowLabel: '5-Hour Limit', percentage: 80 }]
      }),
      createMockAccount('truly.healthy@example.com', {
        isActive: false,
        averageQuotaPercentage: 90,
        fiveHourQuotaPercentage: 90,
        weeklyQuotaPercentage: 100,
        quotas: [{ id: 'g', displayName: 'Gemini 2.5 Flash', windowType: '5h', windowLabel: '5-Hour Limit', percentage: 90 }]
      })
    ];
    // Mark depleted@example.com with depleted Gemini quota
    accounts[0] = {
      ...accounts[0],
      lastRefreshedAt: new Date().toISOString(),
      quotas: [{ id: 'g', displayName: 'Gemini 2.5 Flash', windowType: '5h', windowLabel: '5-Hour Limit', percentage: 0 }]
    };

    const switchedTo: string[] = [];
    let releaseSwitch!: () => void;
    const switchGate = new Promise<void>((resolve) => { releaseSwitch = resolve; });

    const mockStorage: any = {
      getAutoSwitchEnabled: () => true,
      getAutoSwitchThreshold: () => 15,
      getAutoSwitchTarget: () => 'instant',
      renewRefreshLease: () => {}
    };

    const switcher = new AccountAutoSwitcher(mockStorage, {
      getAccounts: () => accounts,
      getActiveAccount: () => accounts.find((a) => a.isActive),
      switchAccount: async (email: string) => {
        switchedTo.push(email);
        await switchGate;
        accounts = accounts.map((a) => ({ ...a, isActive: a.email === email }));
        return true;
      },
      addAccountViaOAuth: async () => null,
      probeCandidate: async (email: string) => {
        if (email === 'just.above5@example.com') {
          // Live quota dropped to 10% (<= threshold 15%, even though > hardcoded 5%)
          return { ok: true, isDepleted: false, fiveHourPercentage: 10, weeklyPercentage: 100 };
        }
        return { ok: true, isDepleted: false, fiveHourPercentage: 90, weeklyPercentage: 100 };
      },
      onCandidateProbed: async (email: string, res: any) => {
        accounts = accounts.map((a) =>
          a.email === email
            ? {
                ...a,
                fiveHourQuotaPercentage: res.fiveHourPercentage,
                quotas: [{ id: 'g', displayName: 'Gemini 2.5 Flash', windowType: '5h', windowLabel: '5-Hour Limit', percentage: res.fiveHourPercentage }]
              }
            : a
        );
      }
    });

    const firstCall = switcher.checkAutoSwitch();
    await new Promise((r) => setTimeout(r, 20));
    const concurrentCall = switcher.checkAutoSwitch();
    releaseSwitch();
    await Promise.all([firstCall, concurrentCall]);

    assert.deepStrictEqual(
      switchedTo,
      ['truly.healthy@example.com'],
      'Must skip just.above5@example.com (10% <= 15% threshold) and ignore concurrent re-entrant checkAutoSwitch'
    );
  });

  it('classifyLiveIdeServerAuthState treats offline/empty model fetch errors as unknown instead of false signedOut', async () => {
    const { classifyLiveIdeServerAuthState } = require('../src/quota');
    const { AccountDiscoveryService } = require('../src/storage/accountDiscovery');
    const { AccountLifecycle } = require('../src/account/accountLifecycle');

    // 1. Empty GetUserStatus (failed model/profile fetch) while GetAuthStatus hasValidAuth != false -> unknown
    const emptyUserOnlineErr = classifyLiveIdeServerAuthState({ authResult: {} }, { userStatus: {} }, true, true);
    assert.strictEqual(emptyUserOnlineErr.authState, 'unknown');

    // 2. Transient network error on GetAuthStatus without authRequired -> unknown (never signedOut)
    const netErrState = classifyLiveIdeServerAuthState(
      { authResult: { hasValidAuth: false, generalError: { reason: 'network connection timeout' } } },
      { userStatus: {} },
      true,
      true
    );
    assert.strictEqual(netErrState.authState, 'unknown');

    // 3. Genuine authRequired / logout -> signedOut
    const realLogout = classifyLiveIdeServerAuthState(
      { authResult: { hasValidAuth: false, authRequired: true } },
      { userStatus: {} },
      true,
      true
    );
    assert.strictEqual(realLogout.authState, 'signedOut');

    // 4. AccountDiscoveryService preserves USS signedIn email when server returns unknown during network drop
    const prevAuthState = mockVscode.antigravityUnifiedStateSync.OAuthPreferences.getAuthState;
    const prevTokenInfo = mockVscode.antigravityUnifiedStateSync.OAuthPreferences.getOAuthTokenInfo;
    const prevUserStatus = mockVscode.antigravityUnifiedStateSync.UserStatus.getUserStatus;
    try {
      const { createUserStatusPayload } = require('../src/storage/protoUtils');
      mockVscode.antigravityUnifiedStateSync.OAuthPreferences.getAuthState = async () => 'signedIn';
      mockVscode.antigravityUnifiedStateSync.OAuthPreferences.getOAuthTokenInfo = async () => ({ accessToken: 'ya29.ok' });
      mockVscode.antigravityUnifiedStateSync.UserStatus.getUserStatus = async () =>
        Buffer.from(createUserStatusPayload('switched.user@gmail.com', 'Switched User')).toString('base64');

      const discovery = new AccountDiscoveryService({ getSqliteDb: () => null } as any, async () => emptyUserOnlineErr);
      const live = await discovery.getLiveIdeAuthState({ skipDiskFallback: true, forceServerRefresh: true });
      assert.strictEqual(live.authState, 'signedIn');
      assert.strictEqual(live.email, 'switched.user@gmail.com');
    } finally {
      mockVscode.antigravityUnifiedStateSync.OAuthPreferences.getAuthState = prevAuthState;
      mockVscode.antigravityUnifiedStateSync.OAuthPreferences.getOAuthTokenInfo = prevTokenInfo;
      mockVscode.antigravityUnifiedStateSync.UserStatus.getUserStatus = prevUserStatus;
    }

    // 5. AccountLifecycle ignores single-frame transient signedOut flicker on fastPoll when second confirm returns unknown
    let pollIdx = 0;
    let accounts: AccountInfo[] = [createMockAccount('switched.acc@gmail.com', { isActive: true, status: 'healthy' })];
    let activeEmail: string | undefined = 'switched.acc@gmail.com';
    const mockStorage: any = {
      isValidEmail: (e: string) => Boolean(e && e.includes('@')),
      getAccounts: () => accounts,
      saveAccounts: async (accs: AccountInfo[]) => { accounts = accs; },
      setActiveAccountEmail: async (e: string | undefined) => { activeEmail = e; },
      hasRecentSwitchEvent: () => false,
      getLiveIdeAuthState: async () => {
        pollIdx++;
        return pollIdx === 1
          ? { authState: 'signedOut', email: undefined }
          : { authState: 'unknown', email: undefined };
      }
    };
    const lifecycle = new AccountLifecycle(mockStorage, {} as any, {
      getAccounts: () => accounts,
      setAccounts: (accs: AccountInfo[]) => { accounts = accs; },
      getActiveEmail: () => activeEmail,
      setActiveEmail: (e: string | undefined) => { activeEmail = e; },
      switchAccount: async () => true,
      refreshAccountQuota: async () => {},
      notifyStateChange: () => {}
    });
    await lifecycle.handleIdeSessionChange({ fastPoll: true });
    assert.strictEqual(activeEmail, 'switched.acc@gmail.com', 'Transient reconnect signedOut flicker must not drop extension active control');
    assert.strictEqual(accounts[0].isActive, true);
  });

  it('AccountSwitcher force re-switch re-pushes credentials for active account without disabling autoSwitch', async () => {
    const { AccountSwitcher } = require('../src/account/accountSwitcher');
    let accounts: AccountInfo[] = [
      createMockAccount('active.reswitch@example.com', { isActive: true, status: 'healthy' })
    ];
    let activeEmail: string | undefined = 'active.reswitch@example.com';
    let liveSwitchCalls = 0;
    let autoSwitchDisabled = false;

    const mockStorage: any = {
      getAccounts: () => accounts,
      getAccountTokens: async () => ({
        accessToken: 'ya29.active_token',
        refreshToken: '1//refresh',
        expiresAt: Date.now() + 3600000,
        hasRequiredScopes: true
      }),
      saveAccounts: async (accs: AccountInfo[]) => { accounts = accs; },
      saveAccountTokens: async () => {},
      renewRefreshLease: () => {},
      syncGoogleAccountsJson: async () => {},
      liveSwitchOAuthToken: async () => {
        liveSwitchCalls++;
        return true;
      },
      syncToIdeStateDb: async () => true,
      syncToCloudAccountsDb: async () => true,
      getLiveIdeAuthState: async () => ({ authState: 'signedIn', email: 'active.reswitch@example.com' }),
      broadcastSwitchCompleted: () => {},
      setActiveAccountEmail: async () => {},
      setAutoSwitchEnabled: async (val: boolean) => {
        if (!val) autoSwitchDisabled = true;
      }
    };

    const switcher = new AccountSwitcher(
      mockStorage,
      { verifyTokenScopes: async () => ({ valid: true, scopes: [], missingScopes: [], hasRequiredScopes: true, hasAiCode: true }) } as any,
      {
        getAccounts: () => accounts,
        setAccounts: (accs: AccountInfo[]) => { accounts = accs; },
        getActiveEmail: () => activeEmail,
        setActiveEmail: (e: string | undefined) => { activeEmail = e; },
        notifyStateChange: () => {}
      }
    );

    // Non-forced call on active account returns early cleanly without re-pushing
    const noopOk = await switcher.switchAccount('active.reswitch@example.com', false, true, false);
    assert.strictEqual(noopOk, true);
    assert.strictEqual(liveSwitchCalls, 0);

    // Forced Re-switch (isManual=false, force=true) re-pushes credentials to IDE while keeping autoSwitch intact
    const reswitchOk = await switcher.switchAccount('active.reswitch@example.com', false, true, true);
    assert.strictEqual(reswitchOk, true);
    assert.strictEqual(liveSwitchCalls, 1, 'Force Re-switch must re-push token & reconnect IDE');
    assert.strictEqual(autoSwitchDisabled, false, 'Re-switching active account must preserve Auto-Switch setting');
  });

  it('Bidirectional Auto-Switch enforces startup lock, post-switch settle, group payload, and verified static IDE low quota', async () => {
    const { AccountAutoSwitcher } = require('../src/account/accountAutoSwitcher');

    const healthyStandby = createMockAccount('standby.healthy@example.com', {
      isActive: false,
      averageQuotaPercentage: 95,
      fiveHourQuotaPercentage: 95,
      weeklyQuotaPercentage: 100,
      quotas: [{ id: 'g', displayName: 'Gemini 2.5 Flash', windowType: '5h', windowLabel: '5-Hour Limit', percentage: 95 }]
    });
    const activeHighApi = createMockAccount('active.stuck@example.com', {
      isActive: true,
      averageQuotaPercentage: 80,
      fiveHourQuotaPercentage: 80,
      weeklyQuotaPercentage: 100,
      quotas: [{ id: 'g', displayName: 'Gemini 2.5 Flash', windowType: '5h', windowLabel: '5-Hour Limit', percentage: 80 }]
    });
    activeHighApi.lastRefreshedAt = new Date().toISOString();

    let startupSyncing = true;
    let verified = false;
    let switchedTo: string | null = null;
    const ideCalls: boolean[] = [];
    let idePayload: any = {
      email: 'active.stuck@example.com',
      geminiInstantPercentage: 2,
      claudeInstantPercentage: 80,
      accountInstantPercentage: 14,
      overallQuotaPercentage: 80,
      geminiGroup: { id: 'gemini', name: 'Gemini Models', fiveHour: { percentage: 2, remainingFraction: 0.02, window: '5h', displayName: '5h' }, buckets: [] },
      rawGroups: [{ displayName: 'Gemini Models', buckets: [] }]
    };

    const switcher = new AccountAutoSwitcher(
      {
        getAutoSwitchEnabled: () => true,
        getAutoSwitchTarget: () => 'gemini',
        getAutoSwitchThreshold: () => 5,
        renewRefreshLease: () => {}
      } as any,
      {
        getAccounts: () => [activeHighApi, healthyStandby],
        getActiveAccount: () => activeHighApi,
        switchAccount: async (email: string) => {
          switchedTo = email;
          return true;
        },
        addAccountViaOAuth: async () => null,
        isStartupSyncing: () => startupSyncing,
        isIdeQuotaVerified: () => verified,
        markIdeQuotaVerified: () => { verified = true; },
        getIdeActiveQuota: async (opts?: { forceRefresh?: boolean }) => {
          ideCalls.push(Boolean(opts?.forceRefresh));
          return idePayload;
        }
      }
    );

    // 1. Blocked completely while startup syncing (prevents stale yesterday 4% triggering on reopen)
    await switcher.checkAutoSwitch();
    assert.strictEqual(switchedTo, null);
    assert.strictEqual(ideCalls.length, 0);
    startupSyncing = false;

    // 2. Blocked inside 15s post-switch settle lock when API is > threshold
    switcher.recordSwitchCompleted();
    await switcher.checkAutoSwitch();
    assert.strictEqual(switchedTo, null, 'Must block agy override during post-switch settle window');

    // Expire settle lock manually
    (switcher as any).lastSwitchCompletedAt = Date.now() - 16000;

    // 3. Blocked when IDE payload lacks required geminiGroup / rawGroups
    idePayload = {
      email: 'active.stuck@example.com',
      geminiInstantPercentage: 0,
      claudeInstantPercentage: 100,
      accountInstantPercentage: 15,
      overallQuotaPercentage: 50,
      rawGroups: []
    };
    await switcher.checkAutoSwitch();
    assert.strictEqual(switchedTo, null, 'Must reject incomplete IDE payload lacking target groups');

    // 4. Unverified passive IDE <= threshold triggers 1 forced confirmation: if forced reveals healthy 75%, do NOT switch
    idePayload = {
      email: 'active.stuck@example.com',
      geminiInstantPercentage: 2,
      claudeInstantPercentage: 80,
      accountInstantPercentage: 14,
      overallQuotaPercentage: 80,
      geminiGroup: { id: 'gemini', name: 'Gemini Models', fiveHour: { percentage: 2, remainingFraction: 0.02, window: '5h', displayName: '5h' }, buckets: [] },
      rawGroups: [{ displayName: 'Gemini Models', buckets: [] }]
    };
    let forceCount = 0;
    (switcher as any).ctx.getIdeActiveQuota = async (opts?: { forceRefresh?: boolean }) => {
      ideCalls.push(Boolean(opts?.forceRefresh));
      if (opts?.forceRefresh) {
        forceCount++;
        return {
          ...idePayload,
          geminiInstantPercentage: forceCount === 1 ? 75 : 2,
          geminiGroup: { id: 'gemini', name: 'Gemini Models', fiveHour: { percentage: forceCount === 1 ? 75 : 2, remainingFraction: forceCount === 1 ? 0.75 : 0.02, window: '5h', displayName: '5h' }, buckets: [] }
        };
      }
      return idePayload;
    };

    await switcher.checkAutoSwitch();
    assert.strictEqual(switchedTo, null, 'Must abort override when forced verification reveals healthy IDE quota');
    assert.strictEqual(forceCount, 1);

    // 5. Verified IDE <= threshold switches even when quota sits statically at 2% (user stopped burning tokens)
    verified = true;
    await switcher.checkAutoSwitch();
    assert.strictEqual(switchedTo, 'standby.healthy@example.com', 'Verified static low IDE quota must trigger switch even when API is stuck high');
  });

  it('GoogleDirectApiClient avoids redundant token refreshes and caches loadCodeAssist project metadata until invalidated', async () => {
    const { GoogleDirectApiClient } = require('../src/quota/googleDirectApiClient');
    const client = new GoogleDirectApiClient();
    let refreshCalls = 0;
    let loadCodeAssistCalls = 0;
    let quotaCalls = 0;
    let simulate401 = false;

    (client as any).refreshAccessToken = async () => {
      refreshCalls++;
      return 'ya29.refreshed_token';
    };
    (client as any).postJson = async (_host: string, path: string, token: string) => {
      if (simulate401 && token !== 'ya29.refreshed_token') {
        throw new Error('[GoogleDirectApiClient] Authentication failed (401) on ' + path);
      }
      if (path === '/v1internal:loadCodeAssist') {
        loadCodeAssistCalls++;
        return { cloudaicompanionProject: 'proj-abc', currentTier: { id: 'pro', name: 'Google AI Pro' } };
      }
      if (path === '/v1internal:retrieveUserQuota') {
        quotaCalls++;
        return { buckets: [{ modelId: 'gemini-2.5-flash', remainingFraction: 0.6 }] };
      }
      if (path === '/v1internal:retrieveUserQuotaSummary') {
        return { groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.6 }] }] };
      }
      return { models: {} };
    };

    try {
      // Call 1: valid access token -> ZERO refreshAccessToken calls; loadCodeAssist called once
      await client.fetchStandbyQuota('ya29.valid', 'opt.cache@example.com', 5000, '1//ref');
      assert.strictEqual(refreshCalls, 0, 'Must NOT call refreshAccessToken when access token succeeds');
      assert.strictEqual(loadCodeAssistCalls, 1);
      assert.strictEqual(quotaCalls, 1);

      // Call 2 via fetchStandbyQuota / probeJitCandidate: no stale memoryCache blocks fresh quotaCalls, while 20m projectCache stays cached!
      await client.fetchStandbyQuota('ya29.valid', 'opt.cache@example.com', 5000, '1//ref');
      assert.strictEqual(quotaCalls, 2, 'Subsequent quota fetches must always retrieve live quota (no 45s stale response trap)');
      assert.strictEqual(loadCodeAssistCalls, 1, 'Should reuse cached loadCodeAssist projectId/tier metadata');

      await client.probeJitCandidate('ya29.valid', 'opt.cache@example.com', 5000, '1//ref');
      assert.strictEqual(refreshCalls, 0);
      assert.strictEqual(loadCodeAssistCalls, 1, 'JIT probe must also reuse cached loadCodeAssist projectId/tier metadata');
      assert.strictEqual(quotaCalls, 3, 'JIT probe must read live quota from backend');

      // Call 4 after invalidateCache + 401 -> clears projectCache and refreshes token only once on 401
      client.invalidateCache('opt.cache@example.com');
      simulate401 = true;
      await client.fetchStandbyQuota('ya29.expired', 'opt.cache@example.com', 5000, '1//ref');
      assert.strictEqual(refreshCalls, 1, 'Should refresh token once upon 401');
      assert.strictEqual(loadCodeAssistCalls, 2, 'invalidateCache must clear loadCodeAssist cache');
    } finally {
      client.dispose();
    }
  });

  it('AccountQuotaSync preserves projectCache on heartbeat ticks and only invalidates on explicit/manual refresh, while AutoSwitcher respects cross-window locks', async () => {
    const { AccountQuotaSync } = require('../src/account/accountQuotaSync');
    const { AccountAutoSwitcher } = require('../src/account/accountAutoSwitcher');

    const invalidatedEmails: string[] = [];
    const accounts: AccountInfo[] = [
      createMockAccount('active.sync@example.com', {
        isActive: true,
        lastRefreshedAt: new Date(Date.now() - 40000).toISOString(),
        averageQuotaPercentage: 80,
        fiveHourQuotaPercentage: 80,
        quotas: [{ id: 'g', displayName: 'Gemini 2.5 Flash', windowType: '5h', windowLabel: '5-Hour Limit', percentage: 80 }]
      }),
      createMockAccount('standby.sync@example.com', {
        isActive: false,
        lastRefreshedAt: new Date(Date.now() - 200000).toISOString(),
        averageQuotaPercentage: 95,
        fiveHourQuotaPercentage: 95,
        quotas: [{ id: 'g', displayName: 'Gemini 2.5 Flash', windowType: '5h', windowLabel: '5-Hour Limit', percentage: 95 }]
      })
    ];

    const sync = new AccountQuotaSync(
      {
        tryAcquireRefreshLease: () => true,
        renewRefreshLease: () => {},
        releaseRefreshLease: () => {},
        getAccounts: () => accounts,
        saveAccounts: async () => {},
        getAccountTokens: async () => ({ accessToken: 'ya29.ok', hasRequiredScopes: true }),
        getActiveAccountEmail: () => 'active.sync@example.com'
      } as any,
      {
        invalidateCache: (email?: string) => {
          if (email) invalidatedEmails.push(email);
        },
        fetchAccountQuotas: async (acc: AccountInfo) => ({
          quotas: acc.quotas,
          averagePercentage: acc.averageQuotaPercentage ?? 80,
          fiveHourPercentage: acc.fiveHourQuotaPercentage ?? 80,
          weeklyPercentage: 100,
          has5HourQuota: true,
          hasWeeklyQuota: true,
          accountType: 'Google AI Pro',
          tierBadge: 'PRO',
          status: 'healthy' as const,
          isBanned: false
        })
      } as any,
      {
        getAccounts: () => accounts,
        setAccounts: () => {},
        getActiveAccount: () => accounts[0],
        reloadFromStorage: async () => {},
        checkAutoSwitch: async () => {},
        checkExternalIdeSession: async () => {},
        notifyStateChange: () => {}
      }
    );

    // 1. Background heartbeat tick -> MUST preserve projectCache
    await sync.runHeartbeatTick();
    assert.strictEqual(invalidatedEmails.length, 0, 'Heartbeat tick must NOT wipe projectCache');

    // 2. Manual single refresh (force=true, skipSave=false) -> MUST clear projectCache for that email
    await sync.refreshAccountQuota('active.sync@example.com', true, false);
    assert.deepStrictEqual(invalidatedEmails, ['active.sync@example.com']);

    // 3. Cross-window switch lock / recent switch event blocks premature IDE override
    let switchInProgress = true;
    let recentSwitchEvent = false;
    let crossWindowSwitchedTo: string | null = null;
    const crossSwitcher = new AccountAutoSwitcher(
      {
        getAutoSwitchEnabled: () => true,
        getAutoSwitchTarget: () => 'gemini',
        getAutoSwitchThreshold: () => 5,
        renewRefreshLease: () => {},
        hasSwitchInProgress: () => switchInProgress,
        hasRecentSwitchEvent: () => recentSwitchEvent
      } as any,
      {
        getAccounts: () => accounts,
        getActiveAccount: () => accounts[0],
        switchAccount: async (email: string) => {
          crossWindowSwitchedTo = email;
          return true;
        },
        addAccountViaOAuth: async () => null,
        isIdeQuotaVerified: () => true,
        getIdeActiveQuota: async () => ({
          email: 'active.sync@example.com',
          geminiInstantPercentage: 0,
          claudeInstantPercentage: 90,
          accountInstantPercentage: 10,
          overallQuotaPercentage: 50,
          geminiGroup: { id: 'gemini', name: 'Gemini Models', fiveHour: { percentage: 0, remainingFraction: 0, window: '5h', displayName: '5h' }, buckets: [] },
          rawGroups: [{ displayName: 'Gemini Models', buckets: [] }]
        })
      }
    );

    await crossSwitcher.checkAutoSwitch();
    assert.strictEqual(crossWindowSwitchedTo, null, 'Must skip checkAutoSwitch while another window holds switch lock');

    switchInProgress = false;
    recentSwitchEvent = true;
    await crossSwitcher.checkAutoSwitch();
    assert.strictEqual(crossWindowSwitchedTo, null, 'Must respect cross-window 15s settle event before allowing IDE override');

    recentSwitchEvent = false;
    await crossSwitcher.checkAutoSwitch();
    assert.strictEqual(crossWindowSwitchedTo, 'standby.sync@example.com', 'Should switch once cross-window lock & settle clear');
  });

  it('Manual/Re-switch forces fresh project/tier lookup while Auto-Switch skips redundant refresh; IDE paid userTier triggers safe sync', async () => {
    const { AccountSwitcher } = require('../src/account/accountSwitcher');
    const { AccountService } = require('../src/account/accountService');

    // 1. AccountSwitcher passes isManualOrForced=false for Auto-Switch and true for Manual / Force Re-switch
    const postSwitchCalls: Array<{ email: string; isManualOrForced?: boolean }> = [];
    let accounts: AccountInfo[] = [
      createMockAccount('a@example.com', { isActive: true, status: 'healthy' }),
      createMockAccount('b@example.com', { isActive: false, status: 'healthy' })
    ];
    let activeEmail: string | undefined = 'a@example.com';

    const switcher = new AccountSwitcher(
      {
        getAccounts: () => accounts,
        getAccountTokens: async () => ({
          accessToken: 'ya29.tok',
          refreshToken: '1//ref',
          expiresAt: Date.now() + 3600000,
          hasRequiredScopes: true
        }),
        saveAccounts: async (accs: AccountInfo[]) => { accounts = accs; },
        saveAccountTokens: async () => {},
        renewRefreshLease: () => {},
        syncGoogleAccountsJson: async () => {},
        liveSwitchOAuthToken: async () => true,
        syncToIdeStateDb: async () => true,
        syncToCloudAccountsDb: async () => true,
        getLiveIdeAuthState: async () => ({ authState: 'signedIn', email: 'b@example.com' }),
        broadcastSwitchCompleted: () => {},
        setActiveAccountEmail: async () => {},
        setAutoSwitchEnabled: async () => {}
      } as any,
      { verifyTokenScopes: async () => ({ valid: true, scopes: [], missingScopes: [], hasRequiredScopes: true, hasAiCode: true }) } as any,
      {
        getAccounts: () => accounts,
        setAccounts: (accs: AccountInfo[]) => { accounts = accs; },
        getActiveEmail: () => activeEmail,
        setActiveEmail: (e: string | undefined) => { activeEmail = e; },
        notifyStateChange: () => {},
        onPostSwitch: (email: string, opts?: { isManualOrForced?: boolean }) => {
          postSwitchCalls.push({ email, isManualOrForced: opts?.isManualOrForced });
        }
      }
    );

    await switcher.switchAccount('b@example.com', false, true, false); // Auto-switch
    await switcher.switchAccount('b@example.com', false, true, true);  // Force Re-switch
    assert.deepStrictEqual(postSwitchCalls, [
      { email: 'b@example.com', isManualOrForced: false },
      { email: 'b@example.com', isManualOrForced: true }
    ]);

    // 2. reportIdeQuotaSnapshot triggers single refresh on explicit paid upgrade (Free -> PRO) and ignores free-tier on PRO
    let freeToProRefreshCount = 0;
    let serviceAccounts: AccountInfo[] = [
      createMockAccount('upgrade.user@example.com', { isActive: true, tierBadge: 'STANDARD FREE', lastRefreshedAt: new Date().toISOString() })
    ];
    const svc = new AccountService(
      {
        isValidEmail: () => true,
        getAccounts: () => serviceAccounts,
        saveAccounts: async () => {},
        getActiveAccountEmail: () => 'upgrade.user@example.com',
        getAutoSwitchEnabled: () => false,
        getAutoSwitchTarget: () => 'gemini',
        getAutoSwitchThreshold: () => 5,
        onDidAccountsChange: () => {},
        onDidExternalSwitchComplete: () => {},
        onDidExternalOAuthComplete: () => {}
      } as any,
      {} as any,
      {
        getLiveLanguageServerEmail: async () => undefined,
        invalidateLanguageServerConnection: () => {},
        calculateOverallSummary: () => ({ totalAccounts: 1 })
      } as any
    );
    (svc as any).refreshAccountQuota = async () => {
      freeToProRefreshCount++;
    };

    svc.reportIdeQuotaSnapshot(
      {
        email: 'upgrade.user@example.com',
        userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
        geminiInstantPercentage: 100,
        claudeInstantPercentage: 100,
        accountInstantPercentage: 100,
        overallQuotaPercentage: 100,
        rawGroups: []
      },
      { fromForceRefresh: true }
    );
    // Repeated same paid tier should be deduped
    svc.reportIdeQuotaSnapshot(
      {
        email: 'upgrade.user@example.com',
        userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
        geminiInstantPercentage: 100,
        claudeInstantPercentage: 100,
        accountInstantPercentage: 100,
        overallQuotaPercentage: 100,
        rawGroups: []
      },
      { fromForceRefresh: true }
    );
    assert.strictEqual(freeToProRefreshCount, 1, 'Should sync once when agy reports an upgraded paid plan');

    // Never downgrade PRO if agy userTier says free-tier
    serviceAccounts = [
      createMockAccount('upgrade.user@example.com', { isActive: true, tierBadge: 'PRO', lastRefreshedAt: new Date().toISOString() })
    ];
    (svc as any).accounts = serviceAccounts;
    svc.reportIdeQuotaSnapshot(
      {
        email: 'upgrade.user@example.com',
        userTier: { id: 'free-tier', name: 'Antigravity Starter Quota' },
        geminiInstantPercentage: 100,
        claudeInstantPercentage: 100,
        accountInstantPercentage: 100,
        overallQuotaPercentage: 100,
        rawGroups: []
      },
      { fromForceRefresh: true }
    );
    assert.strictEqual(freeToProRefreshCount, 1, 'Must never downgrade a paid tier when agy userTier returns free-tier');

    // Must pause cycle for 120s after max failed switch attempts
    let twoFailAttempts = 0;
    const failSwitcher = new AccountAutoSwitcher(
      {
        getAutoSwitchEnabled: () => true,
        getAutoSwitchTarget: () => 'gemini',
        getAutoSwitchThreshold: () => 5,
        renewRefreshLease: () => {}
      } as any,
      {
        getAccounts: () => [
          createMockAccount('empty.active@example.com', {
            isActive: true,
            lastRefreshedAt: new Date().toISOString(),
            averageQuotaPercentage: 0,
            quotas: [{ id: 'g', displayName: 'Gemini 2.5 Flash', windowType: '5h', windowLabel: '5-Hour Limit', percentage: 0 }]
          }),
          createMockAccount('fail1@example.com', {
            isActive: false,
            averageQuotaPercentage: 90,
            quotas: [{ id: 'g', displayName: 'Gemini 2.5 Flash', windowType: '5h', windowLabel: '5-Hour Limit', percentage: 90 }]
          }),
          createMockAccount('fail2@example.com', {
            isActive: false,
            averageQuotaPercentage: 80,
            quotas: [{ id: 'g', displayName: 'Gemini 2.5 Flash', windowType: '5h', windowLabel: '5-Hour Limit', percentage: 80 }]
          })
        ],
        getActiveAccount: () =>
          createMockAccount('empty.active@example.com', {
            isActive: true,
            lastRefreshedAt: new Date().toISOString(),
            averageQuotaPercentage: 0,
            quotas: [{ id: 'g', displayName: 'Gemini 2.5 Flash', windowType: '5h', windowLabel: '5-Hour Limit', percentage: 0 }]
          }),
        switchAccount: async () => {
          twoFailAttempts++;
          return false;
        },
        addAccountViaOAuth: async () => null
      }
    );
    const beforeFailCycle = Date.now();
    await failSwitcher.checkAutoSwitch();
    assert.strictEqual(twoFailAttempts, 2);
    const pauseRemainingMs = (failSwitcher as any).cyclePausedUntil - beforeFailCycle;
    assert.ok(pauseRemainingMs >= 115000 && pauseRemainingMs <= 125000, `Expected ~120s cycle pause, got ${pauseRemainingMs}ms`);
  });

  it('Per-account depletion cooldown pauses auto-switch when every account has been cycled through', async () => {
    // Scenario: 3 accounts all truly quota-depleted. The extension discovers each one only AFTER
    // switching to it. At selection time the candidate looks healthy (stale data), but once active
    // the status bar reports 0% and triggers checkAutoSwitch again.
    // New mechanism: each depleted account gets a dynamic cooldown = remaining_eligible × 20s.
    // When candidates = [] (all in cooldown), cyclePausedUntil is set to ALL_DEPLETED_CYCLE_PAUSE_MS.
    const switchLog: string[] = [];
    let activeIdx = 0;
    const emails = ['a1@example.com', 'a2@example.com', 'a3@example.com'];
    const discoveredDepleted = new Set<string>();

    const makeAccounts = () => emails.map((email, i) => {
      const isActive = i === activeIdx;
      // Candidates look healthy (50%) until they become active and status bar reveals 0%
      const pct = isActive && discoveredDepleted.has(email) ? 0 : 50;
      return createMockAccount(email, {
        isActive,
        lastRefreshedAt: new Date().toISOString(),
        averageQuotaPercentage: isActive ? 0 : pct,
        quotas: [{ id: 'g', displayName: 'Gemini 2.5 Flash', windowType: '5h', windowLabel: '5-Hour Limit', percentage: isActive ? 0 : pct }]
      });
    });

    const circuitSwitcher = new AccountAutoSwitcher(
      {
        getAutoSwitchEnabled: () => true,
        getAutoSwitchTarget: () => 'gemini',
        getAutoSwitchThreshold: () => 5,
        renewRefreshLease: () => {}
      } as any,
      {
        getAccounts: makeAccounts,
        getActiveAccount: () => makeAccounts()[activeIdx],
        switchAccount: async (email: string) => {
          switchLog.push(email);
          activeIdx = emails.indexOf(email);
          discoveredDepleted.add(email);
          return true;
        },
        addAccountViaOAuth: async () => null
      }
    );

    // Drive: each call to checkAutoSwitch switches to next candidate, marks current as depleted.
    // Once all candidates are in depletion cooldown, candidates = [] → cyclePausedUntil set.
    for (let i = 0; i < emails.length + 2; i++) {
      await circuitSwitcher.checkAutoSwitch();
      if ((circuitSwitcher as any).cyclePausedUntil > Date.now()) break;
    }

    // All-depleted must have been detected: depletedAccountsUntil covers all cycled accounts
    const depMap: Map<string, number> = (circuitSwitcher as any).depletedAccountsUntil;
    assert.ok(depMap.size >= 2, `Expected depleted cooldowns for cycled accounts, got ${depMap.size}`);
    // cyclePausedUntil is NOT set (depletedAccountsUntil handles exclusion, no system-wide pause needed)
    const pauseMs = (circuitSwitcher as any).cyclePausedUntil - Date.now();
    assert.ok(pauseMs <= 0, `cyclePausedUntil should not be set when candidates=[]; depletedAccountsUntil handles exclusion. Got ${pauseMs}ms`);
  });

  it('Per-account depletion cooldown stops 2-account loop inside a 7-account pool (subset depletion)', async () => {
    // Scenario: 7 accounts total, but only C and D are eligible candidates (others are auth_failed).
    // Old design looped C→D→C→D indefinitely.
    // New design: when C is detected as depleted, it gets a cooldown and D is next. When D is depleted
    // and C is still in cooldown, candidates = [] → cyclePausedUntil is set. Loop stops.
    const emails7 = ['a@e.com','b@e.com','c@e.com','d@e.com','e@e.com','f@e.com','g@e.com'];
    const eligibleSet = new Set(['c@e.com', 'd@e.com']);
    const switchLog7: string[] = [];
    let activeIdx7 = 2; // start active = C

    const makeAccounts7 = () => emails7.map((email, i) => {
      const isActive = i === activeIdx7;
      const isEligible = eligibleSet.has(email);
      const pct = isEligible && isActive ? 0 : isEligible ? 50 : 80;
      return createMockAccount(email, {
        isActive,
        lastRefreshedAt: new Date().toISOString(),
        status: isActive ? 'active' : isEligible ? 'healthy' : ('auth_failed' as any),
        averageQuotaPercentage: pct,
        quotas: [{ id: 'g', displayName: 'Gemini 2.5 Flash', windowType: '5h', windowLabel: '5-Hour Limit', percentage: pct }]
      });
    });

    const loopSwitcher = new AccountAutoSwitcher(
      {
        getAutoSwitchEnabled: () => true,
        getAutoSwitchTarget: () => 'gemini',
        getAutoSwitchThreshold: () => 5,
        renewRefreshLease: () => {}
      } as any,
      {
        getAccounts: makeAccounts7,
        getActiveAccount: () => makeAccounts7()[activeIdx7],
        switchAccount: async (email: string) => {
          switchLog7.push(email);
          activeIdx7 = emails7.indexOf(email);
          return true;
        },
        addAccountViaOAuth: async () => null
      }
    );

    // Drive: C(0%)→mark C cooldown→switch D→D(0%)→mark D cooldown→candidates=[]→pause
    for (let i = 0; i < 10; i++) {
      await loopSwitcher.checkAutoSwitch();
      if ((loopSwitcher as any).cyclePausedUntil > Date.now()) break;
    }

    // Must stop after exactly 1 switch (C→D) — C gets cooldown, then D gets cooldown → no more candidates
    assert.ok(switchLog7.length <= 2, `Depletion cooldown should stop loop in ≤2 switches, got ${switchLog7.length}`);
    assert.ok(switchLog7.length >= 1, `Expected at least 1 switch before cooldown kicks in, got ${switchLog7.length}`);
    // cyclePausedUntil is NOT set — depletedAccountsUntil handles exclusion
    const pause7Ms = (loopSwitcher as any).cyclePausedUntil - Date.now();
    assert.ok(pause7Ms <= 0, `cyclePausedUntil should not be set; depletedAccountsUntil handles loop prevention. Got ${pause7Ms}ms`);
    // Both C and D must have depletion cooldowns set
    const depMap7: Map<string, number> = (loopSwitcher as any).depletedAccountsUntil;
    assert.ok(depMap7.has('c@e.com'), 'C must have depletion cooldown');
    assert.ok(depMap7.has('d@e.com'), 'D must have depletion cooldown');
  });

  it('DistributedSyncManager prevents orphan FETCHING leases from renewRefreshLease, caps lease hold at 90s, and recovers from dead PIDs', async () => {
    const { DistributedSyncManager } = require('../src/storage/distributedSync');
    const tmpLeaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-lease-test-'));
    const accountsFile = path.join(tmpLeaseDir, 'accounts.json');
    const leaseFile = path.join(tmpLeaseDir, '.refresh-lease.json');

    const syncMgr = new DistributedSyncManager(
      { onDidChange: () => ({ dispose: () => {} }) } as any,
      () => {},
      () => {},
      () => {},
      () => 0,
      () => accountsFile
    );

    try {
      // 1. renewRefreshLease() when no lease file exists must NOT create an orphan FETCHING lease or start keep-alive
      syncMgr.renewRefreshLease();
      assert.strictEqual(fs.existsSync(leaseFile), false, 'renewRefreshLease must not create FETCHING lease when none exists');
      assert.strictEqual((syncMgr as any).leaseKeepAliveTimer, undefined, 'Must not start keep-alive timer without active lease');

      // 2. renewRefreshLease() when IDLE must remain IDLE and never flip to FETCHING
      fs.writeFileSync(leaseFile, JSON.stringify({ status: 'IDLE', lastCompletedAt: Date.now() - 60000, pid: process.pid }), 'utf8');
      syncMgr.renewRefreshLease();
      const afterIdleRenew = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
      assert.strictEqual(afterIdleRenew.status, 'IDLE', 'renewRefreshLease must NOT turn an IDLE lease into FETCHING');
      assert.strictEqual((syncMgr as any).leaseKeepAliveTimer, undefined, 'Must not start keep-alive timer on IDLE lease');

      // 3. renewRefreshLease() when held by another PID must NOT hijack or start keep-alive
      fs.writeFileSync(leaseFile, JSON.stringify({ status: 'FETCHING', acquiredAt: Date.now(), startedAt: Date.now(), pid: process.pid + 1234 }), 'utf8');
      syncMgr.renewRefreshLease();
      const otherPidLease = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
      assert.strictEqual(otherPidLease.pid, process.pid + 1234);
      assert.strictEqual((syncMgr as any).leaseKeepAliveTimer, undefined);

      // 4. Dead-PID takeover: fresh startedAt with non-existent PID 999999 must be reclaimed immediately
      fs.writeFileSync(leaseFile, JSON.stringify({ status: 'FETCHING', acquiredAt: Date.now(), startedAt: Date.now(), pid: 999999 }), 'utf8');
      const reclaimedDead = syncMgr.tryAcquireRefreshLease(false);
      assert.strictEqual(reclaimedDead, true, 'Must reclaim FETCHING lease held by dead PID immediately');
      const activeLease = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
      assert.strictEqual(activeLease.status, 'FETCHING');
      assert.strictEqual(activeLease.pid, process.pid);
      assert.ok(typeof activeLease.acquiredAt === 'number');
      syncMgr.releaseRefreshLease();

      // 5. MAX_LEASE_HOLD_MS (90s) cap auto-releases stuck FETCHING leases via renewRefreshLeaseAsync
      const oldAcquired = Date.now() - 95000;
      fs.writeFileSync(leaseFile, JSON.stringify({ status: 'FETCHING', acquiredAt: oldAcquired, startedAt: Date.now() - 2000, pid: process.pid }), 'utf8');
      await syncMgr.renewRefreshLeaseAsync();
      const expiredCap = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
      assert.strictEqual(expiredCap.status, 'IDLE', 'Lease held > 90s must auto-release to IDLE');

      // 6. tryAcquireRefreshLease also overrides another alive-looking lease if acquiredAt > 90s ago
      fs.writeFileSync(leaseFile, JSON.stringify({ status: 'FETCHING', acquiredAt: Date.now() - 95000, startedAt: Date.now(), pid: process.pid }), 'utf8');
      const overrodeStuck = syncMgr.tryAcquireRefreshLease(false);
      assert.strictEqual(overrodeStuck, true, 'Must override FETCHING lease that exceeded MAX_LEASE_HOLD_MS (90s)');
    } finally {
      syncMgr.releaseRefreshLease();
      try { fs.rmSync(tmpLeaseDir, { recursive: true, force: true }); } catch {}
    }
  });
});
