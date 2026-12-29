import { useCallback, useEffect, useRef, useState } from "react";
import { Header, type AppView } from "./components/Header";
import { MarketList } from "./components/MarketList";
import { Orderbook } from "./components/Orderbook";
import { UserWindow } from "./components/PortfolioPanel";
import { TradePanel, type TradeTab } from "./components/TradePanel";
import {
  WalletSelectorModal,
  type WalletSelectionPurpose,
} from "./components/WalletSelectorModal";
import {
  type WalletActionResult,
  type WalletTransferTab,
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
  const effectiveProfile = isConnected ? profile : null;
  const effectivePositions = isConnected ? positions : [];
  const effectiveSelectedMarketOrders = isConnected ? selectedMarketOrders : [];

  const getAccessToken = useCallback(async (): Promise<string | null> => {
    const { data, error } = await supabase.auth.getSession();
    if (error) {
      return null;
    }
    return data.session?.access_token ?? null;
  }, [supabase]);

  const fetchAccountBundle = useCallback(async (): Promise<AccountBundle | null> => {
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
    setMarkets(list);
    setSelectedMarketId((prev) => {
      if (prev && list.some((m) => m.id === prev)) {
        return prev;
      }
      return list.find((m) => m.resolution === null)?.id ?? list[0]?.id ?? "";
    });
    return list;
  }, []);

  const refreshOrderbook = useCallback(async (marketId: string) => {
    if (!marketId) {
      return;
    }
    const book = await getOrderbook(marketId);
    setOrderbookState({ marketId, data: book });
  }, []);

  const refreshWorkspace = useCallback(
    async (marketId?: string) => {
      const targetMarketId = marketId ?? selectedMarketId;
      const tasks: Promise<unknown>[] = [refreshMarkets()];
      if (targetMarketId) {
        tasks.push(refreshOrderbook(targetMarketId));
      }
      if (claims) {
        tasks.push(
          fetchAccountBundle().then((bundle) => {
            if (!bundle) return;
            applyAccountBundle(bundle);
            if (bundle.error) {
              throw bundle.error;
            }
          }),
        );
        if (targetMarketId) {
          tasks.push(
            fetchMarketOpenOrders(targetMarketId).then((orders) => {
              setSelectedMarketOrders(orders);
            }),
          );
        }
        setHistoryRefreshKey((prev) => prev + 1);
      }
      await Promise.all(tasks);
    },
    [
      applyAccountBundle,
      claims,
      fetchAccountBundle,
      fetchMarketOpenOrders,
      refreshMarkets,
      refreshOrderbook,
      selectedMarketId,
    ],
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
          setMarkets(list);
          setSelectedMarketId((prev) => {
            if (prev && list.some((m) => m.id === prev)) {
              return prev;
            }
            return (
              list.find((m) => m.resolution === null)?.id ?? list[0]?.id ?? ""
            );
          });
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
  }, []);

  useEffect(() => {
    if (!claims) {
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
  }, [applyAccountBundle, claims, fetchAccountBundle]);

  useEffect(() => {
    if (!selectedMarketId) {
      return;
    }

    let active = true;

    getOrderbook(selectedMarketId)
      .then((book) => {
        if (active) {
          setOrderbookState({ marketId: selectedMarketId, data: book });
        }
      })
      .catch(() => {
        if (active) {
          setOrderbookState({ marketId: selectedMarketId, data: null });
        }
      });

    return () => {
      active = false;
    };
  }, [selectedMarketId]);

  useEffect(() => {
    if (!claims || !selectedMarketId) {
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
  }, [claims, fetchMarketOpenOrders, selectedMarketId]);

  const handleOpenUserWallet = (options?: {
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
  };

  const handleOpenUserWindow = () => {
    if (activeView === "user") {
      return;
    }
    setUserWalletPrefill((prev) => ({
      initialTab: "add",
      suggestedAmountCents: null,
      instanceKey: prev.instanceKey + 1,
    }));
    setActiveView("user");
  };

  const handleGoHome = () => {
    setActiveView("markets");
  };

  const connectWithDetectedWallet = async (
    selectedWallet: DetectedSolanaWallet,
  ) => {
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
  };

  const askUserForWallet = (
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
  };

  const handleWalletPickerSelect = (wallet: DetectedSolanaWallet) => {
    const resolver = walletChoiceResolverRef.current;
    walletChoiceResolverRef.current = null;
    setWalletPicker((prev) => ({ ...prev, open: false }));

    if (resolver) {
      resolver(wallet);
      return;
    }

    void connectWithDetectedWallet(wallet);
  };

  const handleWalletPickerClose = () => {
    const resolver = walletChoiceResolverRef.current;
    walletChoiceResolverRef.current = null;
    setWalletPicker((prev) => ({ ...prev, open: false }));
    if (resolver) {
      resolver(null);
    }
  };

  const handleConnect = async () => {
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
  };

  const handleDisconnect = async () => {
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
  };

  const handleRefreshMarketsClick = async () => {
    setMarketsRefreshing(true);
    try {
      await refreshMarkets();
      if (selectedMarketId) {
        await refreshOrderbook(selectedMarketId);
      }
      setApiOnline(true);
      setFeedback((prev) => (prev?.kind === "error" ? null : prev));
    } catch (err) {
      setFeedback({ kind: "error", text: getApiErrorMessage(err) });
    } finally {
      setMarketsRefreshing(false);
    }
  };

  const handleRefreshOrderbookClick = async () => {
    if (!selectedMarketId) {
      return;
    }
    setOrderbookSyncing(true);
    try {
      await refreshOrderbook(selectedMarketId);
      if (claims) {
        const orders = await fetchMarketOpenOrders(selectedMarketId);
        setSelectedMarketOrders(orders);
      }
    } catch (err) {
      setFeedback({ kind: "error", text: getApiErrorMessage(err) });
    } finally {
      setOrderbookSyncing(false);
    }
  };

  const handleSelectOrderbookPrice = (selection: {
    side: PositionType;
    price: number;
    bookSide: BookSide;
  }) => {
    setTradeSide(selection.side);
    setTradePriceInput(String(selection.price));
    if (tradeTab === "split" || tradeTab === "merge") {
      setTradeTab(selection.bookSide === "ask" ? "buy" : "sell");
    }
  };

  const handleAddUsdt = async (
    payload: WalletAddPayload,
  ): Promise<WalletActionResult> => {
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
      await refreshWorkspace();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: getApiErrorMessage(err) };
    }
  };

  const handleSendUsdt = async (
    payload: WalletSendPayload,
  ): Promise<WalletActionResult> => {
    setFeedback(null);
    const token = await getAccessToken();
    if (!token) {
      const msg = "Please connect your wallet first.";
      setFeedback({ kind: "error", text: msg });
      return { ok: false, error: msg };
    }

    const expectedAddress =
      effectiveProfile?.address ?? getFallbackWalletAddress(claims);
    const detectedWallets = discoverSolanaWallets();
    let targetWallet = findMatchingWallet(
      detectedWallets,
      selectedWalletId,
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
      await refreshWorkspace();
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
          await refreshWorkspace();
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
  };

  const handleRefundPendingWithdraw = async (transferId: string) => {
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
      await refreshWorkspace();
    } catch (err) {
      setFeedback({ kind: "error", text: getApiErrorMessage(err) });
    }
  };

  const handleBuy = async (payload: BuyOrderPayload): Promise<boolean> => {
    setFeedback(null);
    const token = await getAccessToken();
    if (!token) {
      setFeedback({ kind: "error", text: "Please connect your wallet first." });
      return false;
    }

    try {
      const res = await buyOrder(token, payload);
      setProfile(res.updatedUser);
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

      setFeedback({ kind: "success", text: summaryText });
      await refreshWorkspace(payload.marketId);
      return true;
    } catch (err) {
      setFeedback({ kind: "error", text: getApiErrorMessage(err) });
      return false;
    }
  };

  const handleSell = async (payload: SellOrderPayload): Promise<boolean> => {
    setFeedback(null);
    const token = await getAccessToken();
    if (!token) {
      setFeedback({ kind: "error", text: "Please connect your wallet first." });
      return false;
    }

    try {
      const res = await sellOrder(token, payload);
      setProfile(res.updatedUser);
      let summaryText = `Sell order ${res.status.toLowerCase()}: `;
      if (res.filledQty > 0 && res.remainingQty === 0) {
        summaryText += `sold ${formatShares(res.filledQty)} ${payload.type} shares for ${formatCents(res.proceeds)} in Trading Tokens.`;
      } else if (res.filledQty > 0) {
        summaryText += `sold ${formatShares(res.filledQty)} shares for ${formatCents(res.proceeds)} in Trading Tokens; ${formatShares(res.remainingQty)} resting on book.`;
      } else {
        summaryText += `${formatShares(payload.amount)} ${payload.type} shares resting at ${payload.price}¢.`;
      }

      setFeedback({ kind: "success", text: summaryText });
      await refreshWorkspace(payload.marketId);
      return true;
    } catch (err) {
      setFeedback({ kind: "error", text: getApiErrorMessage(err) });
      return false;
    }
  };

  const handleSplit = async (payload: SplitMergePayload): Promise<boolean> => {
    setFeedback(null);
    const token = await getAccessToken();
    if (!token) {
      setFeedback({ kind: "error", text: "Please connect your wallet first." });
      return false;
    }

    try {
      const res = await splitShares(token, payload);
      setProfile(res.updatedUser);
      setFeedback({
        kind: "success",
        text: `Split ${formatCents(payload.amount * 100)} Trading Tokens into ${formatShares(payload.amount)} Yes + ${formatShares(payload.amount)} No shares.`,
      });
      await refreshWorkspace(payload.marketId);
      return true;
    } catch (err) {
      setFeedback({ kind: "error", text: getApiErrorMessage(err) });
      return false;
    }
  };

  const handleMerge = async (payload: SplitMergePayload): Promise<boolean> => {
    setFeedback(null);
    const token = await getAccessToken();
    if (!token) {
      setFeedback({ kind: "error", text: "Please connect your wallet first." });
      return false;
    }

    try {
      const res = await mergeShares(token, payload);
      setProfile(res.updatedUser);
      setFeedback({
        kind: "success",
        text: `Merged ${formatShares(payload.amount)} Yes + No share pairs for ${formatCents(payload.amount * 100)} in Trading Tokens.`,
      });
      await refreshWorkspace(payload.marketId);
      return true;
    } catch (err) {
      setFeedback({ kind: "error", text: getApiErrorMessage(err) });
      return false;
    }
  };

  const handleCancelOrder = async (payload: CancelOrderPayload) => {
    setFeedback(null);
    const token = await getAccessToken();
    if (!token) {
      setFeedback({ kind: "error", text: "Please connect your wallet first." });
      return;
    }

    try {
      const res = await cancelOrder(token, payload);
      setProfile(res.updatedUser);
      const refundNote =
        res.refundedTokens > 0
          ? `Refunded ${formatCents(res.refundedTokens)} in Trading Tokens.`
          : `Restored ${formatShares(res.restoredShares)} ${res.positionType} shares.`;
      setFeedback({
        kind: "success",
        text: `Order cancelled. ${refundNote}`,
      });
      await refreshWorkspace(payload.marketId);
    } catch (err) {
      setFeedback({ kind: "error", text: getApiErrorMessage(err) });
    }
  };

  const handleRedeemShares = async (marketId: string) => {
    setFeedback(null);
    const token = await getAccessToken();
    if (!token) {
      setFeedback({ kind: "error", text: "Please connect your wallet first." });
      return;
    }

    setRedeemingMarketId(marketId);
    try {
      const res = await redeemShares(token, { marketId });
      setProfile(res.updatedUser);
      setFeedback({
        kind: "success",
        text: `Redeemed ${formatShares(res.redeemedQty)} winning ${res.resolution} shares for ${formatCents(res.payout)} in Trading Tokens.`,
      });
      await refreshWorkspace(marketId);
    } catch (err) {
      setFeedback({ kind: "error", text: getApiErrorMessage(err) });
    } finally {
      setRedeemingMarketId(null);
    }
  };

  const handleRefreshAccount = async () => {
    try {
      const [bundle, ordersResult] = await Promise.all([
        fetchAccountBundle(),
        selectedMarketId
          ? fetchMarketOpenOrders(selectedMarketId)
              .then((orders) => ({ ok: true as const, orders }))
              .catch((err: unknown) => ({ ok: false as const, err }))
          : Promise.resolve(null),
      ]);

      if (ordersResult?.ok) {
        setSelectedMarketOrders(ordersResult.orders);
      }

      if (!bundle) {
        setFeedback({
          kind: "error",
          text: isConnected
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
  };

  const handleUpdateUsername = async (
    username: string | null,
  ): Promise<UserProfile> => {
    setFeedback(null);
    const hadProfile = effectiveProfile !== null;

    try {
      const token = await getAccessToken();
      if (!token) {
        throw new Error(
          isConnected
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
        const [positionsResult, ordersResult] = await Promise.allSettled([
          getPositions(token),
          selectedMarketId
            ? fetchMarketOpenOrders(selectedMarketId)
            : Promise.resolve(null),
        ]);
        if (positionsResult.status === "fulfilled") {
          setPositions(positionsResult.value);
        }
        if (ordersResult.status === "fulfilled" && ordersResult.value) {
          setSelectedMarketOrders(ordersResult.value);
        }
      }

      return updated;
    } catch (err) {
      const msg = getApiErrorMessage(err);
      setFeedback({ kind: "error", text: msg });
      throw err;
    }
  };

  const handleOpenMarketFromPanel = (marketId: string) => {
    setSelectedMarketId(marketId);
    setActiveView("markets");
  };

  const selectedMarket =
    markets.find((m) => m.id === selectedMarketId) ?? null;
  const activeOrderbook =
    selectedMarketId && orderbookState.data?.marketId === selectedMarketId
      ? orderbookState.data
      : null;
  const orderbookLoading =
    orderbookSyncing ||
    (Boolean(selectedMarketId) && orderbookState.marketId !== selectedMarketId);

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
            <UserWindow
              key={
                isConnected
                  ? claims && typeof claims.sub === "string"
                    ? claims.sub
                    : "connected"
                  : "disconnected"
              }
              isConnected={isConnected}
              address={displayAddress}
              profile={effectiveProfile}
              positions={effectivePositions}
              markets={markets}
              selectedMarketId={selectedMarketId}
              orderbook={activeOrderbook}
              orderbookLoading={orderbookLoading}
              redeemingMarketId={redeemingMarketId}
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
          )}
        </div>
      </main>

      <WalletSelectorModal
        open={walletPicker.open}
        purpose={walletPicker.purpose}
        wallets={walletPicker.wallets}
        submitting={connecting}
        onSelect={handleWalletPickerSelect}
        onClose={handleWalletPickerClose}
      />
    </div>
  );
}

export default App;
