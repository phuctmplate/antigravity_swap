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
   - Reads local `agy.exe` process memory (`forceRefresh: false`, zero upstream traffic, `isForced: false`) every **`5s`** (`IDE_PASSIVE_QUOTA_POLL_MS`).
   - Triggers an active `agy.exe` sync (`forceRefresh: true`, `isForced: true`) only after **`20s`** when VS Code window is focused (`ACTIVE_FORCE_REFRESH_THRESHOLD_MS`) or `35s` when unfocused, coordinated across IDE windows via `~/.antigravity-swap/.ide-quota-cache.json` and `.ide-quota-cache.lock`.
   - **Strict source isolation**: Sidebar renders Direct API data; Status Bar renders only live `agy.exe` IDE active data (`IDE Syncing...` when unavailable — never falling back to active account API metrics). Under-the-hood reconciliation runs strictly inside `AccountAutoSwitcher`.

---

## 3. Multi-Instance Coordination & Disk Sync

Shared state lives in `~/.antigravity-swap/` and VS Code `globalState` / `SecretStorage`, coordinated across open IDE windows via `DistributedSyncManager` and `AccountStorage`:
- **Distributed refresh lease (`.refresh-lease.json`)**: `tryAcquireRefreshLease` serializes background quota fetches across windows with `15s` TTL, **`5s` async keep-alive** (`LEASE_KEEP_ALIVE_INTERVAL_MS`), a **`90s` hard ceiling** (`MAX_LEASE_HOLD_MS` auto-releasing hung/expired holds), dead-PID takeover via `isProcessAlive`, and cooldown aligned with the `30s` heartbeat. `renewRefreshLease` only extends an active `FETCHING` lease already owned by the current PID (never creating an orphan lock when `IDLE`).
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
1. **Confidence-Scored Quota Reconciliation (`reconcileActiveQuota` in `src/quota/quotaReconciler.ts`)**:
   - Evaluates per-bucket (`gemini_5h`, `gemini_weekly`, `claude_5h`, `claude_weekly`) between Direct API and local IDE (`agy.exe`) before computing modulated target quotas:
     - **Reset-time precision (`ResetTimePrecision`)**: Tracks `'exact'` (server ISO timestamp with seconds), `'coarse_min'`, `'coarse_hour'` (from `description`), or `'none'`. Exact `resetTime` is borrowed from API when IDE lacks precision.
     - **Expired & Epoch Guards**: Buckets past `resetTime` (`> 5s` exact grace, `> 3m` coarse-min) normalize internally to `100%` (zero depletion weight). Different reset epochs (`> 2m` tolerance, or `> 2h` if `coarse_hour`) resolve to the newer cycle **only when** the older cycle's `resetTime` has actually ended or reached boundary (`<= tolMs` from `now`) and the newer cycle has `>=` quota; if one side still has active mid-cycle time remaining (`> tolMs`), any higher-percentage drifted-timer source (regardless of percentage: `100%`, `45%`, etc.) receives a `-20` cycle-desync penalty instead of an epoch win.
     - **Confidence scoring ($0..100$)**: Combines Base (`API 85`, `IDE forced/verified 80`, `IDE passive 55`), Age decay (`0..50`), Post-switch IDE settle penalty (`-40` inside `15s`), Reset grounding (`+10/-20`), Same-cycle Monotonic Burn bonus (`+25` for lower pct inside active cycle), and Near-Reset clock-skew penalty (`-25` within `45s` when one side already reports `100%`).
     - **Decision & Active Tie-Breaker**: Switches immediately if consensus or decisive winner (`gap >= 20`, `score >= 60`, even if `< 20s` remains to reset) — except on a full-jump mismatch (`<= threshold` vs `>= 98%`) when either snapshot is unforced or `> 5s` old, which forces a tie-breaker so surprise mid-cycle bonus resets update both sides before deciding. On ambiguous threshold conflicts, near-reset skew, or full-jump mismatches, runs **parallel `forceRefreshActiveApi` + `getIdeActiveQuota({ forceRefresh: true, bypassSharedCache: true })`** (`15s` cooldown `TIE_BREAKER_COOLDOWN_MS`) before deciding.
2. **Guards**: Skips during `isStartupSyncing`, `isAutoSwitchInProgress`, active `.switch-lock.json`, or `15s` post-switch settle cooldown (for non-manual switches).
3. **Candidate Selection & JIT Probe**:
   - Excludes active, banned, auth-failed, quarantined (`60s` `CANDIDATE_FAILURE_COOLDOWN_MS`), and `depletedAccountsUntil` accounts.
   - Requires candidate target instant quota > threshold, ranking by `targetQuota * TIER_WEIGHTS`, then weekly reserve * tier weight, tier weight, and freshest `lastRefreshedAt`.
   - Executes a **`1s` JIT pre-switch probe** (`probeJitCandidate`) against Google API before switching; failed probes/switches quarantine the candidate for `60s`.
4. **Per-Account Depletion Cooldown (`depletedAccountsUntil`) & Cycle Limit**:
   - When switching out of a depleted account, excludes that account for `max(20s, eligibleRemaining * 20s)` (`20s/slot`) so subsets cannot oscillate endlessly and the full eligible pool drains sequentially.
   - Caps retries at **`2` switch attempts** per cycle; hitting the limit activates a **`120s` global pause** (`AUTO_SWITCH_CYCLE_PAUSE_MS`) and surfaces a plain native error notification.
