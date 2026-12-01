# Core Flows & Runtime Architecture

> Living reference for agents and maintainers. Keep this file up to date whenever runtime flows, refresh/standby cadences, multi-instance sync, switching, or quota/tier rules change (per `AGENTS.md`).

---

## 1. Quota Fetch & Tier Classification Flow

1. **Direct API Pipeline (`GoogleDirectApiClient` -> `QuotaApiClient`)**:
   - Resolves IDE `User-Agent` from active `~/.gemini/antigravity/daemon/hub_*.json` (`ideRuntimeMetadata.ts`).
   - Queries `daily-cloudcode-pa.googleapis.com` primary (`cloudcode-pa.googleapis.com` fallback):
     1. `/v1internal:loadCodeAssist` -> `projectId` (`cloudaicompanionProject`) and `paidTier` / `currentTier`. Cached per email in `projectCache` for **20 minutes**.
     2. `/v1internal:retrieveUserQuota` -> model-level remaining fractions & reset times.
     3. `/v1internal:retrieveUserQuotaSummary` -> group buckets (`Gemini Models`, `Claude and GPT models`).
     4. `/v1internal:fetchAvailableModels` -> model availability flags (`disabled`, `enabled`, `tagTitle`, `tagDescription`).
   - **Project payload invariant**: Always sends `{ project: projectId }` when `projectId` is present (including `'aicode-consumers'`); omitting it (`{}`) triggers HTTP 403 on Free tier and causes fallback to dummy 100% quotas.

2. **Tier & Group Normalization (`determineAccountTier` + `enrichQuotaGroupsWithModels` + `QuotaParser`)**:
   - **Tier resolution order**: `paidTier` -> `userTier` -> explicit `plan`/`subscription`/`teamsTier` -> `(has5hBucket && hasClaudeOrGpt)` -> `currentTier` (ignoring `'free-tier'`) -> cached tier fallback -> `'STANDARD FREE'`.
   - **Unavailable model & 3P group stripping**: `isModelUnavailableInPlan` filters models with `disabled: true`, `enabled: false`, `-disabled`/`_disabled` suffix, or `tagDescription` containing `"not included with/in your current plan"`. If all 3P (`claude`/`gpt`/`opus`/`sonnet`) models are unavailable, the `Claude and GPT models` group is removed and prior `claudeGptGroup` state is never carried over.
   - **Free & Weekly-Only `PLUS`**: `STANDARD FREE` never has a `5h` bucket. `PLUS` (`Google AI Plus`) stays weekly-only unless Google explicitly returns an authentic `5h` bucket (`QuotaParser` never synthesizes a fake `5h` bucket for Free or Plus).
   - **Physical `5h` boundary**: `MAX_5H_WINDOW_MS = 5.5h`; reset timestamps > 5.5h ahead never map to a `5h` bucket (`classifyQuotaWindow`).
   - **Unified Gemini bucket**: Any `argon` group/model returned by upstream merges directly into `Gemini Models` across all plans.
   - **Instant modulation & blending (`QuotaCalculator`)**: `calculateModulatedInstantQuota` attenuates `5h` capacity when weekly reserve drops below `SAFE_WEEKLY_THRESHOLDS` (`25%` Gemini, `50%` Claude/GPT). `MODEL_WEIGHTS` (`0.85` Gemini / `0.15` Claude) apply only when both families exist; single-family accounts use 100% of that family.

---

## 2. Background Refresh, Standby & Caching Flows

1. **Heartbeat Refresh Cycle (`HeartbeatService` + `AccountQuotaSync`)**:
   - Runs every **`30s`** (`DEFAULT_HEARTBEAT_SECONDS`):
     1. Proactively refreshes active account OAuth token if expiring within 10 minutes.
     2. Acquires the cross-window `.refresh-lease.json` lock (`tryAcquireRefreshLease(false)`).
     3. Refreshes the **active account** if `lastRefreshedAt` >= **`30s`** old (`ACCOUNT_FRESHNESS_THRESHOLD_MS`).
     4. Selects up to **`4` oldest standby accounts** (`BACKGROUND_REFRESH_BATCH_SIZE`) whose `lastRefreshedAt` >= **`2m`** old (`STANDBY_FRESHNESS_THRESHOLD_MS`), skipping accounts refreshed recently or within `ACCOUNT_REFRESH_COOLDOWN_MS` (`15s`), paced by `BATCH_PACING_DELAY_MS` (`100ms`).
     5. Runs `autoSwitcher.checkAutoSwitch()` after sync completes.
   - **Cache reuse**: Background heartbeat ticks keep `projectCache` (`clearProjectCache = false`); explicit manual refreshes and manual/forced switches clear `projectCache` (`clearProjectCache = true`).

