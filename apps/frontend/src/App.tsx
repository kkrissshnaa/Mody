import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Header, type AppView } from "./components/Header";
import { MarketList } from "./components/MarketList";
import { Orderbook } from "./components/Orderbook";
import { TradePanel, type TradeTab } from "./components/TradePanel";
import type { WalletSelectionPurpose } from "./components/WalletSelectorModal";
import type {
  WalletActionResult,
  WalletTransferTab,
} from "./components/WalletTransfer";
import { useSupabase } from "./hooks/useSupabase";
import { useUser } from "./hooks/useUser";
import {
  addWalletUsdt,
  buyOrder,
  cancelOrder,
  confirmWalletSend,
  getApiErrorMessage,
  getHealth,
  getHistory,
  getMarkets,
  getMe,
  getOrderbook,
  getPositions,
  mergeShares,
  redeemShares,
  refundWalletSend,
  sellOrder,
  sendWalletUsdt,
  splitShares,
  updateUsername,
} from "./lib/api";
import {
  formatAddress,
  formatCents,
  formatShares,
  formatTokens,
} from "./lib/format";
import { MarketOrderbookLockRegistry } from "./lib/orderbookLock";
import {
  applyOrderbookToMarkets,
  applyRestoredSharesToPositions,
  isMarketHydrationFresh,
  marketToOrderbookResponse,
  removeCancelledOrder,
  removePositionFromList,
  resolveSelectedMarketId,
  upsertMarketInList,
  upsertOpenMarketOrder,
  upsertPositionInList,
} from "./lib/tradeState";
import {
  confirmWithdrawalWithWallet,
  type DetectedSolanaWallet,
  discoverSolanaWallets,
  findMatchingWallet,
  formatWalletConnectError,
  MISSING_SOLANA_WALLET_ERROR,
  resolveWeb3SignInUrl,
  subscribeWalletStandardWallets,
  WalletConfirmationError,
} from "./lib/wallets";
import type {
  BookSide,
  BuyOrderPayload,
  CancelOrderPayload,
  Market,
  MarketOrderbookResponse,
  OrderHistoryItem,
  Position,
  PositionType,
  SellOrderPayload,
  SplitMergePayload,
  UserProfile,
  WalletAddPayload,
  WalletSendPayload,
} from "./types/market";

const UserWindow = lazy(() =>
  import("./components/PortfolioPanel").then((mod) => ({
    default: mod.UserWindow,
  })),
);

const WalletSelectorModal = lazy(() =>
  import("./components/WalletSelectorModal").then((mod) => ({
    default: mod.WalletSelectorModal,
  })),
);

const EMPTY_POSITIONS: Position[] = [];
const EMPTY_OPEN_ORDERS: OrderHistoryItem[] = [];

interface FeedbackBanner {
  kind: "success" | "error" | "info";
  text: string;
}

interface WalletPickerState {
  open: boolean;
  purpose: WalletSelectionPurpose;
  wallets: DetectedSolanaWallet[];
}

const SELECTED_WALLET_STORAGE_KEY = "mody_selected_solana_wallet";

