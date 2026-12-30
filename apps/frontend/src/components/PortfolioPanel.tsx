import {
  type CSSProperties,
  type FormEvent,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import modyLogoBg from "../assets/mody-logo-bg.png";
import {
  getApiErrorMessage,
  getHistory,
  getWalletTransfers,
} from "../lib/api";
import {
  COLLATERAL_PER_SHARE_PAIR,
  formatAddress,
  formatCents,
  formatDateTime,
  formatPriceCents,
  formatShares,
  formatTokens,
} from "../lib/format";
import type {
  CancelOrderPayload,
  Market,
  MarketOrderbookResponse,
  OrderbookSummary,
  OrderHistoryItem,
  OrderStatus,
  OrderType,
  Position,
  PositionType,
  TransferDirection,
  TransferStatus,
  UserProfile,
  WalletAddPayload,
  WalletSendPayload,
  WalletTransfer as WalletTransferRecord,
} from "../types/market";
import {
  DropdownSelect,
  type DropdownSelectOption,
} from "./DropdownSelect";
import {
  type WalletActionResult,
  WalletTransfer,
  type WalletTransferTab,
} from "./WalletTransfer";

interface UserWindowProps {
  isConnected: boolean;
  address: string | null;
  profile: UserProfile | null;
  positions: Position[];
  markets: Market[];
  selectedMarketId: string;
  orderbook: MarketOrderbookResponse | null;
  orderbookLoading: boolean;
  redeemingMarketId: string | null;
  lockedMarkets?: ReadonlyMap<string, string>;
  historyRefreshKey: number;
  disconnecting: boolean;
  initialWalletTab?: WalletTransferTab;
  suggestedAmountCents?: number | null;
  walletTransferKey?: number;
  getAccessToken: () => Promise<string | null>;
  onSelectMarket: (marketId: string) => void;
  onRefreshOrderbook: () => Promise<void> | void;
  onUpdateUsername: (username: string | null) => Promise<UserProfile>;
  onAddUsdt: (payload: WalletAddPayload) => Promise<WalletActionResult>;
  onSendUsdt: (payload: WalletSendPayload) => Promise<WalletActionResult>;
  onRefundPendingWithdraw: (transferId: string) => Promise<void>;
  onCancelOrder: (payload: CancelOrderPayload) => Promise<void>;
  onRedeemShares: (marketId: string) => Promise<void>;
  onOpenMarket: (marketId: string) => void;
  onConnect: () => void;
  onDisconnect: () => void;
  onRefreshAccount: () => Promise<void>;
}

interface HistoryFetchState {
  key: string;
  orders: OrderHistoryItem[];
  error: string | null;
}

interface WalletTransfersFetchState {
  key: string;
  transfers: WalletTransferRecord[];
  error: string | null;
}

const HISTORY_PAGE_SIZE = 25;
const TRANSFERS_PAGE_SIZE = 20;
const MAX_COMPACT_OB_LEVELS = 5;
const MAX_USERNAME_LENGTH = 32;
const EMPTY_LOCKED_MARKETS: ReadonlyMap<string, string> = new Map();

const ORDER_TYPES: ReadonlyArray<OrderType> = ["Buy", "Sell", "Split", "Merge"];
const ORDER_STATUSES: ReadonlyArray<OrderStatus> = [
  "Open",
  "Partial",
  "Filled",
  "Cancelled",
];

const ORDER_TYPE_OPTIONS: ReadonlyArray<DropdownSelectOption<"" | OrderType>> = [
  { value: "", label: "All Types" },
  ...ORDER_TYPES.map((type) => ({ value: type, label: type })),
];

const ORDER_STATUS_OPTIONS: ReadonlyArray<
  DropdownSelectOption<"" | OrderStatus>
> = [
  { value: "", label: "All Statuses" },
  ...ORDER_STATUSES.map((status) => ({ value: status, label: status })),
];

const TRANSFER_DIRECTION_OPTIONS: ReadonlyArray<
  DropdownSelectOption<"" | TransferDirection>
> = [
  { value: "", label: "All Transfers" },
  { value: "DepositFromWallet", label: "Added USDT" },
  { value: "WithdrawToWallet", label: "Sent USDT" },
];

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function getStatusBadgeClass(status: OrderStatus): string {
  if (status === "Open") return "pm-badge pm-badge--open";
  if (status === "Partial") return "pm-badge pm-badge--partial";
  if (status === "Filled") return "pm-badge pm-badge--yes";
  return "pm-badge pm-badge--cancelled";
}

function getTransferBadgeClass(direction: TransferDirection): string {
  return direction === "DepositFromWallet"
    ? "pm-badge pm-badge--yes"
    : "pm-badge pm-badge--partial";
}

function getTransferStatusBadgeClass(status?: TransferStatus): string {
  if (status === "Pending") return "pm-badge pm-badge--partial";
  if (status === "Refunded") return "pm-badge pm-badge--cancelled";
  return "pm-badge pm-badge--yes";
}

interface CompactOutcomeBookProps {
  side: PositionType;
  book: OrderbookSummary;
  isResolved: boolean;
  isLocked?: boolean;
}

const CompactOutcomeBook = memo(function CompactOutcomeBook({
  side,
  book,
  isResolved,
  isLocked = false,
}: CompactOutcomeBookProps) {
  const { bidCount, askCount, topBids, topAsks, maxQty, spread } = useMemo(() => {
    const bids = [...book.bids].sort((a, b) => b.price - a.price);
    const asks = [...book.asks].sort((a, b) => a.price - b.price);
    const visibleBids = bids.slice(0, MAX_COMPACT_OB_LEVELS);
    const visibleAsks = asks.slice(0, MAX_COMPACT_OB_LEVELS);
    let highestQty = 1;
    for (const level of visibleBids) {
      if (level.qty > highestQty) highestQty = level.qty;
    }
    for (const level of visibleAsks) {
      if (level.qty > highestQty) highestQty = level.qty;
    }
    const computedSpread =
      book.bestBid !== null && book.bestAsk !== null
        ? book.bestAsk - book.bestBid
        : null;
    return {
      bidCount: bids.length,
      askCount: asks.length,
      topBids: visibleBids,
      topAsks: visibleAsks,
      maxQty: highestQty,
      spread: computedSpread,
    };
  }, [book]);

  return (
    <div
      className={`pm-card pm-orderbook${isLocked ? " pm-orderbook--locked" : ""}`}
      style={{ minWidth: 0 }}
    >
      <div className="pm-ob-header" style={{ flexWrap: "wrap", gap: 6 }}>
        <div className="pm-row" style={{ gap: 6 }}>
          <span
            className={`pm-badge ${
              side === "Yes" ? "pm-badge--yes" : "pm-badge--no"
            }`}
          >
            {side}
          </span>
          <h3 className="pm-card-title">{side} Book</h3>
        </div>

        <div
          className="pm-row text-xs text-secondary tabular-nums"
          style={{ gap: 6, flexWrap: "wrap" }}
        >
          <span>
            Bid{" "}
            <strong className="text-ink">
              {formatPriceCents(book.bestBid)}
            </strong>
          </span>
          <span>·</span>
          <span>
            Ask{" "}
            <strong className="text-ink">
              {formatPriceCents(book.bestAsk)}
            </strong>
          </span>
          <span>·</span>
          <span>
            Spread{" "}
            <strong className="text-ink">
              {spread !== null ? `${spread}¢` : "—"}
            </strong>
          </span>
        </div>
      </div>

      <div className="pm-ob-spread">
        <span>
          {isResolved
            ? "Settled"
            : isLocked
              ? "Orderbook locked"
              : `Top ${MAX_COMPACT_OB_LEVELS} levels`}
        </span>
        <span>
          {bidCount} bids · {askCount} asks
        </span>
      </div>

      <div className="pm-ob-side">
        <div className="pm-ob-columns">
          <span>Bid Price</span>
          <span>Shares</span>
          <span>Orders</span>
        </div>
        <div className="pm-ob-list">
          {topBids.length === 0 ? (
            <div className="pm-ob-empty">No resting bids</div>
          ) : (
            topBids.map((level) => {
              const depthPct = Math.max(
                6,
                Math.min(100, Math.round((level.qty / maxQty) * 100)),
              );
              return (
                <div
                  key={`bid-${level.price}`}
                  className="pm-ob-row pm-ob-row--bid"
                >
                  <span
                    className="pm-ob-depth"
                    style={{ "--depth-pct": `${depthPct}%` } as CSSProperties}
                  />
                  <span className="pm-ob-price">
                    {formatPriceCents(level.price)}
                  </span>
                  <span className="pm-ob-qty">{formatShares(level.qty)}</span>
                  <span className="pm-ob-count">{level.orderCount}</span>
                </div>
              );
            })
          )}
        </div>
      </div>

      <div
        className="pm-ob-side"
        style={{ borderTop: "1px solid var(--border)" }}
      >
        <div className="pm-ob-columns">
          <span>Ask Price</span>
          <span>Shares</span>
          <span>Orders</span>
        </div>
        <div className="pm-ob-list">
          {topAsks.length === 0 ? (
            <div className="pm-ob-empty">No resting asks</div>
          ) : (
            topAsks.map((level) => {
              const depthPct = Math.max(
                6,
                Math.min(100, Math.round((level.qty / maxQty) * 100)),
              );
              return (
                <div
                  key={`ask-${level.price}`}
                  className="pm-ob-row pm-ob-row--ask"
                >
                  <span
                    className="pm-ob-depth"
                    style={{ "--depth-pct": `${depthPct}%` } as CSSProperties}
                  />
                  <span className="pm-ob-price">
                    {formatPriceCents(level.price)}
                  </span>
                  <span className="pm-ob-qty">{formatShares(level.qty)}</span>
                  <span className="pm-ob-count">{level.orderCount}</span>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
});

export const UserWindow = memo(function UserWindow({
  isConnected,
  address,
  profile,
  positions,
  markets,
  selectedMarketId,
  orderbook,
  orderbookLoading,
  redeemingMarketId,
  lockedMarkets = EMPTY_LOCKED_MARKETS,
  historyRefreshKey,
  disconnecting,
  initialWalletTab = "add",
  suggestedAmountCents = null,
  walletTransferKey = 0,
  getAccessToken,
  onSelectMarket,
  onRefreshOrderbook,
  onUpdateUsername,
  onAddUsdt,
  onSendUsdt,
  onRefundPendingWithdraw,
  onCancelOrder,
  onRedeemShares,
  onOpenMarket,
  onConnect,
  onDisconnect,
  onRefreshAccount,
}: UserWindowProps) {
  const [orderTypeFilter, setOrderTypeFilter] = useState<"" | OrderType>("");
  const [statusFilter, setStatusFilter] = useState<"" | OrderStatus>("");
  const [offset, setOffset] = useState(0);

  const [transferDirectionFilter, setTransferDirectionFilter] = useState<
    "" | TransferDirection
  >("");
  const [transferOffset, setTransferOffset] = useState(0);

  const [localRefreshTick, setLocalRefreshTick] = useState(0);
  const [cancellingOrderId, setCancellingOrderId] = useState<string | null>(
    null,
  );
  const [refundingTransferId, setRefundingTransferId] = useState<string | null>(
    null,
  );
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [copiedAddress, setCopiedAddress] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  const [editingUsername, setEditingUsername] = useState(false);
  const [usernameDraft, setUsernameDraft] = useState("");
  const [savingUsername, setSavingUsername] = useState(false);
  const [usernameError, setUsernameError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const [historyState, setHistoryState] = useState<HistoryFetchState>({
    key: "",
    orders: [],
    error: null,
  });

  const [transfersState, setTransfersState] =
    useState<WalletTransfersFetchState>({
      key: "",
      transfers: [],
      error: null,
    });

  const requestKey = isConnected
    ? `${orderTypeFilter}:${statusFilter}:${offset}:${historyRefreshKey}:${localRefreshTick}`
    : "";

  const transferRequestKey = isConnected
    ? `${transferDirectionFilter}:${transferOffset}:${historyRefreshKey}:${localRefreshTick}`
    : "";

  useEffect(() => {
    if (!isConnected || !requestKey) {
      return;
    }

    let active = true;

    const loadHistory = async () => {
      try {
        const token = await getAccessToken();
        if (!active || !token) {
          return;
        }
        const response = await getHistory(token, {
          orderType: orderTypeFilter || undefined,
          status: statusFilter || undefined,
          limit: HISTORY_PAGE_SIZE,
          offset,
        });
        if (!active) {
          return;
        }
        setHistoryState({
          key: requestKey,
          orders: response.orders,
          error: null,
        });
      } catch (err) {
        if (!active) {
          return;
        }
        setHistoryState((prev) => ({
          key: requestKey,
          orders: prev.orders,
          error: getApiErrorMessage(err),
        }));
      }
    };

    void loadHistory();

    return () => {
      active = false;
    };
  }, [
    getAccessToken,
    isConnected,
    offset,
    orderTypeFilter,
    requestKey,
    statusFilter,
  ]);

  useEffect(() => {
    if (!isConnected || !transferRequestKey) {
      return;
    }

    let active = true;

    const loadTransfers = async () => {
      try {
        const token = await getAccessToken();
        if (!active || !token) {
          return;
        }
        const response = await getWalletTransfers(token, {
          direction: transferDirectionFilter || undefined,
          limit: TRANSFERS_PAGE_SIZE,
          offset: transferOffset,
        });
        if (!active) {
          return;
        }
        setTransfersState({
          key: transferRequestKey,
          transfers: response.transfers,
          error: null,
        });
      } catch (err) {
        if (!active) {
          return;
        }
        setTransfersState((prev) => ({
          key: transferRequestKey,
          transfers: prev.transfers,
          error: getApiErrorMessage(err),
        }));
      }
    };

    void loadTransfers();

    return () => {
      active = false;
    };
  }, [
    getAccessToken,
    isConnected,
    transferDirectionFilter,
    transferOffset,
    transferRequestKey,
  ]);

  const { totalShares, redeemableCents } = useMemo(() => {
    let shares = 0;
    let claimable = 0;
    for (const pos of positions) {
      shares += pos.qty;
      if (pos.market?.resolution && pos.market.resolution === pos.type) {
        claimable += pos.qty * COLLATERAL_PER_SHARE_PAIR;
      }
    }
    return { totalShares: shares, redeemableCents: claimable };
  }, [positions]);

  const marketOptions = useMemo<ReadonlyArray<DropdownSelectOption<string>>>(
    () =>
      markets.map((market) => ({
        value: market.id,
        label: market.title,
      })),
    [markets],
  );

  const selectedOrderbookMarket = useMemo(
    () => markets.find((m) => m.id === selectedMarketId) ?? markets[0] ?? null,
    [markets, selectedMarketId],
  );

  const activeOrderbookForMarket =
    selectedOrderbookMarket &&
    orderbook &&
    orderbook.marketId === selectedOrderbookMarket.id
      ? orderbook
      : null;

  const selectedResolution = selectedOrderbookMarket
    ? (activeOrderbookForMarket?.resolution ??
      selectedOrderbookMarket.resolution)
    : null;
  const isSelectedResolved = selectedResolution !== null;

  const selectedWinningPosition = useMemo(() => {
    if (!selectedOrderbookMarket || !isSelectedResolved) {
      return undefined;
    }
    return positions.find(
      (pos) =>
        pos.marketId === selectedOrderbookMarket.id &&
        pos.type === selectedResolution &&
        pos.qty > 0,
    );
  }, [isSelectedResolved, positions, selectedOrderbookMarket, selectedResolution]);

  const resolvedAddress = profile?.address ?? address;
  const savedUsername = profile?.username?.trim() || null;
  const accountHeading = savedUsername
    ? `${savedUsername}'s account`
    : "User's account";

  if (!isConnected) {
    return (
      <section className="pm-stack" aria-label="User Window">
        <div className="pm-user-window-header">
          <div className="pm-row" style={{ gap: 14 }}>
            <img
              className="pm-user-avatar"
              src={modyLogoBg}
              alt=""
              aria-hidden="true"
            />
            <div className="pm-stack-sm" style={{ gap: 2 }}>
              <h1 style={{ fontSize: 18 }}>User&apos;s account</h1>
              <span className="text-sm text-secondary">
                Wallet not connected
              </span>
            </div>
          </div>

          <div className="pm-row" style={{ gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="pm-btn pm-btn--accent pm-btn--sm"
              onClick={onConnect}
            >
              Connect Wallet
            </button>
          </div>
        </div>

        <div className="pm-card">
          <div className="pm-empty-state pm-stack-sm" style={{ padding: 48 }}>
            <h2 style={{ fontSize: 18 }}>Wallet Not Connected</h2>
            <p className="text-secondary">
              Connect your Solana wallet to view your Trading Token balances,
              claim your 100 bonus trading tokens, add or send USDT, manage
              active positions, and inspect order and transfer history.
            </p>
            <div>
              <button
                type="button"
                className="pm-btn pm-btn--primary"
                onClick={onConnect}
              >
                Connect Wallet
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  const historyLoading = historyState.key !== requestKey;
  const orders = historyState.orders;
  const historyError = historyState.error;

  const transfersLoading = transfersState.key !== transferRequestKey;
  const transfers = transfersState.transfers;
  const transfersError = transfersState.error;

  const yesBook = selectedOrderbookMarket
    ? (activeOrderbookForMarket?.yes ?? selectedOrderbookMarket.yesOrderbook)
    : null;
  const noBook = selectedOrderbookMarket
    ? (activeOrderbookForMarket?.no ?? selectedOrderbookMarket.noOrderbook)
    : null;
  const selectedTotalQty = selectedOrderbookMarket
    ? (activeOrderbookForMarket?.totalQty ?? selectedOrderbookMarket.totalQty)
    : 0;
  const selectedWinningQty = selectedWinningPosition?.qty ?? 0;
  const selectedLockReason = selectedOrderbookMarket
    ? (lockedMarkets.get(selectedOrderbookMarket.id) ?? null)
    : null;
  const isSelectedLocked = selectedLockReason !== null;

  const handleCopyAddress = async () => {
    if (!resolvedAddress) {
      return;
    }
    try {
      if (
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === "function"
      ) {
        await navigator.clipboard.writeText(resolvedAddress);
        setCopiedAddress(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedAddress(false);
        }, 2000);
      }
    } catch {
      // Clipboard write unavailable or denied
    }
  };

  const handleStartEditUsername = () => {
    setUsernameDraft(savedUsername ?? "");
    setUsernameError(null);
    setEditingUsername(true);
  };

  const handleCancelEditUsername = () => {
    if (savingUsername) {
      return;
    }
    setEditingUsername(false);
    setUsernameDraft(savedUsername ?? "");
    setUsernameError(null);
  };

  const submitUsername = async (rawValue: string | null) => {
    if (savingUsername) {
      return;
    }

    const normalized =
      rawValue === null
        ? null
        : rawValue.trim() === ""
          ? null
          : rawValue.trim();

    if (rawValue !== null && hasControlChars(rawValue)) {
      setUsernameError("Username cannot contain control characters.");
      return;
    }

    if (normalized !== null && normalized.length > MAX_USERNAME_LENGTH) {
      setUsernameError(
        `Username must be ${MAX_USERNAME_LENGTH} characters or fewer.`,
      );
      return;
    }

    setSavingUsername(true);
    setUsernameError(null);
    try {
      await onUpdateUsername(normalized);
      setEditingUsername(false);
    } catch (err) {
      setUsernameError(getApiErrorMessage(err));
    } finally {
      setSavingUsername(false);
    }
  };

  const handleUsernameFormSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void submitUsername(usernameDraft);
  };

  const handleRefreshAll = async () => {
    setRefreshingAll(true);
    try {
      await Promise.all([
        onRefreshAccount(),
        Promise.resolve(onRefreshOrderbook()),
      ]);
      setLocalRefreshTick((prev) => prev + 1);
    } finally {
      setRefreshingAll(false);
    }
  };

  const handleCancel = async (order: OrderHistoryItem) => {
    if (lockedMarkets.has(order.marketId) || cancellingOrderId !== null) {
      return;
    }
    setCancellingOrderId(order.id);
    try {
      await onCancelOrder({
        marketId: order.marketId,
        orderId: order.id,
      });
      setLocalRefreshTick((prev) => prev + 1);
    } finally {
      setCancellingOrderId(null);
    }
  };

  const handleRedeem = async (marketId: string) => {
    await onRedeemShares(marketId);
  };

  const handleRefundTransfer = async (transferId: string) => {
    setRefundingTransferId(transferId);
    try {
      await onRefundPendingWithdraw(transferId);
      setLocalRefreshTick((prev) => prev + 1);
    } finally {
      setRefundingTransferId(null);
    }
  };

  return (
    <section className="pm-stack" aria-label="User Window">
      <div className="pm-user-window-header">
        <div
          className="pm-row"
          style={{ gap: 14, minWidth: 0, flexWrap: "wrap" }}
        >
          <img
            className="pm-user-avatar"
            src={modyLogoBg}
            alt=""
            aria-hidden="true"
          />
          <div className="pm-stack-sm" style={{ gap: 4, minWidth: 0 }}>
            <div className="pm-row" style={{ gap: 8, flexWrap: "wrap" }}>
              <h1 style={{ fontSize: 18 }}>{accountHeading}</h1>
              <button
                type="button"
                className="pm-icon-btn pm-edit-username-btn"
                aria-label={savedUsername ? "Edit username" : "Set username"}
                title={savedUsername ? "Edit username" : "Set username"}
                aria-expanded={editingUsername}
                onClick={() => {
                  if (editingUsername) {
                    handleCancelEditUsername();
                  } else {
                    handleStartEditUsername();
                  }
                }}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                  <path d="m15 5 4 4" />
                </svg>
              </button>
              <span className="pm-badge pm-badge--open">Connected</span>
            </div>

            {editingUsername && (
              <div className="pm-stack-sm" style={{ gap: 4 }}>
                <form
                  className="pm-user-username-form"
                  onSubmit={handleUsernameFormSubmit}
                >
                  <input
                    type="text"
                    className="pm-user-username-input"
                    maxLength={MAX_USERNAME_LENGTH}
                    value={usernameDraft}
                    onChange={(e) => {
                      setUsernameDraft(e.target.value);
                      setUsernameError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        handleCancelEditUsername();
                      }
                    }}
                    placeholder="Enter username (max 32)"
                    aria-label="Username"
                    disabled={savingUsername}
                    autoFocus
                  />
                  <button
                    type="submit"
                    className="pm-btn pm-btn--primary pm-btn--xs"
                    disabled={savingUsername}
                  >
                    {savingUsername ? "Saving…" : "Save"}
                  </button>
                  {savedUsername && (
                    <button
                      type="button"
                      className="pm-btn pm-btn--secondary pm-btn--xs"
                      disabled={savingUsername}
                      onClick={() => void submitUsername(null)}
                    >
                      Clear
                    </button>
                  )}
                  <button
                    type="button"
                    className="pm-btn pm-btn--ghost pm-btn--xs"
                    disabled={savingUsername}
                    onClick={handleCancelEditUsername}
                  >
                    Cancel
                  </button>
                </form>
                {usernameError && (
                  <span className="text-xs text-no" role="alert">
                    {usernameError}
                  </span>
                )}
              </div>
            )}

            <div className="pm-row" style={{ gap: 8, flexWrap: "wrap" }}>
              <span
                className="mono text-sm text-secondary"
                title={resolvedAddress ?? "Connected Solana wallet"}
              >
                {resolvedAddress
                  ? formatAddress(resolvedAddress, 6, 6)
                  : "Connected"}
              </span>
              {resolvedAddress && (
                <button
                  type="button"
                  className="pm-btn pm-btn--secondary pm-btn--xs"
                  onClick={handleCopyAddress}
                  aria-label={
                    copiedAddress
                      ? "Wallet address copied"
                      : "Copy wallet address"
                  }
                >
                  {copiedAddress ? "Copied!" : "Copy Address"}
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="pm-row" style={{ gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="pm-btn pm-btn--ghost pm-btn--sm"
            onClick={handleRefreshAll}
            disabled={refreshingAll}
          >
            {refreshingAll ? "Refreshing…" : "Refresh"}
          </button>
          <button
            type="button"
            className="pm-btn pm-btn--danger pm-btn--sm"
            onClick={onDisconnect}
            disabled={disconnecting}
          >
            {disconnecting ? "Disconnecting…" : "Disconnect Wallet"}
          </button>
        </div>
      </div>

      <div className="pm-stat-grid">
        <div className="pm-stat-card">
          <span className="pm-stat-label">Trading Tokens</span>
          <span className="pm-stat-value text-yes">
            {formatCents(profile?.tradeTokenBalance)}
          </span>
          <span className="text-xs text-muted tabular-nums">
            {formatTokens(profile?.tradeTokenBalance)} tokens for betting
            &amp; splits
          </span>
        </div>

        <div className="pm-stat-card">
          <span className="pm-stat-label">
            Transferable to Wallet (USDT)
          </span>
          <span className="pm-stat-value">
            {formatCents(profile?.withdrawableBalance)}
          </span>
          <span className="text-xs text-muted">
            Added USDT &amp; realized profits
          </span>
        </div>

        <div className="pm-stat-card">
          <span className="pm-stat-label">
            Betting Bonus (Non-Transferable)
          </span>
          <span className="pm-stat-value">
            {formatCents(profile?.bonusBalance)}
          </span>
          <span className="text-xs text-muted">
            Non-transferable · bet to unlock profits
          </span>
        </div>
      </div>

      <div className="pm-user-grid">
        <div className="pm-user-col-main">
          <div className="pm-card" style={{ minWidth: 0 }}>
            <div className="pm-card-header" style={{ flexWrap: "wrap" }}>
              <div className="pm-row" style={{ flexWrap: "wrap" }}>
                <h2 className="pm-card-title">Active Positions</h2>
                <span className="pm-badge pm-badge--neutral">
                  {positions.length} · {formatShares(totalShares)} shares
                </span>
              </div>
              {redeemableCents > 0 && (
                <span className="pm-badge pm-badge--yes">
                  Claimable: {formatCents(redeemableCents)}
                </span>
              )}
            </div>

            {positions.length === 0 ? (
              <div className="pm-empty-state">
                No active positions yet. Buy shares or split Trading Tokens into
                pairs on any open market.
              </div>
            ) : (
              <div className="pm-table-wrap pm-user-table-scroll">
                <table className="pm-table">
                  <thead>
                    <tr>
                      <th className="pm-th">Market</th>
                      <th className="pm-th">Outcome</th>
                      <th className="pm-th pm-th--num">Shares</th>
                      <th className="pm-th">Market Status</th>
                      <th className="pm-th pm-th--num">
                        Claimable / Max (Trading Tokens)
                      </th>
                      <th className="pm-th pm-th--num">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {positions.map((pos) => {
                      const resolution = pos.market?.resolution ?? null;
                      const isResolved = resolution !== null;
                      const isWinning = isResolved && resolution === pos.type;
                      const maxValueCents =
                        pos.qty * COLLATERAL_PER_SHARE_PAIR;
                      const isRedeeming = redeemingMarketId === pos.marketId;
                      const isPosLocked = lockedMarkets.has(pos.marketId);

                      return (
                        <tr key={pos.id}>
                          <td className="pm-td">
                            <button
                              type="button"
                              className="pm-btn pm-btn--ghost pm-btn--xs"
                              style={{
                                padding: 0,
                                height: "auto",
                                color: "var(--ink)",
                                fontWeight: 600,
                                textAlign: "left",
                                whiteSpace: "normal",
                              }}
                              onClick={() => onOpenMarket(pos.marketId)}
                            >
                              {pos.market?.title ?? pos.marketId}
                            </button>
                          </td>
                          <td className="pm-td">
                            <span
                              className={`pm-badge ${
                                pos.type === "Yes"
                                  ? "pm-badge--yes"
                                  : "pm-badge--no"
                              }`}
                            >
                              {pos.type}
                            </span>
                          </td>
                          <td className="pm-td pm-td--num">
                            {formatShares(pos.qty)}
                          </td>
                          <td className="pm-td">
                            {!isResolved ? (
                              <span className="pm-badge pm-badge--open">
                                Open
                              </span>
                            ) : (
                              <span
                                className={`pm-badge ${
                                  resolution === "Yes"
                                    ? "pm-badge--yes"
                                    : "pm-badge--no"
                                }`}
                              >
                                Resolved · {resolution}
                              </span>
                            )}
                          </td>
                          <td className="pm-td pm-td--num">
                            {isResolved ? (
                              isWinning ? (
                                <span className="text-yes font-semibold">
                                  {formatCents(maxValueCents)}
                                </span>
                              ) : (
                                <span className="text-muted">$0.00</span>
                              )
                            ) : (
                              <span>{formatCents(maxValueCents)} max</span>
                            )}
                          </td>
                          <td className="pm-td pm-td--actions">
                            {isWinning ? (
                              <button
                                type="button"
                                className="pm-btn pm-btn--yes pm-btn--xs"
                                disabled={isRedeeming || isPosLocked}
                                onClick={() => void handleRedeem(pos.marketId)}
                              >
                                {isRedeeming
                                  ? "Redeeming…"
                                  : isPosLocked
                                    ? "Locked"
                                    : `Redeem ${formatCents(maxValueCents)}`}
                              </button>
                            ) : !isResolved ? (
                              <button
                                type="button"
                                className="pm-btn pm-btn--secondary pm-btn--xs"
                                onClick={() => onOpenMarket(pos.marketId)}
                              >
                                Trade
                              </button>
                            ) : (
                              <span className="text-xs text-muted">
                                Settled
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="pm-card" style={{ minWidth: 0 }}>
            <div className="pm-card-header" style={{ flexWrap: "wrap" }}>
              <div className="pm-row" style={{ gap: 8, flexWrap: "wrap" }}>
                <h2 className="pm-card-title">Orderbook</h2>
                {selectedOrderbookMarket &&
                  (selectedResolution === null ? (
                    <span className="pm-badge pm-badge--open">Open</span>
                  ) : (
                    <span
                      className={`pm-badge ${
                        selectedResolution === "Yes"
                          ? "pm-badge--yes"
                          : "pm-badge--no"
                      }`}
                    >
                      Resolved · {selectedResolution} Won
                    </span>
                  ))}
                {isSelectedLocked && (
                  <span
                    className="pm-badge pm-badge--locked"
                    title={selectedLockReason ?? "Orderbook locked"}
                  >
                    Orderbook Locked
                  </span>
                )}
              </div>

              <div className="pm-row" style={{ gap: 8, flexWrap: "wrap" }}>
                <DropdownSelect
                  ariaLabel="Select market for orderbook"
                  size="sm"
                  style={{ width: "auto", minWidth: 180, maxWidth: 260 }}
                  options={marketOptions}
                  value={selectedOrderbookMarket?.id ?? ""}
                  placeholder="No markets available"
                  disabled={markets.length === 0}
                  onChange={onSelectMarket}
                />

                <button
                  type="button"
                  className="pm-btn pm-btn--secondary pm-btn--sm"
                  onClick={() => void onRefreshOrderbook()}
                  disabled={
                    orderbookLoading ||
                    !selectedOrderbookMarket ||
                    isSelectedLocked
                  }
                >
                  {isSelectedLocked
                    ? "Locked…"
                    : orderbookLoading
                      ? "Syncing…"
                      : "Refresh"}
                </button>

                {selectedOrderbookMarket && (
                  <button
                    type="button"
                    className="pm-btn pm-btn--ghost pm-btn--sm"
                    onClick={() => onOpenMarket(selectedOrderbookMarket.id)}
                  >
                    Open Market →
                  </button>
                )}
              </div>
            </div>

            {!selectedOrderbookMarket || !yesBook || !noBook ? (
              <div className="pm-empty-state">
                No markets available to inspect orderbook depth.
              </div>
            ) : (
              <div className="pm-card-body pm-stack-sm">
                <div
                  className="pm-row-between text-xs text-secondary"
                  style={{ flexWrap: "wrap", gap: 8 }}
                >
                  <span className="font-semibold text-ink">
                    {selectedOrderbookMarket.title}
                  </span>
                  <div className="pm-row" style={{ gap: 8, flexWrap: "wrap" }}>
                    <span className="tabular-nums text-muted">
                      Minted Pairs: {formatShares(selectedTotalQty)}
                    </span>
                    {isSelectedResolved && selectedWinningQty > 0 && (
                      <button
                        type="button"
                        className="pm-btn pm-btn--yes pm-btn--xs"
                        disabled={
                          redeemingMarketId === selectedOrderbookMarket.id ||
                          isSelectedLocked
                        }
                        onClick={() =>
                          void handleRedeem(selectedOrderbookMarket.id)
                        }
                      >
                        {redeemingMarketId === selectedOrderbookMarket.id
                          ? "Redeeming…"
                          : isSelectedLocked
                            ? "Locked…"
                            : `Redeem ${formatCents(
                                selectedWinningQty * COLLATERAL_PER_SHARE_PAIR,
                              )}`}
                      </button>
                    )}
                  </div>
                </div>

                <div className="pm-user-ob-grid">
                  <CompactOutcomeBook
                    side="Yes"
                    book={yesBook}
                    isResolved={isSelectedResolved}
                    isLocked={isSelectedLocked}
                  />
                  <CompactOutcomeBook
                    side="No"
                    book={noBook}
                    isResolved={isSelectedResolved}
                    isLocked={isSelectedLocked}
                  />
                </div>
              </div>
            )}
          </div>

          <div className="pm-card" style={{ minWidth: 0 }}>
            <div className="pm-card-header" style={{ flexWrap: "wrap" }}>
              <div className="pm-row">
                <h2 className="pm-card-title">
                  Open Orders &amp; Order History
                </h2>
                {historyLoading && (
                  <span className="text-xs text-muted">Loading…</span>
                )}
              </div>

              <div className="pm-row" style={{ flexWrap: "wrap" }}>
                <DropdownSelect<"" | OrderType>
                  ariaLabel="Filter by order type"
                  size="sm"
                  style={{ width: 132 }}
                  options={ORDER_TYPE_OPTIONS}
                  value={orderTypeFilter}
                  onChange={(nextOrderType) => {
                    setOffset(0);
                    setOrderTypeFilter(nextOrderType);
                  }}
                />

                <DropdownSelect<"" | OrderStatus>
                  ariaLabel="Filter by order status"
                  size="sm"
                  style={{ width: 140 }}
                  options={ORDER_STATUS_OPTIONS}
                  value={statusFilter}
                  onChange={(nextStatus) => {
                    setOffset(0);
                    setStatusFilter(nextStatus);
                  }}
                />

                {(orderTypeFilter !== "" || statusFilter !== "") && (
                  <button
                    type="button"
                    className="pm-btn pm-btn--ghost pm-btn--sm"
                    onClick={() => {
                      setOffset(0);
                      setOrderTypeFilter("");
                      setStatusFilter("");
                    }}
                  >
                    Reset
                  </button>
                )}
              </div>
            </div>

            {historyError && (
              <div style={{ padding: "12px 16px" }}>
                <div className="pm-alert pm-alert--error">{historyError}</div>
              </div>
            )}

            {orders.length === 0 ? (
              <div className="pm-empty-state">
                {historyLoading
                  ? "Loading order history…"
                  : "No orders found matching these filters."}
              </div>
            ) : (
              <div className="pm-table-wrap pm-user-table-scroll">
                <table className="pm-table">
                  <thead>
                    <tr>
                      <th className="pm-th">Time</th>
                      <th className="pm-th">Market</th>
                      <th className="pm-th">Type</th>
                      <th className="pm-th">Side</th>
                      <th className="pm-th pm-th--num">Price (Tokens)</th>
                      <th className="pm-th pm-th--num">Filled / Qty</th>
                      <th className="pm-th">Status</th>
                      <th className="pm-th pm-th--num">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {orders.map((order) => {
                      const canCancel =
                        order.status === "Open" || order.status === "Partial";
                      const isCancelling = cancellingOrderId === order.id;
                      const isOrderLocked = lockedMarkets.has(order.marketId);

                      return (
                        <tr key={order.id}>
                          <td className="pm-td text-xs text-secondary">
                            {formatDateTime(order.createdAt)}
                          </td>
                          <td className="pm-td">
                            <button
                              type="button"
                              className="pm-btn pm-btn--ghost pm-btn--xs"
                              style={{
                                padding: 0,
                                height: "auto",
                                color: "var(--ink)",
                                fontWeight: 500,
                                textAlign: "left",
                                whiteSpace: "normal",
                              }}
                              onClick={() => onOpenMarket(order.marketId)}
                            >
                              {order.market?.title ?? order.marketId}
                            </button>
                          </td>
                          <td className="pm-td font-medium">
                            {order.orderType}
                          </td>
                          <td className="pm-td">
                            {order.positionType ? (
                              <span
                                className={`pm-badge ${
                                  order.positionType === "Yes"
                                    ? "pm-badge--yes"
                                    : "pm-badge--no"
                                }`}
                              >
                                {order.positionType}
                              </span>
                            ) : (
                              <span className="pm-badge pm-badge--neutral">
                                Yes + No
                              </span>
                            )}
                          </td>
                          <td className="pm-td pm-td--num">
                            {order.orderType === "Split" ||
                            order.orderType === "Merge"
                              ? formatCents(order.price)
                              : formatPriceCents(order.price)}
                          </td>
                          <td className="pm-td pm-td--num">
                            {formatShares(order.filledQty)} /{" "}
                            {formatShares(order.qty)}
                          </td>
                          <td className="pm-td">
                            <span className={getStatusBadgeClass(order.status)}>
                              {order.status}
                            </span>
                          </td>
                          <td className="pm-td pm-td--actions">
                            {canCancel ? (
                              <button
                                type="button"
                                className="pm-btn pm-btn--danger pm-btn--xs"
                                disabled={isCancelling || isOrderLocked}
                                onClick={() => void handleCancel(order)}
                              >
                                {isCancelling
                                  ? "Cancelling…"
                                  : isOrderLocked
                                    ? "Locked"
                                    : "Cancel"}
                              </button>
                            ) : (
                              <span className="text-xs text-muted">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {(offset > 0 || orders.length === HISTORY_PAGE_SIZE) && (
              <div className="pm-card-footer pm-row-between">
                <span className="text-xs text-muted tabular-nums">
                  {orders.length === 0
                    ? `No orders on page ${Math.floor(offset / HISTORY_PAGE_SIZE) + 1}`
                    : `Showing ${offset + 1}–${offset + orders.length}`}
                </span>
                <div className="pm-row" style={{ gap: 8 }}>
                  <button
                    type="button"
                    className="pm-btn pm-btn--secondary pm-btn--xs"
                    disabled={offset === 0 || historyLoading}
                    onClick={() =>
                      setOffset((prev) =>
                        Math.max(0, prev - HISTORY_PAGE_SIZE),
                      )
                    }
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    className="pm-btn pm-btn--secondary pm-btn--xs"
                    disabled={
                      orders.length < HISTORY_PAGE_SIZE || historyLoading
                    }
                    onClick={() => setOffset((prev) => prev + HISTORY_PAGE_SIZE)}
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        <aside className="pm-user-col-side" aria-label="Wallet">
          <WalletTransfer
            key={walletTransferKey}
            isConnected={isConnected}
            address={resolvedAddress}
            tradeTokenBalance={profile?.tradeTokenBalance ?? null}
            withdrawableBalance={profile?.withdrawableBalance ?? null}
            bonusBalance={profile?.bonusBalance ?? null}
            initialTab={initialWalletTab}
            suggestedAmountCents={suggestedAmountCents}
            variant="card"
            onAddUsdt={onAddUsdt}
            onSendUsdt={onSendUsdt}
            onConnect={onConnect}
          />

          <div className="pm-card" style={{ minWidth: 0 }}>
            <div
              className="pm-card-header"
              style={{ flexWrap: "wrap", gap: 8 }}
            >
              <div className="pm-row" style={{ gap: 6 }}>
                <h2 className="pm-card-title">Wallet Transfers</h2>
                {transfersLoading && (
                  <span className="text-xs text-muted">Loading…</span>
                )}
              </div>

              <div className="pm-row" style={{ gap: 6, flexWrap: "wrap" }}>
                <DropdownSelect<"" | TransferDirection>
                  ariaLabel="Filter by transfer direction"
                  size="xs"
                  style={{ width: "auto", minWidth: 132 }}
                  options={TRANSFER_DIRECTION_OPTIONS}
                  value={transferDirectionFilter}
                  onChange={(nextDirection) => {
                    setTransferOffset(0);
                    setTransferDirectionFilter(nextDirection);
                  }}
                />

                {transferDirectionFilter !== "" && (
                  <button
                    type="button"
                    className="pm-btn pm-btn--ghost pm-btn--xs"
                    onClick={() => {
                      setTransferOffset(0);
                      setTransferDirectionFilter("");
                    }}
                  >
                    Reset
                  </button>
                )}
              </div>
            </div>

            {transfersError && (
              <div style={{ padding: "12px 16px" }}>
                <div className="pm-alert pm-alert--error">{transfersError}</div>
              </div>
            )}

            {transfers.length === 0 ? (
              <div className="pm-empty-state">
                {transfersLoading
                  ? "Loading wallet transfers…"
                  : "No wallet transfers yet."}
              </div>
            ) : (
              <div className="pm-table-wrap pm-user-table-scroll">
                <table className="pm-table">
                  <thead>
                    <tr>
                      <th className="pm-th">Transfer</th>
                      <th className="pm-th">Wallet</th>
                      <th className="pm-th pm-th--num">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {transfers.map((transfer) => {
                      const isDeposit =
                        transfer.direction === "DepositFromWallet";
                      const status = transfer.status ?? "Confirmed";
                      const isPendingWithdraw =
                        !isDeposit && status === "Pending";
                      const isRefunded = status === "Refunded";
                      const isRefunding = refundingTransferId === transfer.id;
                      return (
                        <tr key={transfer.id}>
                          <td className="pm-td">
                            <div className="pm-stack-sm" style={{ gap: 3 }}>
                              <div
                                className="pm-row"
                                style={{ gap: 4, flexWrap: "wrap" }}
                              >
                                <span
                                  className={getTransferBadgeClass(
                                    transfer.direction,
                                  )}
                                >
                                  {isDeposit ? "Added USDT" : "Sent USDT"}
                                </span>
                                {(!isDeposit || status !== "Confirmed") && (
                                  <span
                                    className={getTransferStatusBadgeClass(
                                      status,
                                    )}
                                    title={transfer.reason ?? undefined}
                                  >
                                    {status}
                                  </span>
                                )}
                              </div>
                              <span className="text-xs text-muted">
                                {formatDateTime(transfer.createdAt)}
                              </span>
                            </div>
                          </td>
                          <td
                            className="pm-td mono text-xs text-secondary"
                            title={transfer.walletAddress}
                          >
                            {formatAddress(transfer.walletAddress, 4, 4)}
                          </td>
                          <td className="pm-td pm-td--num">
                            <div className="pm-stack-sm" style={{ gap: 4 }}>
                              <span
                                className={
                                  isDeposit
                                    ? "text-yes font-semibold"
                                    : isRefunded
                                      ? "text-muted font-semibold"
                                      : "text-ink font-semibold"
                                }
                              >
                                {isDeposit ? "+" : isRefunded ? "" : "-"}
                                {formatCents(transfer.amount)}
                              </span>
                              <span className="text-xs text-muted">
                                {isDeposit
                                  ? "Tokens"
                                  : isRefunded
                                    ? "Refunded"
                                    : transfer.asset}
                              </span>
                              {isPendingWithdraw && (
                                <button
                                  type="button"
                                  className="pm-btn pm-btn--secondary pm-btn--xs"
                                  disabled={isRefunding}
                                  onClick={() =>
                                    void handleRefundTransfer(transfer.id)
                                  }
                                >
                                  {isRefunding ? "Refunding…" : "Refund"}
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {(transferOffset > 0 ||
              transfers.length === TRANSFERS_PAGE_SIZE) && (
              <div className="pm-card-footer pm-row-between">
                <span className="text-xs text-muted tabular-nums">
                  {transfers.length === 0
                    ? `Page ${Math.floor(transferOffset / TRANSFERS_PAGE_SIZE) + 1}`
                    : `${transferOffset + 1}–${transferOffset + transfers.length}`}
                </span>
                <div className="pm-row" style={{ gap: 8 }}>
                  <button
                    type="button"
                    className="pm-btn pm-btn--secondary pm-btn--xs"
                    disabled={transferOffset === 0 || transfersLoading}
                    onClick={() =>
                      setTransferOffset((prev) =>
                        Math.max(0, prev - TRANSFERS_PAGE_SIZE),
                      )
                    }
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    className="pm-btn pm-btn--secondary pm-btn--xs"
                    disabled={
                      transfers.length < TRANSFERS_PAGE_SIZE || transfersLoading
                    }
                    onClick={() =>
                      setTransferOffset((prev) => prev + TRANSFERS_PAGE_SIZE)
                    }
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </div>
        </aside>
      </div>
    </section>
  );
});