2. **Local IDE Quota Polling (`StatusBarService` + `IdeLocalAgyClient`)**:
   - Reads local `agy.exe` process memory (`forceRefresh: false`, zero upstream traffic) every **`5s`** (`IDE_PASSIVE_QUOTA_POLL_MS`).
   - Triggers an active `agy.exe` sync (`forceRefresh: true`) only after **`20s`** when VS Code window is focused (`ACTIVE_FORCE_REFRESH_THRESHOLD_MS`) or `35s` when unfocused, coordinated across IDE windows via `~/.antigravity-swap/.ide-quota-cache.json` and `.ide-quota-cache.lock`.

---

## 3. Multi-Instance Coordination & Disk Sync

Shared state lives in `~/.antigravity-swap/` and VS Code `globalState` / `SecretStorage`, coordinated across open IDE windows via `DistributedSyncManager` and `AccountStorage`:
- **Distributed refresh lease (`.refresh-lease.json`)**: `tryAcquireRefreshLease` serializes background quota fetches across windows with `15s` TTL, **`5s` async keep-alive** (`LEASE_KEEP_ALIVE_INTERVAL_MS`), and cooldown aligned with the `30s` heartbeat so multiple windows do not duplicate upstream API calls.
- **Disk & secret watchers**: Watches `accounts.json` and `SecretStorage`; incoming external writes trigger `mergeWithDiskAccounts`, reconciling quota timestamps (`lastRefreshedAt`) and tokens so newer refreshes from any window survive without clobbering.
- **Switch coordination (`.switch-lock.json`, `.switch-event.json`, `.oauth-event.json`)**:
  - `.switch-lock.json` signals an in-flight account switch + IDE verification across all windows.
  - `.switch-event.json` broadcasts completed switches so sibling windows update active state and suppress transient poll mismatches during the `15s` settle window.
  - `.oauth-event.json` broadcasts newly completed OAuth logins across instances.

---

## 4. Account Switching & IDE Session Sync

1. **Zero-Reload Switch Flow (`AccountSwitcher`)**:
   - Verifies account is not banned/revoked, refreshes expiring access tokens (< 2m), and validates scopes via `OAuthService.verifyTokenScopes`.
   - Broadcasts `.switch-lock.json`, writes credentials to IDE SQLite `state.vscdb`, cloud state DB, and `~/.gemini/google_accounts.json`, clears `.ide-quota-cache.json`, injects session in-memory via `ussHotSwitch.ts`, verifies live acceptance (`verifyIdeAcceptedSession`), then persists state and broadcasts `.switch-event.json`.
   - Manual switches (`isManual = true`) pause auto-switching; user-initiated actions clear `depletedAccountsUntil` via `autoSwitcher.clearAllDepletedState()`.
2. **External IDE Session Poll (`HeartbeatService`)**:
   - Polls `agy.exe` every **`2.5s`** (`IDE_SESSION_POLL_INTERVAL_MS`) to detect external IDE logins or sign-outs.
   - Suppressed while a local switch is running, `.switch-lock.json` is held by another window, or within **`15s`** of `.switch-event.json`.

---

## 5. Bidirectional Auto-Switch & Cooldowns

`AccountAutoSwitcher` triggers switches from two independent signals and prevents ping-pong loops across the pool:
1. **Dual Triggers**:
   - **API trigger (`checkAutoSwitch`)**: Fires when active target instant quota <= threshold; guarded by a **secondary `agy.exe` IDE check** so stale API caches do not force unnecessary switches when the IDE still shows healthy quota.
   - **Static IDE trigger (`handleIdeQuotaEvaluation`)**: Fires when `agy.exe` reports quota <= threshold for an email verified against the live IDE session (`verifiedIdeEmails`).
2. **Guards**: Skips during `isStartupSyncing`, `isAutoSwitchInProgress`, active `.switch-lock.json`, or `15s` post-switch settle cooldown (for non-manual switches).
3. **Candidate Selection & JIT Probe**:
   - Excludes active, banned, auth-failed, quarantined (`60s` `CANDIDATE_FAILURE_COOLDOWN_MS`), and `depletedAccountsUntil` accounts.
   - Requires candidate target instant quota > threshold, ranking by `targetQuota * TIER_WEIGHTS`, then weekly reserve * tier weight, tier weight, and freshest `lastRefreshedAt`.
   - Executes a **`1s` JIT pre-switch probe** (`probeJitCandidate`) against Google API before switching; failed probes/switches quarantine the candidate for `60s`.
4. **Per-Account Depletion Cooldown (`depletedAccountsUntil`) & Cycle Limit**:
   - When switching out of a depleted account, excludes that account for `max(20s, eligibleRemaining * 20s)` (`20s/slot`) so subsets cannot oscillate endlessly and the full eligible pool drains sequentially.
   - Caps retries at **`2` switch attempts** per cycle; hitting the limit activates a **`120s` global pause** (`AUTO_SWITCH_CYCLE_PAUSE_MS`) and surfaces a plain native error notification.
