import React, { useState, useRef, useEffect } from "react";
import { Account } from "../types";
import { AccountCard } from "./AccountCard";
import { getVsCodeApi } from "../vscode";
import { Button } from "./ui/button";
import { Card, CardContent } from "./ui/card";
import { Badge } from "./ui/badge";
import { ConfirmDialog } from "./ConfirmDialog";
import { Checkbox } from "./ui/checkbox";
import { toast } from "./ui/sonner";
import {
  Zap,
  Plus,
  Filter,
  CheckSquare,
  RotateCw,
  Trash2,
  X,
  ChevronsLeft,
  ChevronLeft,
  ChevronRight,
  ChevronsRight,
  ArrowUpDown,
  ChevronDown,
  Loader2,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "./ui/dropdown-menu";
import { cn } from "../lib/utils";
import {
  ACCOUNT_REFRESH_COOLDOWN_MS,
  OAUTH_COOLDOWN_MS,
} from "../constants";

interface AccountListProps {
  accounts: Account[];
  activeAccount: Account | null;
  ideSessionEmail?: string | null;
  selectedEmail: string | null;
  onSelectAccount: (email: string) => void;
  switchingEmail?: string | null;
  onSwitchAccount?: (email: string, force?: boolean) => void;
  isBackgroundRefreshing?: boolean;
}

export const AccountList: React.FC<AccountListProps> = ({
  accounts,
  activeAccount,
  ideSessionEmail,
  selectedEmail,
  onSelectAccount,
  switchingEmail,
  onSwitchAccount,
  isBackgroundRefreshing = false,
}) => {
  const [filterType, setFilterType] = useState<string>("all");
  const [sortMode, setSortMode] = useState<
    "tier" | "tier-asc" | "name-asc" | "name-desc"
  >("tier");
  const [pageSize, setPageSize] = useState<number>(10);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [isMultiSelectMode, setIsMultiSelectMode] = useState(false);
  const [checkedEmails, setCheckedEmails] = useState<Set<string>>(new Set());
  const [refreshingEmails, setRefreshingEmails] = useState<Set<string>>(
    new Set(),
  );
  const [isBulkRefreshing, setIsBulkRefreshing] = useState(false);

  // Dialog state
  const [deleteDialog, setDeleteDialog] = useState<{
    isOpen: boolean;
    emails: string[];
  }>({
    isOpen: false,
    emails: [],
  });

  const lastRefreshMap = useRef<Map<string, number>>(new Map());
  const vscode = getVsCodeApi();

  const prevActiveEmailRef = useRef<string | null>(activeAccount?.email || null);

  // When active account changes (e.g. switch completed), navigate to page 1 so the newly active card is visible at the top
  useEffect(() => {
    const curActive = activeAccount?.email || null;
    if (curActive && curActive !== prevActiveEmailRef.current) {
      prevActiveEmailRef.current = curActive;
      setCurrentPage(1);
    }
  }, [activeAccount?.email]);

  // Stop spinning refresh icon the exact millisecond the backend responds (via toast or stateUpdate)
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === "toast" || msg.type === "stateUpdate") {
        setRefreshingEmails(new Set());
        setIsBulkRefreshing(false);
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, []);

  // Also clear spinning state when accounts prop updates with new data from backend
  useEffect(() => {
    if (refreshingEmails.size > 0) {
      setRefreshingEmails(new Set());
      setIsBulkRefreshing(false);
    }
  }, [accounts]);

  const lastSignInRef = useRef<number>(0);
  const handleSignIn = () => {
    const now = Date.now();
    if (now - lastSignInRef.current < OAUTH_COOLDOWN_MS) {
      return;
    }
    lastSignInRef.current = now;
    vscode.postMessage({ command: "addOAuth" });
  };

  const getAccountCategory = (acc: Account): string => {
    const badge = (acc.tierBadge || "").toUpperCase();
    const type = (acc.accountType || "").toLowerCase();
    if (badge === "ENTERPRISE" || type.includes("enterprise"))
      return "enterprise";
    if (badge === "ULTRA" || type.includes("ultra")) return "ultra";
    if (badge === "AI PREMIUM" || type.includes("premium")) return "premium";
    if (badge === "PRO" || type.includes("pro")) return "pro";
    if (badge === "PLUS" || type.includes("plus")) return "plus";
    return "free";
  };

  const counts = {
    all: accounts.length,
    free: accounts.filter((a) => getAccountCategory(a) === "free").length,
    plus: accounts.filter((a) => getAccountCategory(a) === "plus").length,
    pro: accounts.filter((a) => getAccountCategory(a) === "pro").length,
    ultra: accounts.filter((a) => getAccountCategory(a) === "ultra").length,
    premium: accounts.filter((a) => getAccountCategory(a) === "premium").length,
    enterprise: accounts.filter((a) => getAccountCategory(a) === "enterprise")
      .length,
  };

  const filterBadges = [
    {
      id: "all",
      label: "All",
      count: counts.all,
      activeClass: "bg-primary text-primary-foreground border-primary",
    },
    {
      id: "free",
      label: "Free",
      count: counts.free,
      activeClass:
        "bg-slate-700 text-slate-100 border-slate-500 dark:bg-slate-700 dark:text-slate-100",
    },
    {
      id: "plus",
      label: "Plus",
      count: counts.plus,
      activeClass: "bg-sky-600/90 text-white border-sky-400",
    },
    {
      id: "pro",
      label: "Pro",
      count: counts.pro,
      activeClass: "bg-purple-600/90 text-white border-purple-400",
    },
    {
      id: "ultra",
      label: "Ultra",
      count: counts.ultra,
      activeClass: "bg-fuchsia-600/90 text-white border-fuchsia-400",
    },
    {
      id: "premium",
      label: "AI Premium",
      count: counts.premium,
      activeClass: "bg-sky-600/90 text-white border-sky-400",
    },
    {
      id: "enterprise",
      label: "Enterprise",
      count: counts.enterprise,
      activeClass: "bg-emerald-600/90 text-white border-emerald-400",
    },
  ].filter(
    (b) =>
      b.id === "all" ||
      b.id === "free" ||
      b.id === "pro" ||
      b.id === "ultra" ||
      b.count > 0,
  );

  const getTierRank = (acc: Account): number => {
    const badge = (acc.tierBadge || "").toUpperCase();
    const type = (acc.accountType || "").toLowerCase();
    if (badge === "ENTERPRISE" || type.includes("enterprise")) return 1;
    if (badge === "ULTRA" || type.includes("ultra")) return 2;
    if (badge === "AI PREMIUM" || type.includes("premium")) return 3;
    if (badge === "PRO" || type.includes("pro")) return 4;
    if (badge === "PLUS" || type.includes("plus")) return 5;
    return 6; // Free
  };

  const isAccActive = (acc: Account): boolean => {
    return acc.isActive || (!!activeAccount && activeAccount.email === acc.email);
  };

  const isAccIdeSession = (acc: Account): boolean => {
    return (
      !activeAccount &&
      !isAccActive(acc) &&
      Boolean(ideSessionEmail && acc.email.toLowerCase() === ideSessionEmail.toLowerCase())
    );
  };

  const filteredAccounts = accounts.filter((acc) => {
    if (filterType === "all") return true;
    return getAccountCategory(acc) === filterType;
  });

  const sortedAccounts = [...filteredAccounts].sort((a, b) => {
    // Automatically sort active account (or detected IDE session when unlinked) to the very top
    const aActive = isAccActive(a);
    const bActive = isAccActive(b);
    if (aActive && !bActive) return -1;
    if (!aActive && bActive) return 1;

    const aIde = isAccIdeSession(a);
    const bIde = isAccIdeSession(b);
    if (aIde && !bIde) return -1;
    if (!aIde && bIde) return 1;

    if (sortMode === "name-asc") {
      const nameA = a.name || a.email;
      const nameB = b.name || b.email;
      return nameA.localeCompare(nameB, undefined, {
        sensitivity: "base",
        numeric: true,
      });
    }
    if (sortMode === "name-desc") {
      const nameA = a.name || a.email;
      const nameB = b.name || b.email;
      return nameB.localeCompare(nameA, undefined, {
        sensitivity: "base",
        numeric: true,
      });
    }

    if (sortMode === "tier-asc") {
      // Free first, then Pro, then Ultra/Enterprise
      const rankA = getTierRank(a);
      const rankB = getTierRank(b);
      if (rankA !== rankB) {
        return rankB - rankA;
      }
      const nameA = a.name || a.email;
      const nameB = b.name || b.email;
      return nameA.localeCompare(nameB, undefined, {
        sensitivity: "base",
        numeric: true,
      });
    }

    // Default 'tier' (tier-desc): Ultra/Enterprise first, then Pro, then Free.
    // Within the same tier, always sort alphabetically by name (A-Z)
    const rankA = getTierRank(a);
    const rankB = getTierRank(b);
    if (rankA !== rankB) {
      return rankA - rankB;
    }
    const nameA = a.name || a.email;
    const nameB = b.name || b.email;
    return nameA.localeCompare(nameB, undefined, {
      sensitivity: "base",
      numeric: true,
    });
  });

  const handleFilterChange = (newFilter: string) => {
    setFilterType(newFilter);
    setCurrentPage(1);
  };

  const totalPages = Math.max(1, Math.ceil(sortedAccounts.length / pageSize));
  const validCurrentPage = Math.min(Math.max(1, currentPage), totalPages);
  const startIndex = (validCurrentPage - 1) * pageSize;
  const endIndex = Math.min(startIndex + pageSize, sortedAccounts.length);
  const pagedAccounts = sortedAccounts.slice(startIndex, endIndex);



  // Toggle multi-select mode
  const toggleMultiSelectMode = () => {
    setIsMultiSelectMode((prev) => {
      if (prev) {
        setCheckedEmails(new Set());
      }
      return !prev;
    });
  };

  // Toggle check for a single account
  const handleToggleCheck = (email: string) => {
    setCheckedEmails((prev) => {
      const next = new Set(prev);
      if (next.has(email)) {
        next.delete(email);
      } else {
        next.add(email);
      }
      return next;
    });
  };

  // Select all or deselect all
  const handleToggleSelectAll = () => {
    const allFilteredEmails = sortedAccounts.map((a) => a.email);
    const areAllSelected = allFilteredEmails.every((email) =>
      checkedEmails.has(email),
    );

    if (areAllSelected) {
      setCheckedEmails((prev) => {
        const next = new Set(prev);
        for (const email of allFilteredEmails) {
          next.delete(email);
        }
        return next;
      });
    } else {
      setCheckedEmails((prev) => {
        const next = new Set(prev);
        for (const email of allFilteredEmails) {
          next.add(email);
        }
        return next;
      });
    }
  };

  // Single Account Refresh with Anti-spam Cooldown
  const handleRefreshAccount = (email: string) => {
    const now = Date.now();
    const last = lastRefreshMap.current.get(email) || 0;
    const elapsed = now - last;

    if (elapsed < ACCOUNT_REFRESH_COOLDOWN_MS) {
      const remainingSec = Math.ceil(
        (ACCOUNT_REFRESH_COOLDOWN_MS - elapsed) / 1000,
      );
      toast.warning(
        `Please wait ${remainingSec}s before refreshing ${email} again to avoid rate limits.`,
      );
      return;
    }

    lastRefreshMap.current.set(email, now);
    setRefreshingEmails((prev) => new Set(prev).add(email));

    vscode.postMessage({ command: "refreshAccount", email });
    toast.info(`Refreshing quota for ${email}...`);

    // Safety fallback timeout only in case network/extension never responded
    setTimeout(() => {
      setRefreshingEmails((prev) => {
        if (!prev.has(email)) return prev;
        const next = new Set(prev);
        next.delete(email);
        return next;
      });
    }, 4000);
  };

  // Bulk Refresh with Cooldown check
  const handleBulkRefresh = () => {
    if (checkedEmails.size === 0) return;

    const emailsToRefresh = Array.from(checkedEmails);
    const now = Date.now();
    const emailsReady: string[] = [];
    let minRemaining: number = ACCOUNT_REFRESH_COOLDOWN_MS;

    for (const email of emailsToRefresh) {
      const last = lastRefreshMap.current.get(email) || 0;
      const elapsed = now - last;
      if (elapsed >= ACCOUNT_REFRESH_COOLDOWN_MS) {
        emailsReady.push(email);
        lastRefreshMap.current.set(email, now);
      } else {
        const rem = ACCOUNT_REFRESH_COOLDOWN_MS - elapsed;
        if (rem < minRemaining) minRemaining = rem;
      }
    }

    if (emailsReady.length === 0) {
      const remSec = Math.ceil(minRemaining / 1000);
      toast.warning(
        `Please wait ${remSec}s before refreshing selected accounts again to avoid rate limits.`,
      );
      return;
    }

    setIsBulkRefreshing(true);
    setRefreshingEmails((prev) => {
      const next = new Set(prev);
      for (const email of emailsReady) {
        next.add(email);
      }
      return next;
    });

    vscode.postMessage({
      command: "refreshMultipleAccounts",
      emails: emailsReady,
    });
    toast.info(`Refreshing ${emailsReady.length} account(s)...`);

    setTimeout(() => {
      setIsBulkRefreshing(false);
      setRefreshingEmails((prev) => {
        const next = new Set(prev);
        for (const email of emailsReady) {
          next.delete(email);
        }
        return next;
      });
    }, 2500);
  };

  // Single Delete Request -> Open Confirmation Dialog
  const handleDeleteSingleRequest = (email: string) => {
    setDeleteDialog({
      isOpen: true,
      emails: [email],
    });
  };

  // Bulk Delete Request -> Open Confirmation Dialog
  const handleBulkDeleteRequest = () => {
    if (checkedEmails.size === 0) return;
    setDeleteDialog({
      isOpen: true,
      emails: Array.from(checkedEmails),
    });
  };

  // Execute Confirmed Delete
  const handleConfirmDelete = () => {
    const { emails } = deleteDialog;
    if (emails.length === 1) {
      vscode.postMessage({
        command: "removeAccount",
        email: emails[0],
        confirmed: true,
      });
      toast.success(`Removed account ${emails[0]}`);
    } else if (emails.length > 1) {
      vscode.postMessage({ command: "removeMultipleAccounts", emails });
      toast.success(`Successfully removed ${emails.length} accounts`);
    }

    // Clean up checked emails
    setCheckedEmails((prev) => {
      const next = new Set(prev);
      for (const email of emails) {
        next.delete(email);
      }
      return next;
    });

    setDeleteDialog({ isOpen: false, emails: [] });
  };

  const areAllFilteredSelected =
    filteredAccounts.length > 0 &&
    filteredAccounts.every((acc) => checkedEmails.has(acc.email));

  return (
    <div className="flex flex-col gap-2 mb-3">
      {/* Delete Confirmation Modal Dialog */}
      <ConfirmDialog
        isOpen={deleteDialog.isOpen}
        title={
          deleteDialog.emails.length > 1
            ? "Confirm Bulk Account Removal"
            : "Confirm Account Removal"
        }
        description={
          deleteDialog.emails.length > 1
            ? `Are you sure you want to remove ${deleteDialog.emails.length} selected accounts? Stored tokens will be deleted and this action cannot be undone.`
            : `Are you sure you want to remove account ${deleteDialog.emails[0]}? This action cannot be undone.`
        }
        items={deleteDialog.emails}
        confirmText={
          deleteDialog.emails.length > 1
            ? `Remove ${deleteDialog.emails.length} Accounts`
            : "Remove Account"
        }
        cancelText="Cancel"
        isDestructive={true}
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteDialog({ isOpen: false, emails: [] })}
      />

      {/* Section Header */}
      <div className="flex flex-nowrap items-center justify-between gap-2 min-w-0 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
        <div className="flex items-center gap-1.5 min-w-0 shrink overflow-hidden">
          <span className="shrink-0 whitespace-nowrap">Accounts & Fast Switch</span>
          <span className="shrink-0 whitespace-nowrap text-[10px] font-semibold text-foreground/80 normal-case">
            ({accounts.length} {accounts.length === 1 ? "account" : "accounts"})
          </span>
          {isBackgroundRefreshing && (
            <span
              className="inline-flex items-center gap-1 text-[10px] font-medium text-muted-foreground normal-case ml-1.5 select-none min-w-0 shrink overflow-hidden"
              title="Updating quotas across accounts..."
            >
              <Loader2 className="w-3 h-3 animate-spin shrink-0" />
              <span className="min-w-0 truncate">syncing</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {accounts.length > 0 && (
            <Button
              onClick={toggleMultiSelectMode}
              size="xs"
              variant={isMultiSelectMode ? "default" : "outline"}
              title={
                isMultiSelectMode
                  ? "Exit selection mode"
                  : "Select multiple accounts for bulk actions"
              }
              className="gap-1 text-[10px] shrink-0 whitespace-nowrap"
            >
              <CheckSquare className="w-3 h-3 shrink-0" />
              <span>{isMultiSelectMode ? "Done" : "Select"}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Multi-Select Floating / Sticky Action Toolbar */}
      {isMultiSelectMode && accounts.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/40 bg-primary/10 p-2 text-xs shadow-md animate-in fade-in slide-in-from-top-1">
          <div className="flex items-center gap-2">
            <div
              onClick={handleToggleSelectAll}
              className="flex items-center gap-1.5 text-xs font-semibold text-foreground hover:text-primary transition-colors cursor-pointer select-none"
            >
              <Checkbox
                checked={areAllFilteredSelected}
                onCheckedChange={handleToggleSelectAll}
                aria-label={
                  areAllFilteredSelected ? "Deselect All" : "Select All"
                }
                className="bg-card shadow-xs"
              />
              <span>
                {areAllFilteredSelected ? "Deselect All" : "Select All"}
              </span>
            </div>
            <Badge
              variant="secondary"
              className="font-mono text-[10px] px-1.5 py-0 bg-card"
            >
              Selected:{" "}
              <span className="font-bold text-primary ml-1">
                {checkedEmails.size}
              </span>
              /{accounts.length}
            </Badge>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              onClick={handleBulkRefresh}
              disabled={checkedEmails.size === 0 || isBulkRefreshing}
              size="xs"
              variant="outline"
              title="Refresh quota for selected accounts"
              className="gap-1 bg-card hover:bg-accent"
            >
              <RotateCw
                className={cn(
                  "w-3 h-3",
                  isBulkRefreshing && "animate-spin text-primary",
                )}
              />
              <span>Refresh ({checkedEmails.size})</span>
            </Button>

            <Button
              onClick={handleBulkDeleteRequest}
              disabled={checkedEmails.size === 0}
              size="xs"
              variant="destructive"
              title="Remove selected accounts"
              className="gap-1"
            >
              <Trash2 className="w-3 h-3" />
              <span>Delete ({checkedEmails.size})</span>
            </Button>

            <Button
              onClick={() => {
                setIsMultiSelectMode(false);
                setCheckedEmails(new Set());
              }}
              size="iconXs"
              variant="ghost"
              title="Close selection mode"
            >
              <X className="w-3.5 h-3.5" />
            </Button>
          </div>
        </div>
      )}

      {/* Fast Type Filter Badges & Sort Selector Bar */}
      {accounts.length > 0 && !isMultiSelectMode && (
        <div className="flex flex-nowrap items-center justify-between gap-1.5 py-1 w-full min-w-0">
          {/* Wide Screen: Full Pill Badges */}
          <div className="hidden min-[480px]:flex items-center gap-1.5 min-w-0 shrink overflow-hidden">
            <div className="flex items-center gap-1 text-[10px] text-muted-foreground mr-0.5 shrink-0 whitespace-nowrap">
              <Filter className="w-3 h-3 shrink-0" />
              <span>Filter:</span>
            </div>
            {filterBadges.map((badge) => {
              const isSelected = filterType === badge.id;
              return (
                <Button
                  key={badge.id}
                  type="button"
                  size="sm"
                  variant={isSelected ? "default" : "ghost"}
                  onClick={() => handleFilterChange(badge.id)}
                  className={cn(
                    "h-6 gap-1.5 px-2 py-0.5 rounded-md text-[10px] font-semibold transition-all cursor-pointer border shadow-xs select-none shrink-0 whitespace-nowrap",
                    isSelected
                      ? `${badge.activeClass} shadow-sm ring-1 ring-white/20`
                      : "bg-card/70 text-muted-foreground border-border/70 hover:text-foreground hover:bg-accent/50",
                  )}
                  title={`Show ${badge.label} accounts (${badge.count})`}
                >
                  <span>{badge.label}</span>
                  <span
                    className={cn(
                      "text-[9px] px-1 py-0 rounded font-mono font-bold",
                      isSelected
                        ? "bg-black/25 text-white dark:bg-white/20"
                        : "bg-muted/70 text-muted-foreground",
                    )}
                  >
                    {badge.count}
                  </span>
                </Button>
              );
            })}
          </div>

          {/* Small Screen: Compact Filter Dropdown Menu */}
          <div className="flex min-[480px]:hidden items-center shrink-0">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 gap-1.5 px-2 py-1 rounded-md text-[10px] font-semibold border border-border/80 bg-card/80 hover:bg-accent/60 transition-colors shadow-2xs cursor-pointer select-none shrink-0 whitespace-nowrap"
                  title="Filter accounts by tier"
                >
                  <Filter className="w-3 h-3 text-muted-foreground shrink-0" />
                  <span className="text-muted-foreground font-normal shrink-0">
                    Filter:
                  </span>
                  <span className="font-bold text-foreground shrink-0">
                    {filterBadges.find((b) => b.id === filterType)?.label ||
                      "All"}
                  </span>
                  <span className="text-[9px] px-1 rounded font-mono font-bold bg-muted text-muted-foreground shrink-0">
                    {filterBadges.find((b) => b.id === filterType)?.count ??
                      counts.all}
                  </span>
                  <ChevronDown className="w-3 h-3 text-muted-foreground/70 shrink-0" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="min-w-35">
                <DropdownMenuLabel className="text-[10px] text-muted-foreground py-1 px-2 font-medium">
                  Filter by Tier
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                {filterBadges.map((badge) => {
                  const isSelected = filterType === badge.id;
                  return (
                    <DropdownMenuItem
                      key={badge.id}
                      onClick={() => handleFilterChange(badge.id)}
                      className={cn(
                        "flex items-center justify-between text-xs py-1.5 px-2 cursor-pointer font-medium rounded-sm",
                        isSelected
                          ? "bg-primary text-primary-foreground font-bold focus:bg-primary/90 focus:text-primary-foreground"
                          : "text-foreground hover:bg-accent",
                      )}
                    >
                      <span>{badge.label}</span>
                      <span
                        className={cn(
                          "text-[10px] font-mono font-bold px-1.5 py-0.2 rounded",
                          isSelected
                            ? "bg-primary-foreground/20 text-primary-foreground"
                            : "bg-muted text-muted-foreground",
                        )}
                      >
                        {badge.count}
                      </span>
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          {/* Sort Selector Dropdown using Shadcn DropdownMenu */}
          <div className="flex items-center shrink-0 ml-auto whitespace-nowrap">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 gap-1.5 px-2 py-1 rounded-md text-[10px] font-semibold border border-border/80 bg-card/80 hover:bg-accent/60 transition-colors shadow-2xs cursor-pointer select-none shrink-0 whitespace-nowrap"
                  title="Sort accounts"
                >
                  <ArrowUpDown className="w-3 h-3 text-muted-foreground shrink-0" />
                  <span className="text-muted-foreground font-normal shrink-0">
                    Sort:
                  </span>
                  <span className="font-bold text-foreground shrink-0">
                    {sortMode === "tier"
                      ? "Tier (↓)"
                      : sortMode === "tier-asc"
                        ? "Tier (↑)"
                        : sortMode === "name-asc"
                          ? "Name (A→Z)"
                          : "Name (Z→A)"}
                  </span>
                  <ChevronDown className="w-3 h-3 text-muted-foreground/70 shrink-0" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-42.5">
                <DropdownMenuLabel className="text-[10px] text-muted-foreground py-1 px-2 font-medium">
                  Sort Order
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={() => {
                    setSortMode("tier");
                    setCurrentPage(1);
                  }}
                  className={cn(
                    "text-xs py-1.5 px-2 cursor-pointer font-medium rounded-sm",
                    sortMode === "tier"
                      ? "bg-primary text-primary-foreground font-bold focus:bg-primary/90 focus:text-primary-foreground"
                      : "text-foreground hover:bg-accent",
                  )}
                >
                  Tier (Ultra → Pro → Free)
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    setSortMode("tier-asc");
                    setCurrentPage(1);
                  }}
                  className={cn(
                    "text-xs py-1.5 px-2 cursor-pointer font-medium rounded-sm",
                    sortMode === "tier-asc"
                      ? "bg-primary text-primary-foreground font-bold focus:bg-primary/90 focus:text-primary-foreground"
                      : "text-foreground hover:bg-accent",
                  )}
                >
                  Tier (Free → Pro → Ultra)
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    setSortMode("name-asc");
                    setCurrentPage(1);
                  }}
                  className={cn(
                    "text-xs py-1.5 px-2 cursor-pointer font-medium rounded-sm",
                    sortMode === "name-asc"
                      ? "bg-primary text-primary-foreground font-bold focus:bg-primary/90 focus:text-primary-foreground"
                      : "text-foreground hover:bg-accent",
                  )}
                >
                  Name (A → Z)
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    setSortMode("name-desc");
                    setCurrentPage(1);
                  }}
                  className={cn(
                    "text-xs py-1.5 px-2 cursor-pointer font-medium rounded-sm",
                    sortMode === "name-desc"
                      ? "bg-primary text-primary-foreground font-bold focus:bg-primary/90 focus:text-primary-foreground"
                      : "text-foreground hover:bg-accent",
                  )}
                >
                  Name (Z → A)
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      )}

      {/* Account Grid or Empty State */}
      {accounts.length === 0 ? (
        <Card className="border-dashed bg-card/40">
          <CardContent className="flex flex-col items-center justify-center p-6 text-center">
            <Zap className="w-8 h-8 text-primary mb-2" />
            <div className="text-xs text-foreground font-medium mb-3">
              No accounts connected. Sign in with Google to add an account!
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {/* Google Sign In Button */}
              <Button
                onClick={handleSignIn}
                size="sm"
                variant="default"
                title="Add account via Google OAuth sign in"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Google Sign In</span>
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : filteredAccounts.length === 0 ? (
        <Card className="border-dashed bg-card/30">
          <CardContent className="flex flex-col items-center justify-center p-4 text-center">
            <div className="text-xs text-muted-foreground mb-2">
              No{" "}
              <span className="font-semibold text-foreground uppercase">
                {filterType}
              </span>{" "}
              accounts found.
            </div>
            <Button
              onClick={() => handleFilterChange("all")}
              size="xs"
              variant="outline"
            >
              Show All Accounts ({accounts.length})
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-[repeat(auto-fill,minmax(185px,1fr))] gap-2">
            {pagedAccounts.map((acc) => (
              <AccountCard
                key={acc.email}
                account={acc}
                isActive={!!activeAccount && activeAccount.email === acc.email}
                isIdeSession={isAccIdeSession(acc)}
                isSelected={selectedEmail === acc.email}
                isMultiSelectMode={isMultiSelectMode}
                isChecked={checkedEmails.has(acc.email)}
                isRefreshing={refreshingEmails.has(acc.email)}
                isSwitching={switchingEmail === acc.email}
                isAnySwitching={Boolean(switchingEmail)}
                onSelect={onSelectAccount}
                onSwitch={onSwitchAccount}
                onToggleCheck={handleToggleCheck}
                onRefreshRequest={handleRefreshAccount}
                onDeleteRequest={handleDeleteSingleRequest}
              />
            ))}
          </div>

          {/* Pagination Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/40 mt-1 select-none">
            {/* Left side: Range counter & Items per page */}
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
              <span>
                Showing{" "}
                <span className="font-semibold text-foreground">
                  {sortedAccounts.length === 0 ? 0 : startIndex + 1}–{endIndex}
                </span>{" "}
                of{" "}
                <span className="font-semibold text-foreground">
                  {sortedAccounts.length}
                </span>
              </span>
              <div className="flex items-center gap-1.5 ml-1 border-l border-border/60 pl-2">
                <span className="text-[10px]">Per page:</span>
                <select
                  value={pageSize}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value));
                    setCurrentPage(1);
                  }}
                  className="h-6 rounded border border-border bg-card px-1.5 text-[11px] font-medium text-foreground focus:outline-none focus:ring-1 focus:ring-primary cursor-pointer"
                  title="Select accounts per page"
                >
                  <option value={5}>5</option>
                  <option value={10}>10</option>
                  <option value={20}>20</option>
                  <option value={50}>50</option>
                </select>
              </div>
            </div>

            {/* Bottom Right: Page Status & Navigation Buttons */}
            <div className="flex items-center gap-2 ml-auto">
              <span className="text-[11px] text-muted-foreground">
                Page{" "}
                <span className="font-semibold text-foreground">
                  {validCurrentPage}
                </span>{" "}
                /{" "}
                <span className="font-semibold text-foreground">
                  {totalPages}
                </span>
              </span>
              <div className="flex items-center gap-0.5">
                <Button
                  size="iconXs"
                  variant="outline"
                  onClick={() => setCurrentPage(1)}
                  disabled={validCurrentPage <= 1}
                  title="Jump to first page"
                  className="h-6 w-6"
                >
                  <ChevronsLeft className="w-3.5 h-3.5" />
                </Button>
                <Button
                  size="iconXs"
                  variant="outline"
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  disabled={validCurrentPage <= 1}
                  title="Previous page"
                  className="h-6 w-6"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </Button>
                <Button
                  size="iconXs"
                  variant="outline"
                  onClick={() =>
                    setCurrentPage((p) => Math.min(totalPages, p + 1))
                  }
                  disabled={validCurrentPage >= totalPages}
                  title="Next page"
                  className="h-6 w-6"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </Button>
                <Button
                  size="iconXs"
                  variant="outline"
                  onClick={() => setCurrentPage(totalPages)}
                  disabled={validCurrentPage >= totalPages}
                  title="Jump to last page"
                  className="h-6 w-6"
                >
                  <ChevronsRight className="w-3.5 h-3.5" />
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