function readStoredWalletId(): string | null {
  try {
    const raw = window.sessionStorage.getItem(SELECTED_WALLET_STORAGE_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function writeStoredWalletId(walletId: string | null): void {
  try {
    if (walletId) {
      window.sessionStorage.setItem(SELECTED_WALLET_STORAGE_KEY, walletId);
    } else {
      window.sessionStorage.removeItem(SELECTED_WALLET_STORAGE_KEY);
    }
  } catch {
    // Ignore sessionStorage restrictions
  }
}

interface UserWalletPrefill {
  initialTab: WalletTransferTab;
  suggestedAmountCents: number | null;
  instanceKey: number;
}

interface AccountBundle {
  profile: UserProfile | null;
  positions: Position[] | null;
  error: unknown;
}

function getFallbackWalletAddress(claims: unknown): string | null {
  if (!claims || typeof claims !== "object") {
    return null;
  }
  const record = claims as Record<string, unknown>;
  const userMetadata = record.user_metadata;
  if (userMetadata && typeof userMetadata === "object") {
    const customClaims = (userMetadata as Record<string, unknown>)
      .custom_claims;
    if (customClaims && typeof customClaims === "object") {
      const address = (customClaims as Record<string, unknown>).address;
      if (typeof address === "string" && address.trim()) {
        return address.trim();
      }
    }
  }
  return null;
}

function App() {
  const supabase = useSupabase();
  const { claims, loading: authLoading } = useUser();

  const [activeView, setActiveView] = useState<AppView>("markets");
  const [apiOnline, setApiOnline] = useState<boolean | null>(null);
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(null);
  const [dismissedBonusUserId, setDismissedBonusUserId] = useState<
    string | null
  >(null);

  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [selectedWalletId, setSelectedWalletId] = useState<string | null>(() =>
    typeof window !== "undefined" ? readStoredWalletId() : null,
  );
  const [walletPicker, setWalletPicker] = useState<WalletPickerState>({
    open: false,
    purpose: "connect",
    wallets: [],
  });
  const walletChoiceResolverRef = useRef<
    ((wallet: DetectedSolanaWallet | null) => void) | null
  >(null);

  useEffect(() => {
    return subscribeWalletStandardWallets();
  }, []);

  useEffect(() => {
    return () => {
      walletChoiceResolverRef.current?.(null);
      walletChoiceResolverRef.current = null;
    };
  }, []);

  const [markets, setMarkets] = useState<Market[]>([]);
  const [marketsLoading, setMarketsLoading] = useState(true);
  const [marketsRefreshing, setMarketsRefreshing] = useState(false);
  const [selectedMarketId, setSelectedMarketId] = useState("");

  const [orderbookState, setOrderbookState] = useState<{
    marketId: string;
    data: MarketOrderbookResponse | null;
  }>({ marketId: "", data: null });
  const [orderbookSyncing, setOrderbookSyncing] = useState(false);

  const [lockRegistry] = useState(() => new MarketOrderbookLockRegistry());
  const [lockedMarkets, setLockedMarkets] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );

  const [tradeTab, setTradeTab] = useState<TradeTab>("buy");
  const [tradeSide, setTradeSide] = useState<PositionType>("Yes");
  const [tradeAmountInput, setTradeAmountInput] = useState("10");
  const [tradePriceInput, setTradePriceInput] = useState("50");

  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [positions, setPositions] = useState<Position[]>([]);
  const [selectedMarketOrders, setSelectedMarketOrders] = useState<
    OrderHistoryItem[]
  >([]);
  const [redeemingMarketId, setRedeemingMarketId] = useState<string | null>(
    null,
  );
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);

  const [userWalletPrefill, setUserWalletPrefill] =
    useState<UserWalletPrefill>({
      initialTab: "add",
      suggestedAmountCents: null,
      instanceKey: 0,
    });

  const isConnected = Boolean(claims);
  const userSessionId = isConnected
    ? typeof claims?.sub === "string" && claims.sub
      ? claims.sub
      : "__connected__"
    : null;
  const effectiveProfile = isConnected ? profile : null;
  const effectivePositions = isConnected ? positions : EMPTY_POSITIONS;
  const effectiveSelectedMarketOrders = isConnected
    ? selectedMarketOrders
    : EMPTY_OPEN_ORDERS;

  const hydratedMarketAtRef = useRef<Map<string, number>>(new Map());
  const selectedMarketIdRef = useRef(selectedMarketId);
  const activeViewRef = useRef(activeView);
  const marketsRef = useRef(markets);
  const claimsRef = useRef(claims);
  const effectiveProfileRef = useRef(effectiveProfile);
  const selectedWalletIdRef = useRef(selectedWalletId);

  useEffect(() => {
    selectedMarketIdRef.current = selectedMarketId;
  }, [selectedMarketId]);

  useEffect(() => {
    activeViewRef.current = activeView;
  }, [activeView]);

  useEffect(() => {
    marketsRef.current = markets;
  }, [markets]);

  useEffect(() => {
    claimsRef.current = claims;
  }, [claims]);

  useEffect(() => {
    effectiveProfileRef.current = effectiveProfile;
  }, [effectiveProfile]);

  useEffect(() => {
    selectedWalletIdRef.current = selectedWalletId;
  }, [selectedWalletId]);

  const markMarketsHydrated = useCallback((list: ReadonlyArray<Market>) => {
    const now = Date.now();
    for (const market of list) {
      hydratedMarketAtRef.current.set(market.id, now);
    }
  }, []);

  const applyFreshOrderbook = useCallback(
    (
      book: MarketOrderbookResponse,
      options?: { updatedAt?: string; incrementOrderCount?: boolean },
    ) => {
      hydratedMarketAtRef.current.set(book.marketId, Date.now());
      setMarkets((prev) => applyOrderbookToMarkets(prev, book, options));
      if (selectedMarketIdRef.current === book.marketId) {
        setOrderbookState({ marketId: book.marketId, data: book });
      }
    },
    [],
  );

  const runWithMarketLock = useCallback(
    async <T,>(
      marketId: string,
      reason: string,
      task: () => Promise<T>,
    ): Promise<{ blocked: true } | { blocked: false; result: T }> => {
      const acquisition = lockRegistry.tryAcquire(marketId, reason);
      if (!acquisition) {
        setFeedback({
          kind: "info",
          text: "Orderbook for this market is currently locked while another order finishes.",
        });
        return { blocked: true };
      }

      setLockedMarkets(lockRegistry.getSnapshot());
      try {
        const result = await task();
        return { blocked: false, result };
      } finally {
        acquisition.release();
        setLockedMarkets(lockRegistry.getSnapshot());
      }
    },
    [lockRegistry],
  );

  const getAccessToken = useCallback(async (): Promise<string | null> => {
    const { data, error } = await supabase.auth.getSession();
    if (error) {
      return null;
    }
    return data.session?.access_token ?? null;
  }, [supabase]);

  const fetchAccountBundle =
    useCallback(async (): Promise<AccountBundle | null> => {
      const token = await getAccessToken();
      if (!token) {
        return null;
      }
      const [meResult, positionsResult] = await Promise.allSettled([
        getMe(token),
        getPositions(token),
      ]);
      return {
        profile: meResult.status === "fulfilled" ? meResult.value : null,
        positions:
          positionsResult.status === "fulfilled" ? positionsResult.value : null,
        error:
          meResult.status === "rejected"
            ? meResult.reason
            : positionsResult.status === "rejected"
              ? positionsResult.reason
              : null,
      };
    }, [getAccessToken]);

  const applyAccountBundle = useCallback((bundle: AccountBundle) => {
    if (bundle.profile) {
      setProfile(bundle.profile);
    }
    if (bundle.positions) {
      setPositions(bundle.positions);
    }
  }, []);

  const fetchMarketOpenOrders = useCallback(
    async (marketId: string): Promise<OrderHistoryItem[]> => {
      if (!marketId) {
        return [];
      }
      const token = await getAccessToken();
      if (!token) {
        return [];
      }
      const response = await getHistory(token, {
        marketId,
        status: "Open,Partial",
        limit: 100,
      });
      return response.orders;
    },
    [getAccessToken],
  );

  const refreshMarkets = useCallback(async () => {
    const list = await getMarkets();
    markMarketsHydrated(list);
    const nextSelectedId = resolveSelectedMarketId(
      selectedMarketIdRef.current,
      list,
    );
    setMarkets(list);
    setSelectedMarketId(nextSelectedId);
    const nextSelectedMarket =
      list.find((m) => m.id === nextSelectedId) ?? null;
    if (nextSelectedMarket) {
      setOrderbookState({
        marketId: nextSelectedMarket.id,
        data: marketToOrderbookResponse(nextSelectedMarket),
      });
    }
    return list;
  }, [markMarketsHydrated]);

  const refreshOrderbook = useCallback(
    async (
      marketId: string,
      options?: { incrementOrderCount?: boolean },
    ) => {
      if (!marketId) {
        return;
      }
      const book = await getOrderbook(marketId);
      applyFreshOrderbook(book, options);
    },
    [applyFreshOrderbook],
  );

  useEffect(() => {
    let active = true;

    const loadInitial = async () => {
      try {
        const [healthRes, marketsRes] = await Promise.allSettled([
          getHealth(),
          getMarkets(),
        ]);
        if (!active) {
          return;
        }

        if (healthRes.status === "fulfilled") {
          setApiOnline(healthRes.value.status === "ok");
        } else {
          setApiOnline(false);
        }

        if (marketsRes.status === "fulfilled") {
          const list = marketsRes.value;
          markMarketsHydrated(list);
          const nextSelectedId = resolveSelectedMarketId(
            selectedMarketIdRef.current,
            list,
          );
          setMarkets(list);
          setSelectedMarketId(nextSelectedId);
          const initialMarket =
            list.find((m) => m.id === nextSelectedId) ?? null;
          if (initialMarket) {
            setOrderbookState({
              marketId: initialMarket.id,
              data: marketToOrderbookResponse(initialMarket),
            });
          }
        } else if (
          healthRes.status === "fulfilled" &&
          healthRes.value.status === "ok"
        ) {
          setFeedback({
            kind: "error",
            text: getApiErrorMessage(marketsRes.reason),
          });
        }
      } finally {
        if (active) {
          setMarketsLoading(false);
        }
      }
    };

    void loadInitial();

    return () => {
      active = false;
    };
  }, [markMarketsHydrated]);

  useEffect(() => {
    if (!userSessionId) {
      return;
    }

    let active = true;

    fetchAccountBundle()
      .then((bundle) => {
        if (!active) {
          return;
        }
        if (!bundle) {
          setFeedback({
            kind: "error",
            text: "Session token unavailable. Please reconnect your wallet.",
          });
          return;
        }
        applyAccountBundle(bundle);
        if (bundle.error) {
          setFeedback({
            kind: "error",
            text: getApiErrorMessage(bundle.error),
          });
          return;
        }
        setApiOnline(true);
        setFeedback((prev) => (prev?.kind === "error" ? null : prev));
      })
      .catch((err) => {
        if (active) {
          setFeedback({ kind: "error", text: getApiErrorMessage(err) });
        }
      });

    return () => {
      active = false;
    };
  }, [applyAccountBundle, fetchAccountBundle, userSessionId]);

  useEffect(() => {
    if (!selectedMarketId) {
      return;
    }

    // Skip redundant GET /markets/:id/orderbook when freshly hydrated from GET /markets or trade responses.
    if (
      isMarketHydrationFresh(
        hydratedMarketAtRef.current.get(selectedMarketId),
        Date.now(),
      )
    ) {
      return;
    }

    let active = true;

    getOrderbook(selectedMarketId)
      .then((book) => {
        if (active) {
          applyFreshOrderbook(book);
        }
      })
      .catch(() => {
        if (active) {
          setOrderbookState((prev) =>
            prev.marketId === selectedMarketId
              ? prev
              : { marketId: selectedMarketId, data: null },
          );
        }
      });

    return () => {
      active = false;
    };
  }, [applyFreshOrderbook, selectedMarketId]);

  useEffect(() => {
    if (!userSessionId || !selectedMarketId) {
      return;
    }

    let active = true;

    fetchMarketOpenOrders(selectedMarketId)
      .then((orders) => {
        if (active) {
          setSelectedMarketOrders(orders);
        }
      })
      .catch(() => {
        // Handled cleanly if backend is offline
      });

    return () => {
      active = false;
    };
  }, [fetchMarketOpenOrders, selectedMarketId, userSessionId]);

  const handleOpenUserWallet = useCallback(
    (options?: {
      tab?: WalletTransferTab;
      suggestedAmountCents?: number | null;
    }) => {
      setUserWalletPrefill((prev) => ({
        initialTab: options?.tab ?? "add",
        suggestedAmountCents: options?.suggestedAmountCents ?? null,
        instanceKey: prev.instanceKey + 1,
      }));
      setActiveView("user");
      window.scrollTo({ top: 0, behavior: "smooth" });
    },
    [],
  );

  const handlePreloadUserWindow = useCallback(() => {
    void import("./components/PortfolioPanel");
  }, []);

  const handleOpenUserWindow = useCallback(() => {
    if (activeViewRef.current === "user") {
      return;
    }
    setUserWalletPrefill((prev) => ({
      initialTab: "add",
      suggestedAmountCents: null,
      instanceKey: prev.instanceKey + 1,
    }));
    setActiveView("user");
  }, []);

  const handleGoHome = useCallback(() => {
    setActiveView("markets");
  }, []);

  const connectWithDetectedWallet = useCallback(
    async (selectedWallet: DetectedSolanaWallet) => {
      const provider = selectedWallet.provider;
      const signInUrl = resolveWeb3SignInUrl();
      setConnecting(true);
      try {
        if (
          typeof provider.signIn !== "function" &&
          !provider.publicKey?.toBase58 &&
          typeof provider.connect === "function"
        ) {
          await provider.connect();
        }

        type Web3SolanaWallet = NonNullable<
          Exclude<
            Extract<
              Parameters<typeof supabase.auth.signInWithWeb3>[0],
              { chain: "solana" }
            >,
            { message: string }
          >["wallet"]
        >;

        const credentials = {
          chain: "solana" as const,
          statement: "Sign in to mody",
          wallet: provider as unknown as Web3SolanaWallet,
          options: signInUrl ? { url: signInUrl } : undefined,
        };

        const { error } = await supabase.auth.signInWithWeb3(credentials);
        if (error) {
          setFeedback({
            kind: "error",
            text: formatWalletConnectError(error, signInUrl),
          });
          return;
        }

        setSelectedWalletId(selectedWallet.id);
        writeStoredWalletId(selectedWallet.id);
      } catch (err) {
        setFeedback({
          kind: "error",
          text: formatWalletConnectError(err, signInUrl),
        });
      } finally {
        setConnecting(false);
      }
    },
    [supabase],
  );

  const askUserForWallet = useCallback(
    (
      purpose: WalletSelectionPurpose,
      wallets: DetectedSolanaWallet[],
    ): Promise<DetectedSolanaWallet | null> => {
      if (walletChoiceResolverRef.current) {
        walletChoiceResolverRef.current(null);
        walletChoiceResolverRef.current = null;
      }

      return new Promise((resolve) => {
        walletChoiceResolverRef.current = resolve;
        setWalletPicker({
          open: true,
          purpose,
          wallets,
        });
      });
    },
    [],
  );

  const handleWalletPickerSelect = useCallback(
    (wallet: DetectedSolanaWallet) => {
      const resolver = walletChoiceResolverRef.current;
      walletChoiceResolverRef.current = null;
      setWalletPicker((prev) => ({ ...prev, open: false }));

      if (resolver) {
        resolver(wallet);
        return;
      }

      void connectWithDetectedWallet(wallet);
    },
    [connectWithDetectedWallet],
  );

  const handleWalletPickerClose = useCallback(() => {
    const resolver = walletChoiceResolverRef.current;
    walletChoiceResolverRef.current = null;
    setWalletPicker((prev) => ({ ...prev, open: false }));
    if (resolver) {
      resolver(null);
    }
  }, []);

  const handleConnect = useCallback(async () => {
    setFeedback(null);

    const detectedWallets = discoverSolanaWallets();

    if (detectedWallets.length === 0) {
      setFeedback({
        kind: "error",
        text: MISSING_SOLANA_WALLET_ERROR,
      });
      return;
    }

    if (detectedWallets.length === 1) {
      await connectWithDetectedWallet(detectedWallets[0]!);
      return;
    }

    const chosen = await askUserForWallet("connect", detectedWallets);
    if (!chosen) {
      return;
    }
    await connectWithDetectedWallet(chosen);
  }, [askUserForWallet, connectWithDetectedWallet]);

  const handleDisconnect = useCallback(async () => {
    setFeedback(null);
    setDisconnecting(true);
    try {
      const { error } = await supabase.auth.signOut();
      if (error) {
        setFeedback({ kind: "error", text: error.message });
        return;
      }
      setSelectedWalletId(null);
      writeStoredWalletId(null);
      setProfile(null);
      setPositions([]);
      setSelectedMarketOrders([]);
      setDismissedBonusUserId(null);
      setActiveView("markets");
    } finally {
      setDisconnecting(false);
    }
  }, [supabase]);

  const handleRefreshMarketsClick = useCallback(async () => {
    setMarketsRefreshing(true);
    try {
      await refreshMarkets();
      setApiOnline(true);
      setFeedback((prev) => (prev?.kind === "error" ? null : prev));
    } catch (err) {
      setFeedback({ kind: "error", text: getApiErrorMessage(err) });
    } finally {
      setMarketsRefreshing(false);
    }
  }, [refreshMarkets]);

  const handleRefreshOrderbookClick = useCallback(async () => {
    const targetMarketId = selectedMarketIdRef.current;
    if (!targetMarketId || lockRegistry.isLocked(targetMarketId)) {
      return;
    }
    setOrderbookSyncing(true);
    try {
      await Promise.all([
        refreshOrderbook(targetMarketId),
        claimsRef.current
          ? fetchMarketOpenOrders(targetMarketId).then((orders) => {
              if (selectedMarketIdRef.current === targetMarketId) {
                setSelectedMarketOrders(orders);
              }
            })
          : Promise.resolve(),
      ]);
    } catch (err) {
      setFeedback({ kind: "error", text: getApiErrorMessage(err) });
    } finally {
      setOrderbookSyncing(false);
    }
  }, [fetchMarketOpenOrders, lockRegistry, refreshOrderbook]);

  const handleSelectOrderbookPrice = useCallback(
    (selection: { side: PositionType; price: number; bookSide: BookSide }) => {
      setTradeSide(selection.side);
      setTradePriceInput(String(selection.price));
      setTradeTab((prev) =>
        prev === "split" || prev === "merge"
          ? selection.bookSide === "ask"
            ? "buy"
            : "sell"
          : prev,
      );
    },
    [],
  );

  const handleAddUsdt = useCallback(
    async (payload: WalletAddPayload): Promise<WalletActionResult> => {
      setFeedback(null);
      const token = await getAccessToken();
      if (!token) {
        const msg = "Please connect your wallet first.";
        setFeedback({ kind: "error", text: msg });
        return { ok: false, error: msg };
      }

      try {
        const res = await addWalletUsdt(token, payload);
        setProfile(res.updatedUser);
        setFeedback({
          kind: "success",
          text: `Added ${formatCents(res.amount)} USDT → +${formatCents(res.amount)} Trading Tokens.`,
        });
        if (activeViewRef.current === "user") {
          setHistoryRefreshKey((prev) => prev + 1);
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: getApiErrorMessage(err) };
      }
    },
    [getAccessToken],
  );

  const handleSendUsdt = useCallback(
    async (payload: WalletSendPayload): Promise<WalletActionResult> => {
      setFeedback(null);
      const token = await getAccessToken();
      if (!token) {
        const msg = "Please connect your wallet first.";
        setFeedback({ kind: "error", text: msg });
        return { ok: false, error: msg };
      }

      const expectedAddress =
        effectiveProfileRef.current?.address ??
        getFallbackWalletAddress(claimsRef.current);
      const detectedWallets = discoverSolanaWallets();
      let targetWallet = findMatchingWallet(
        detectedWallets,
        selectedWalletIdRef.current,
        expectedAddress,
      );

      if (!targetWallet && detectedWallets.length > 1) {
        targetWallet = await askUserForWallet("withdraw", detectedWallets);
        if (!targetWallet) {
          const cancelledMsg =
            "Withdrawal cancelled before sending because no wallet extension was selected.";
          setFeedback({ kind: "info", text: cancelledMsg });
          return { ok: false, error: cancelledMsg };
        }
        setSelectedWalletId(targetWallet.id);
        writeStoredWalletId(targetWallet.id);
      }

      let transferId: string | null = null;

      try {
        const sendRes = await sendWalletUsdt(token, payload);
        transferId = sendRes.transfer.id;
        const destinationAddress = sendRes.transfer.walletAddress;
        setProfile(sendRes.updatedUser);

        const signature = await confirmWithdrawalWithWallet(targetWallet, {
          transferId,
          amountCents: payload.amount,
          toAddress: destinationAddress,
          expectedFromAddress: expectedAddress,
        });

        const confirmRes = await confirmWalletSend(token, {
          transferId,
          signature,
        });
        setProfile(confirmRes.updatedUser);
        setFeedback({
          kind: "success",
          text: `Confirmed and sent ${formatCents(payload.amount)} USDT to ${formatAddress(destinationAddress, 6, 6)}.`,
        });
        if (activeViewRef.current === "user") {
          setHistoryRefreshKey((prev) => prev + 1);
        }
        return { ok: true };
      } catch (err) {
        if (transferId) {
          const failureReason =
            err instanceof WalletConfirmationError
              ? err.message
              : getApiErrorMessage(err);
          try {
            const refundRes = await refundWalletSend(token, {
              transferId,
              reason: failureReason,
            });
            setProfile(refundRes.updatedUser);
            if (activeViewRef.current === "user") {
              setHistoryRefreshKey((prev) => prev + 1);
            }
            const refundMsg = `Wallet transaction was not confirmed (${failureReason}). Refunded ${formatCents(payload.amount)} to your Trading Tokens balance.`;
            setFeedback({ kind: "error", text: refundMsg });
            return { ok: false, error: refundMsg };
          } catch (refundErr) {
            const combinedMsg = `Wallet confirmation failed (${failureReason}), and automatic refund failed: ${getApiErrorMessage(refundErr)}`;
            setFeedback({ kind: "error", text: combinedMsg });
            return { ok: false, error: combinedMsg };
          }
        }
        return { ok: false, error: getApiErrorMessage(err) };
      }
    },
    [askUserForWallet, getAccessToken],
  );

  const handleRefundPendingWithdraw = useCallback(
    async (transferId: string) => {
      setFeedback(null);
      const token = await getAccessToken();
      if (!token) {
        setFeedback({ kind: "error", text: "Please connect your wallet first." });
        return;
      }

      try {
        const res = await refundWalletSend(token, {
          transferId,
          reason: "Refunded unconfirmed withdrawal by user",
        });
        setProfile(res.updatedUser);
        setFeedback({
          kind: res.refunded ? "success" : "info",
          text: res.refunded
            ? `Refunded unconfirmed withdrawal (${formatCents(res.amount)}) back to your Trading Tokens balance.`
            : "This withdrawal transfer was already refunded.",
        });
        if (activeViewRef.current === "user") {
          setHistoryRefreshKey((prev) => prev + 1);
        }
      } catch (err) {
        setFeedback({ kind: "error", text: getApiErrorMessage(err) });
      }
    },
    [getAccessToken],
  );

  const syncMarketOrderAfterTrade = useCallback(
    async (
      marketId: string,
      options: {
        orderbook?: MarketOrderbookResponse;
        orderHistory?: OrderHistoryItem;
      },
    ) => {
      if (options.orderbook) {
        applyFreshOrderbook(options.orderbook, {
          incrementOrderCount: true,
          updatedAt: options.orderHistory?.createdAt,
        });
      } else {
        await refreshOrderbook(marketId, { incrementOrderCount: true });
      }
      if (options.orderHistory) {
        setSelectedMarketOrders((prev) =>
          upsertOpenMarketOrder(
            prev,
            options.orderHistory,
            selectedMarketIdRef.current,
          ),
        );
      }
      if (activeViewRef.current === "user") {
        setHistoryRefreshKey((prev) => prev + 1);
      }
    },
    [applyFreshOrderbook, refreshOrderbook],
  );

  const executeMarketMutation = useCallback(
    async (
      marketId: string,
      lockReason: string,
      action: (token: string) => Promise<string>,
    ): Promise<boolean> => {
      const outcome = await runWithMarketLock(marketId, lockReason, async () => {
        setFeedback(null);
        const token = await getAccessToken();
        if (!token) {
          setFeedback({
            kind: "error",
            text: "Please connect your wallet first.",
          });
          return false;
        }

        try {
          const successMessage = await action(token);
          setFeedback({ kind: "success", text: successMessage });
          return true;
        } catch (err) {
          setFeedback({ kind: "error", text: getApiErrorMessage(err) });
          return false;
        }
      });

      return outcome.blocked ? false : outcome.result;
    },
    [getAccessToken, runWithMarketLock],
  );

  const handleBuy = useCallback(
    (payload: BuyOrderPayload): Promise<boolean> =>
      executeMarketMutation(
        payload.marketId,
        "Locking orderbook & executing buy order…",
        async (token) => {
          const res = await buyOrder(token, payload);
          setProfile(res.updatedUser);
          if (res.position) {
            setPositions((prev) =>
              upsertPositionInList(prev, res.position, marketsRef.current),
            );
          }
          await syncMarketOrderAfterTrade(payload.marketId, res);

          const sideLabel = payload.type ?? "Yes";
          let summaryText = `Buy order ${res.status.toLowerCase()}: `;
          if (res.filledQty > 0 && res.remainingQty === 0) {
            summaryText += `filled ${formatShares(res.filledQty)} ${sideLabel} shares for ${formatCents(res.actualCost)} in Trading Tokens.`;
          } else if (res.filledQty > 0) {
            summaryText += `filled ${formatShares(res.filledQty)} shares for ${formatCents(res.actualCost)} in Trading Tokens; ${formatShares(res.remainingQty)} resting on book.`;
          } else {
            summaryText += `${formatShares(payload.amount)} ${sideLabel} shares resting at ${payload.price}¢.`;
          }
          if (res.refund > 0) {
            summaryText += ` Refunded ${formatCents(res.refund)} Trading Tokens price improvement.`;
          }
          return summaryText;
        },
      ),
    [executeMarketMutation, syncMarketOrderAfterTrade],
  );

  const handleSell = useCallback(
    (payload: SellOrderPayload): Promise<boolean> =>
      executeMarketMutation(
        payload.marketId,
        "Locking orderbook & executing sell order…",
        async (token) => {
          const res = await sellOrder(token, payload);
          setProfile(res.updatedUser);
          setPositions((prev) =>
            upsertPositionInList(
              prev,
              res.updatedPosition,
              marketsRef.current,
            ),
          );
          await syncMarketOrderAfterTrade(payload.marketId, res);

          let summaryText = `Sell order ${res.status.toLowerCase()}: `;
          if (res.filledQty > 0 && res.remainingQty === 0) {
            summaryText += `sold ${formatShares(res.filledQty)} ${payload.type} shares for ${formatCents(res.proceeds)} in Trading Tokens.`;
          } else if (res.filledQty > 0) {
            summaryText += `sold ${formatShares(res.filledQty)} shares for ${formatCents(res.proceeds)} in Trading Tokens; ${formatShares(res.remainingQty)} resting on book.`;
          } else {
            summaryText += `${formatShares(payload.amount)} ${payload.type} shares resting at ${payload.price}¢.`;
          }
          return summaryText;
        },
      ),
    [executeMarketMutation, syncMarketOrderAfterTrade],
  );

  const runSplitOrMerge = useCallback(
    (
      kind: "split" | "merge",
      payload: SplitMergePayload,
    ): Promise<boolean> => {
      const lockReason =
        kind === "split"
          ? "Locking market & splitting share pairs…"
          : "Locking market & merging share pairs…";

      return executeMarketMutation(payload.marketId, lockReason, async (token) => {
        const res =
          kind === "split"
            ? await splitShares(token, payload)
            : await mergeShares(token, payload);

        setProfile(res.updatedUser);
        const authoritativeBook =
          res.orderbook ?? marketToOrderbookResponse(res.market);
        hydratedMarketAtRef.current.set(payload.marketId, Date.now());
        setMarkets((prev) =>
          upsertMarketInList(prev, res.market, {
            orderbook: res.orderbook,
            incrementOrderCount: true,
          }),
        );
        if (selectedMarketIdRef.current === payload.marketId) {
          setOrderbookState({
            marketId: payload.marketId,
            data: authoritativeBook,
          });
        }
        setPositions((prev) => {
          const withYes = upsertPositionInList(prev, res.yesPosition, [
            res.market,
          ]);
          return upsertPositionInList(withYes, res.noPosition, [res.market]);
        });
        if (activeViewRef.current === "user") {
          setHistoryRefreshKey((prev) => prev + 1);
        }

        return kind === "split"
          ? `Split ${formatCents(payload.amount * 100)} Trading Tokens into ${formatShares(payload.amount)} Yes + ${formatShares(payload.amount)} No shares.`
          : `Merged ${formatShares(payload.amount)} Yes + No share pairs for ${formatCents(payload.amount * 100)} in Trading Tokens.`;
      });
    },
    [executeMarketMutation],
  );

  const handleSplit = useCallback(
    (payload: SplitMergePayload): Promise<boolean> =>
      runSplitOrMerge("split", payload),
    [runSplitOrMerge],
  );

  const handleMerge = useCallback(
    (payload: SplitMergePayload): Promise<boolean> =>
      runSplitOrMerge("merge", payload),
    [runSplitOrMerge],
  );

  const handleCancelOrder = useCallback(
    async (payload: CancelOrderPayload): Promise<void> => {
      await executeMarketMutation(
        payload.marketId,
        "Locking orderbook & cancelling order…",
        async (token) => {
          const res = await cancelOrder(token, payload);
          setProfile(res.updatedUser);
          setSelectedMarketOrders((prev) =>
            removeCancelledOrder(prev, res.cancelledOrderId),
          );
          if (res.restoredShares > 0) {
            const cachedMarket =
              marketsRef.current.find((m) => m.id === payload.marketId) ?? null;
            setPositions((prev) =>
              applyRestoredSharesToPositions(prev, {
                userId: res.updatedUser.id,
                marketId: payload.marketId,
                positionType: res.positionType,
                restoredShares: res.restoredShares,
                market: cachedMarket,
              }),
            );
            // Background non-blocking position sync to reconcile exact DB position ID/bonusCost
            void getPositions(token)
              .then((freshPositions) => {
                setPositions(freshPositions);
              })
              .catch(() => {
                // Optimistic restored shares already applied cleanly
              });
          }
          if (res.orderbook) {
            applyFreshOrderbook(res.orderbook);
          } else {
            await refreshOrderbook(payload.marketId);
          }
          if (activeViewRef.current === "user") {
            setHistoryRefreshKey((prev) => prev + 1);
          }

          const refundNote =
            res.refundedTokens > 0
              ? `Refunded ${formatCents(res.refundedTokens)} in Trading Tokens.`
              : `Restored ${formatShares(res.restoredShares)} ${res.positionType} shares.`;
          return `Order cancelled. ${refundNote}`;
        },
      );
    },
    [applyFreshOrderbook, executeMarketMutation, refreshOrderbook],
  );

  const handleRedeemShares = useCallback(
    async (marketId: string): Promise<void> => {
      await executeMarketMutation(
        marketId,
        "Locking market & redeeming winning shares…",
        async (token) => {
          setRedeemingMarketId(marketId);
          try {
            const res = await redeemShares(token, { marketId });
            setProfile(res.updatedUser);
            setPositions((prev) =>
              removePositionFromList(prev, res.marketId, res.resolution),
            );
            return `Redeemed ${formatShares(res.redeemedQty)} winning ${res.resolution} shares for ${formatCents(res.payout)} in Trading Tokens.`;
          } finally {
            setRedeemingMarketId(null);
          }
        },
      );
    },
    [executeMarketMutation],
  );

  const handleRefreshAccount = useCallback(async () => {
    const currentMarketId = selectedMarketIdRef.current;
    try {
      const [bundle, ordersResult] = await Promise.all([
        fetchAccountBundle(),
        currentMarketId
          ? fetchMarketOpenOrders(currentMarketId)
              .then((orders) => ({ ok: true as const, orders }))
              .catch((err: unknown) => ({ ok: false as const, err }))
          : Promise.resolve(null),
      ]);

      if (ordersResult?.ok && selectedMarketIdRef.current === currentMarketId) {
        setSelectedMarketOrders(ordersResult.orders);
      }

      if (!bundle) {
        setFeedback({
          kind: "error",
          text: claimsRef.current
            ? "Session token unavailable. Please reconnect your wallet."
            : "Please connect your wallet first.",
        });
        return;
      }

      applyAccountBundle(bundle);

      const firstError =
        bundle.error ??
        (ordersResult && !ordersResult.ok ? ordersResult.err : null);
      if (firstError) {
        setFeedback({ kind: "error", text: getApiErrorMessage(firstError) });
        return;
      }

      setApiOnline(true);
      setFeedback((prev) => (prev?.kind === "error" ? null : prev));
    } catch (err) {
      setFeedback({ kind: "error", text: getApiErrorMessage(err) });
    }
  }, [applyAccountBundle, fetchAccountBundle, fetchMarketOpenOrders]);

  const handleUpdateUsername = useCallback(
    async (username: string | null): Promise<UserProfile> => {
      setFeedback(null);
      const hadProfile = effectiveProfileRef.current !== null;

      try {
        const token = await getAccessToken();
        if (!token) {
          throw new Error(
            claimsRef.current
              ? "Session token unavailable. Please reconnect your wallet."
              : "Please connect your wallet first.",
          );
        }

        const updated = await updateUsername(token, username);
        setProfile(updated);
        setApiOnline(true);
        setFeedback({
          kind: "success",
          text: updated.username
            ? `Username updated to "${updated.username}".`
            : "Username cleared.",
        });

        if (!hadProfile) {
          const currentMarketId = selectedMarketIdRef.current;
          const [positionsResult, ordersResult] = await Promise.allSettled([
            getPositions(token),
            currentMarketId
              ? fetchMarketOpenOrders(currentMarketId)
              : Promise.resolve(null),
          ]);
          if (positionsResult.status === "fulfilled") {
            setPositions(positionsResult.value);
          }
          if (
            ordersResult.status === "fulfilled" &&
            ordersResult.value &&
            selectedMarketIdRef.current === currentMarketId
          ) {
            setSelectedMarketOrders(ordersResult.value);
          }
        }

        return updated;
      } catch (err) {
        const msg = getApiErrorMessage(err);
        setFeedback({ kind: "error", text: msg });
        throw err;
      }
    },
    [fetchMarketOpenOrders, getAccessToken],
  );

  const handleOpenMarketFromPanel = useCallback((marketId: string) => {
    setSelectedMarketId(marketId);
    setActiveView("markets");
  }, []);

  const selectedMarket = useMemo(
    () => markets.find((m) => m.id === selectedMarketId) ?? null,
    [markets, selectedMarketId],
  );

  const activeOrderbook = useMemo(() => {
    if (!selectedMarketId) {
      return null;
    }
    if (orderbookState.data?.marketId === selectedMarketId) {
      return orderbookState.data;
    }
    if (selectedMarket) {
      return marketToOrderbookResponse(selectedMarket);
    }
    return null;
  }, [orderbookState.data, selectedMarket, selectedMarketId]);

  const orderbookLoading =
    orderbookSyncing ||
    (Boolean(selectedMarketId) && activeOrderbook === null);

  const selectedMarketLockReason = selectedMarket
    ? (lockedMarkets.get(selectedMarket.id) ?? null)
    : null;
  const isSelectedMarketLocked = selectedMarketLockReason !== null;

  const displayAddress =
    effectiveProfile?.address ?? getFallbackWalletAddress(claims);

  const showBonusWelcomeBanner = Boolean(
    isConnected &&
      effectiveProfile &&
      effectiveProfile.bonusBalance > 0 &&
      dismissedBonusUserId !== effectiveProfile.id,
  );

  return (
    <div className="pm-app">
      <Header
        activeView={activeView}
        isConnected={isConnected}
        authLoading={authLoading}
        connecting={connecting}
        tradeTokenBalance={effectiveProfile?.tradeTokenBalance ?? null}
        onGoHome={handleGoHome}
        onOpenUserWindow={handleOpenUserWindow}
        onPreloadUserWindow={handlePreloadUserWindow}
        onConnect={handleConnect}
      />

      <main className="pm-main">
        <div className="pm-container pm-stack">
          {apiOnline === false && (
            <div className="pm-alert pm-alert--warning" role="status">
              <span>
                API Offline: Backend API could not be reached. Market data and
                trading actions may be unavailable.
              </span>
            </div>
          )}

          {activeView === "markets" &&
            showBonusWelcomeBanner &&
            effectiveProfile && (
              <div
                className="pm-welcome-banner"
                role="region"
                aria-label="Welcome bonus notice"
              >
                <div
                  className="pm-stack-sm"
                  style={{ gap: 4, flex: "1 1 360px" }}
                >
                  <div className="pm-row" style={{ gap: 8, flexWrap: "wrap" }}>
                    <span className="pm-badge pm-badge--yes">
                      Welcome Bonus
                    </span>
                    <strong className="text-sm text-ink">
                      {effectiveProfile.bonusBalance >= 10000
                        ? "100 Bonus Trading Tokens ($100.00) Ready for Betting"
                        : `${formatTokens(effectiveProfile.bonusBalance)} Bonus Trading Tokens (${formatCents(effectiveProfile.bonusBalance)}) Active`}
                    </strong>
                  </div>
                  <p className="text-xs text-secondary">
                    {effectiveProfile.bonusBalance >= 10000
                      ? "You have 100 bonus trading tokens ($100.00) for betting on open markets. Bonus tokens stay for betting, and any profits you win (plus any added USDT) can be sent to your wallet as USDT anytime."
                      : `Your remaining ${formatTokens(effectiveProfile.bonusBalance)} bonus trading tokens (from your $100.00 welcome bonus) are ready for betting. Any profits you win and any added USDT can be sent to your wallet as USDT anytime.`}
                  </p>
                </div>
                <div className="pm-row" style={{ gap: 8 }}>
                  <button
                    type="button"
                    className="pm-btn pm-btn--secondary pm-btn--sm"
                    onClick={() => handleOpenUserWallet({ tab: "add" })}
                  >
                    Add / Send USDT
                  </button>
                  <button
                    type="button"
                    className="pm-btn pm-btn--ghost pm-btn--xs"
                    aria-label="Dismiss welcome banner"
                    onClick={() => setDismissedBonusUserId(effectiveProfile.id)}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}

          {feedback && (
            <div
              className={`pm-alert ${
                feedback.kind === "success"
                  ? "pm-alert--success"
                  : feedback.kind === "error"
                    ? "pm-alert--error"
                    : "pm-alert--info"
              }`}
              role="status"
            >
              <span>{feedback.text}</span>
              <button
                type="button"
                className="pm-btn pm-btn--ghost pm-btn--xs"
                aria-label="Dismiss message"
                onClick={() => setFeedback(null)}
              >
                Dismiss
              </button>
            </div>
          )}

          {activeView === "markets" && (
            <>
              <MarketList
                markets={markets}
                selectedMarketId={selectedMarketId}
                loading={marketsLoading}
                refreshing={marketsRefreshing}
                onSelectMarket={setSelectedMarketId}
                onRefresh={handleRefreshMarketsClick}
              />

              <hr className="pm-divider" />

              <section
                className="pm-workspace"
                aria-label="Selected Market Workspace"
              >
                <div className="pm-workspace-main">
                  <Orderbook
                    market={selectedMarket}
                    orderbook={activeOrderbook}
                    loading={orderbookLoading}
                    positions={effectivePositions}
                    isConnected={isConnected}
                    redeeming={
                      Boolean(selectedMarket) &&
                      redeemingMarketId === selectedMarket?.id
                    }
                    isOrderbookLocked={isSelectedMarketLocked}
                    orderbookLockReason={selectedMarketLockReason}
                    onSelectPrice={handleSelectOrderbookPrice}
                    onRedeem={handleRedeemShares}
                    onRefresh={handleRefreshOrderbookClick}
                  />
                </div>

                <aside className="pm-workspace-side">
                  <TradePanel
                    market={selectedMarket}
                    orderbook={activeOrderbook}
                    positions={effectivePositions}
                    openOrders={effectiveSelectedMarketOrders}
                    tradeTokenBalance={
                      effectiveProfile?.tradeTokenBalance ?? null
                    }
                    withdrawableBalance={
                      effectiveProfile?.withdrawableBalance ?? null
                    }
                    bonusBalance={effectiveProfile?.bonusBalance ?? null}
                    isConnected={isConnected}
                    isOrderbookLocked={isSelectedMarketLocked}
                    orderbookLockReason={selectedMarketLockReason}
                    tab={tradeTab}
                    side={tradeSide}
                    amountInput={tradeAmountInput}
                    priceInput={tradePriceInput}
                    onTabChange={setTradeTab}
                    onSideChange={setTradeSide}
                    onAmountInputChange={setTradeAmountInput}
                    onPriceInputChange={setTradePriceInput}
                    onSubmitBuy={handleBuy}
                    onSubmitSell={handleSell}
                    onSubmitSplit={handleSplit}
                    onSubmitMerge={handleMerge}
                    onCancelOrder={handleCancelOrder}
                    onOpenUserWallet={handleOpenUserWallet}
                    onConnect={handleConnect}
                  />
                </aside>
              </section>
            </>
          )}

          {activeView === "user" && (
            <Suspense
              fallback={
                <div className="pm-card">
                  <div className="pm-empty-state">
                    Loading account workspace…
                  </div>
                </div>
              }
            >
              <UserWindow
                key={userSessionId ?? "disconnected"}
                isConnected={isConnected}
                address={displayAddress}
                profile={effectiveProfile}
                positions={effectivePositions}
                markets={markets}
                selectedMarketId={selectedMarketId}
                orderbook={activeOrderbook}
                orderbookLoading={orderbookLoading}
                redeemingMarketId={redeemingMarketId}
                lockedMarkets={lockedMarkets}
                historyRefreshKey={historyRefreshKey}
                disconnecting={disconnecting}
                initialWalletTab={userWalletPrefill.initialTab}
                suggestedAmountCents={userWalletPrefill.suggestedAmountCents}
                walletTransferKey={userWalletPrefill.instanceKey}
                getAccessToken={getAccessToken}
                onSelectMarket={setSelectedMarketId}
                onRefreshOrderbook={handleRefreshOrderbookClick}
                onUpdateUsername={handleUpdateUsername}
                onAddUsdt={handleAddUsdt}
                onSendUsdt={handleSendUsdt}
                onRefundPendingWithdraw={handleRefundPendingWithdraw}
                onCancelOrder={handleCancelOrder}
                onRedeemShares={handleRedeemShares}
                onOpenMarket={handleOpenMarketFromPanel}
                onConnect={handleConnect}
                onDisconnect={handleDisconnect}
                onRefreshAccount={handleRefreshAccount}
              />
            </Suspense>
          )}
        </div>
      </main>

      {walletPicker.open && (
        <Suspense fallback={null}>
          <WalletSelectorModal
            open={walletPicker.open}
            purpose={walletPicker.purpose}
            wallets={walletPicker.wallets}
            submitting={connecting}
            onSelect={handleWalletPickerSelect}
            onClose={handleWalletPickerClose}
          />
        </Suspense>
      )}
    </div>
  );
}

export default App;
