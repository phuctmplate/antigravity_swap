import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { EXTENSION_DEFAULTS } from '../constants';
import { isProcessAlive } from '../quota';

export class DistributedSyncManager {
  private lastProcessedOAuthTimestamp = 0;
  private lastProcessedSwitchTimestamp = 0;
  private fileWatcher?: fs.FSWatcher;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly onExternalAccountsChanged: () => void,
    private readonly onExternalOAuthComplete: (data: { email: string; timestamp: number }) => void,
    private readonly onExternalSwitchComplete: (data: { email: string; timestamp: number }) => void,
    private readonly getLastLocalSaveTime: () => number,
    private readonly getAccountsFilePath: () => string
  ) {}

  public getOAuthEventFilePath(): string {
    const dir = path.join(os.homedir(), '.antigravity-swap');
    if (!fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {}
    }
    return path.join(dir, '.oauth-event.json');
  }

  public getSwitchEventFilePath(): string {
    const dir = path.join(os.homedir(), '.antigravity-swap');
    if (!fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {}
    }
    return path.join(dir, '.switch-event.json');
  }

  public getSwitchLockFilePath(): string {
    const dir = path.join(os.homedir(), '.antigravity-swap');
    if (!fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {}
    }
    return path.join(dir, '.switch-lock.json');
  }

  /**
   * Signals to other open IDE instances that a switch mutation + IDE verification
   * is currently in flight, preventing fast session polls from clobbering transitional IDE states.
   */
  public broadcastSwitchStarted(email: string): void {
    try {
      const lockFile = this.getSwitchLockFilePath();
      const payload = {
        email,
        pid: process.pid,
        timestamp: Date.now()
      };
      fs.writeFileSync(lockFile, JSON.stringify(payload), 'utf-8');
    } catch {}
  }

  /**
   * Clears the cross-window switch-in-progress lock if owned by the current process.
   */
  public clearSwitchInProgress(): void {
    try {
      const lockFile = this.getSwitchLockFilePath();
      if (!fs.existsSync(lockFile)) return;
      const raw = fs.readFileSync(lockFile, 'utf-8');
      const data = JSON.parse(raw);
      if (!data || data.pid === process.pid) {
        fs.unlinkSync(lockFile);
      }
    } catch {}
  }

  /**
   * Returns true if any IDE instance is currently executing a switch within windowMs.
   */
  public hasSwitchInProgress(windowMs = 15000): boolean {
    try {
      const lockFile = this.getSwitchLockFilePath();
      if (!fs.existsSync(lockFile)) return false;
      const raw = fs.readFileSync(lockFile, 'utf-8');
      const data = JSON.parse(raw);
      return Boolean(
        data &&
        typeof data === 'object' &&
        typeof data.timestamp === 'number' &&
        Date.now() - data.timestamp < windowMs
      );
    } catch {
      return false;
    }
  }

  /**
   * Broadcasts to other IDE windows/instances that an OAuth login completed.
   */
  public broadcastOAuthCompleted(email: string): void {
    try {
      const eventFile = this.getOAuthEventFilePath();
      const payload = {
        email,
        pid: process.pid,
        timestamp: Date.now()
      };
      fs.writeFileSync(eventFile, JSON.stringify(payload), 'utf-8');
    } catch (e) {
      console.warn('[DistributedSyncManager] Failed to broadcast OAuth event:', e);
    }
  }

  /**
   * Broadcasts to other IDE windows/instances that an active account switch completed.
   */
  public broadcastSwitchCompleted(email: string): void {
    try {
      const eventFile = this.getSwitchEventFilePath();
      const payload = {
        email,
        pid: process.pid,
        timestamp: Date.now()
      };
      fs.writeFileSync(eventFile, JSON.stringify(payload), 'utf-8');
      console.log(`[DistributedSyncManager] Broadcasted switch-event for ${email} to other IDE instances.`);
    } catch (e) {
      console.warn('[DistributedSyncManager] Failed to broadcast switch event:', e);
    }
  }

  /**
   * Checks if an external IDE instance recently completed an OAuth login.
   */
  public checkExternalOAuthEvent(): void {
    try {
      const eventFile = this.getOAuthEventFilePath();
      if (!fs.existsSync(eventFile)) return;
      const raw = fs.readFileSync(eventFile, 'utf-8');
      const data = JSON.parse(raw);
      if (data && typeof data === 'object' && data.timestamp && data.email) {
        if (data.pid !== process.pid && data.timestamp > this.lastProcessedOAuthTimestamp && Date.now() - data.timestamp < 15000) {
          this.lastProcessedOAuthTimestamp = data.timestamp;
          this.onExternalOAuthComplete({ email: data.email, timestamp: data.timestamp });
        }
      }
    } catch {}
  }

  /**
   * Returns true if any IDE instance broadcast a switch event within the given time window.
   */
  public hasRecentSwitchEvent(windowMs = 15000): boolean {
    try {
      const eventFile = this.getSwitchEventFilePath();
      if (!fs.existsSync(eventFile)) return false;
      const raw = fs.readFileSync(eventFile, 'utf-8');
      const data = JSON.parse(raw);
      return Boolean(
        data &&
        typeof data === 'object' &&
        typeof data.timestamp === 'number' &&
        Date.now() - data.timestamp < windowMs
      );
    } catch {
      return false;
    }
  }

  /**
   * Checks if an external IDE instance recently switched the active account.
   */
  public checkExternalSwitchEvent(): void {
    try {
      const eventFile = this.getSwitchEventFilePath();
      if (!fs.existsSync(eventFile)) return;
      const raw = fs.readFileSync(eventFile, 'utf-8');
      const data = JSON.parse(raw);
      if (data && typeof data === 'object' && data.timestamp && data.email) {
        if (data.pid !== process.pid && data.timestamp > this.lastProcessedSwitchTimestamp && Date.now() - data.timestamp < 15000) {
          this.lastProcessedSwitchTimestamp = data.timestamp;
          this.onExternalSwitchComplete({ email: data.email, timestamp: data.timestamp });
        }
      }
    } catch {}
  }

  public initFileWatcher(): vscode.Disposable {
    const filePath = this.getAccountsFilePath();
    let debounceTimer: NodeJS.Timeout | null = null;

    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      this.fileWatcher = fs.watch(dir, (_eventType, filename) => {
        if (filename && filename.includes('oauth-event')) {
          this.checkExternalOAuthEvent();
          return;
        }

        if (filename && filename.includes('switch-event')) {
          this.checkExternalSwitchEvent();
          return;
        }

        if (!filename || filename === 'accounts.json' || filename.includes('accounts')) {
          if (Date.now() - this.getLastLocalSaveTime() < 800) {
            // Ignored: change caused by our own local save
            return;
          }
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            console.log('[DistributedSyncManager] Detected external accounts.json change, triggering reload.');
            this.onExternalAccountsChanged();
          }, 150);
        }
      });
    } catch (e) {
      console.warn('[DistributedSyncManager] Could not initialize file watcher:', e);
    }

    const secretWatcher = this.secrets.onDidChange((e) => {
      if (e.key.startsWith('antigravitySwap.tokens.')) {
        if (Date.now() - this.getLastLocalSaveTime() < 800) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          this.onExternalAccountsChanged();
        }, 150);
      }
    });

    return {
      dispose: () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        this.stopLeaseKeepAlive();
        if (this.fileWatcher) {
          try { this.fileWatcher.close(); } catch {}
        }
        secretWatcher.dispose();
      }
    };
  }

  private leaseKeepAliveTimer?: NodeJS.Timeout;
  private static readonly LEASE_KEEP_ALIVE_INTERVAL_MS = 5000;
  private static readonly LOCK_TTL_MS = 15000;
  private static readonly MAX_LEASE_HOLD_MS = 90000;

  private getLeasePaths(): { dir: string; leaseFile: string } {
    const accountsPath = this.getAccountsFilePath();
    const dir = accountsPath ? path.dirname(accountsPath) : path.join(os.homedir(), '.antigravity-swap');
    return { dir, leaseFile: path.join(dir, '.refresh-lease.json') };
  }

  public getHeartbeatIntervalSeconds(): number {
    return EXTENSION_DEFAULTS.DEFAULT_HEARTBEAT_SECONDS;
  }

  /**
   * Starts an asynchronous 5-second keep-alive timer while holding the active refresh lease.
   * Periodically updates startedAt to signal to other IDE instances that this instance is actively alive,
   * auto-expiring at MAX_LEASE_HOLD_MS to prevent permanent deadlocks.
   */
  private startLeaseKeepAlive(): void {
    this.stopLeaseKeepAlive();
    this.leaseKeepAliveTimer = setInterval(() => {
      this.renewRefreshLeaseAsync().catch(() => {});
    }, DistributedSyncManager.LEASE_KEEP_ALIVE_INTERVAL_MS);
    if (this.leaseKeepAliveTimer.unref) {
      this.leaseKeepAliveTimer.unref();
    }
  }

  private stopLeaseKeepAlive(): void {
    if (this.leaseKeepAliveTimer) {
      clearInterval(this.leaseKeepAliveTimer);
      this.leaseKeepAliveTimer = undefined;
    }
  }

  /**
   * Non-blocking asynchronous lease heartbeat update.
   * Enforces MAX_LEASE_HOLD_MS cap and stops/releases if lease is no longer owned or held too long.
   */
  public async renewRefreshLeaseAsync(): Promise<void> {
    const { leaseFile } = this.getLeasePaths();
    try {
      const content = await fs.promises.readFile(leaseFile, 'utf-8').catch(() => null);
      if (!content) {
        this.stopLeaseKeepAlive();
        return;
      }
      const lease = JSON.parse(content);
      if (lease.status !== 'FETCHING' || lease.pid !== process.pid) {
        this.stopLeaseKeepAlive();
        return;
      }
      const now = Date.now();
      const acquiredAt = typeof lease.acquiredAt === 'number'
        ? lease.acquiredAt
        : (typeof lease.startedAt === 'number' ? lease.startedAt : now);
      if (now - acquiredAt > DistributedSyncManager.MAX_LEASE_HOLD_MS) {
        this.stopLeaseKeepAlive();
        await fs.promises.writeFile(
          leaseFile,
          JSON.stringify({ status: 'IDLE', lastCompletedAt: now, pid: process.pid }),
          'utf-8'
        );
        return;
      }
      await fs.promises.writeFile(
        leaseFile,
        JSON.stringify({ ...lease, acquiredAt, startedAt: now }),
        'utf-8'
      );
    } catch {}
  }

  /**
   * Attempts to acquire a distributed refresh lease across multiple IDE windows.
   * Prevents duplicate simultaneous API calls and self-recovers from dead PIDs, expired TTL, or MAX_LEASE_HOLD_MS caps.
   */
  public tryAcquireRefreshLease(force = false): boolean {
    const { dir, leaseFile } = this.getLeasePaths();
    const now = Date.now();
    const LOCK_TTL_MS = DistributedSyncManager.LOCK_TTL_MS;
    const MAX_HOLD_MS = DistributedSyncManager.MAX_LEASE_HOLD_MS;
    const heartbeatSec = this.getHeartbeatIntervalSeconds();
    const COOLDOWN_MS = Math.max(5000, (heartbeatSec * 1000) - 2000);

    if (!fs.existsSync(dir)) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    }

    if (force) {
      try {
        fs.writeFileSync(leaseFile, JSON.stringify({ status: 'FETCHING', acquiredAt: now, startedAt: now, pid: process.pid }), 'utf-8');
        this.startLeaseKeepAlive();
        return true;
      } catch {
        return true;
      }
    }

    try {
      if (fs.existsSync(leaseFile)) {
        const raw = fs.readFileSync(leaseFile, 'utf-8');
        const lease = JSON.parse(raw);
        const startedAt = typeof lease.startedAt === 'number' ? lease.startedAt : 0;
        const acquiredAt = typeof lease.acquiredAt === 'number' ? lease.acquiredAt : startedAt;
        const lastCompletedAt = typeof lease.lastCompletedAt === 'number' ? lease.lastCompletedAt : 0;

        if (lease.status === 'FETCHING') {
          const ownerAlive = typeof lease.pid === 'number' && isProcessAlive(lease.pid);
          const withinTtl = (now - startedAt) < LOCK_TTL_MS;
          const withinMaxHold = (now - acquiredAt) < MAX_HOLD_MS;
          if (ownerAlive && withinTtl && withinMaxHold) {
            return false;
          }
        }

        // Check if a refresh was recently completed within cooldown
        if ((now - lastCompletedAt) < COOLDOWN_MS) {
          return false;
        }
      }

      fs.writeFileSync(leaseFile, JSON.stringify({ status: 'FETCHING', acquiredAt: now, startedAt: now, pid: process.pid }), 'utf-8');
      this.startLeaseKeepAlive();
      return true;
    } catch {
      return true;
    }
  }

  /**
   * Synchronously extends the heartbeat timestamp ONLY if this PID currently holds an active FETCHING lease.
   * Never creates a new orphan FETCHING lease or keep-alive timer when IDLE or owned by another instance.
   */
  public renewRefreshLease(): void {
    const { leaseFile } = this.getLeasePaths();
    try {
      if (!fs.existsSync(leaseFile)) {
        this.stopLeaseKeepAlive();
        return;
      }
      const raw = fs.readFileSync(leaseFile, 'utf-8');
      const lease = JSON.parse(raw);
      if (lease.status !== 'FETCHING' || lease.pid !== process.pid) {
        this.stopLeaseKeepAlive();
        return;
      }
      const now = Date.now();
      const acquiredAt = typeof lease.acquiredAt === 'number'
        ? lease.acquiredAt
        : (typeof lease.startedAt === 'number' ? lease.startedAt : now);
      if (now - acquiredAt > DistributedSyncManager.MAX_LEASE_HOLD_MS) {
        this.releaseRefreshLease();
        return;
      }
      fs.writeFileSync(leaseFile, JSON.stringify({ ...lease, acquiredAt, startedAt: now }), 'utf-8');
    } catch {}
  }

  /**
   * Releases the distributed refresh lease after completing API quota fetches.
   */
  public releaseRefreshLease(): void {
    this.stopLeaseKeepAlive();
    const { dir, leaseFile } = this.getLeasePaths();
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      if (fs.existsSync(leaseFile)) {
        const raw = fs.readFileSync(leaseFile, 'utf-8');
        const lease = JSON.parse(raw);
        // Never overwrite another live PID's active FETCHING lock
        if (
          lease.status === 'FETCHING' &&
          typeof lease.pid === 'number' &&
          lease.pid !== process.pid &&
          isProcessAlive(lease.pid)
        ) {
          return;
        }
      }
      fs.writeFileSync(leaseFile, JSON.stringify({ status: 'IDLE', lastCompletedAt: Date.now(), pid: process.pid }), 'utf-8');
    } catch {}
  }
}
