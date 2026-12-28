import { useCallback, useEffect, useState } from "react";
import { Header, type AppTab } from "./components/Header";
import { MarketList } from "./components/MarketList";
import { Orderbook } from "./components/Orderbook";
import { PortfolioPanel } from "./components/PortfolioPanel";
import {
  type ConvertActionResult,
  TokenConverterModal,
} from "./components/TokenConverter";
import { TradePanel, type TradeTab } from "./components/TradePanel";
import { useSupabase } from "./hooks/useSupabase";
import { useUser } from "./hooks/useUser";
import {
  buyOrder,
  cancelOrder,
  convertTokens,
  getApiErrorMessage,
  getHealth,
  getHistory,
  getMarkets,
  getMe,
  getOrderbook,
  getPositions,
  mergeShares,
  redeemShares,
  sellOrder,
  splitShares,
} from "./lib/api";
import { formatCents, formatShares } from "./lib/format";
import type {
  BookSide,
  BuyOrderPayload,
  CancelOrderPayload,
  ConvertDirectionInput,
  ConvertPayload,
  Market,
  MarketOrderbookResponse,
  OrderHistoryItem,
  Position,
  PositionType,
  SellOrderPayload,
  SplitMergePayload,
  UserProfile,
} from "./types/market";

interface SolanaPublicKeyLike {
  toBase58: () => string;
}

interface SolanaWalletLike {
  signIn?: (...inputs: unknown[]) => Promise<unknown>;
  signMessage?: (message: Uint8Array, encoding?: string) => Promise<unknown>;
  connect?: () => Promise<unknown>;
  publicKey?: SolanaPublicKeyLike | null;
}

interface WindowWithSolana extends Window {
  solana?: SolanaWalletLike;
  phantom?: { solana?: SolanaWalletLike };
  solflare?: SolanaWalletLike;
  braveSolana?: SolanaWalletLike;
}

interface FeedbackBanner {
  kind: "success" | "error" | "info";
  text: string;
}

interface ConverterModalState {
  open: boolean;
  initialDirection: ConvertDirectionInput;
  suggestedAmountCents: number | null;
  instanceKey: number;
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

function mergeOpenAndPartialOrders(
  openOrders: OrderHistoryItem[],
  partialOrders: OrderHistoryItem[],
): OrderHistoryItem[] {
  const byId = new Map<string, OrderHistoryItem>();
  for (const order of openOrders) {
    byId.set(order.id, order);
  }
  for (const order of partialOrders) {
    byId.set(order.id, order);
  }
  return Array.from(byId.values()).sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
}

function App() {
  const supabase = useSupabase();
  const { claims, loading: authLoading } = useUser();

  const [activeTab, setActiveTab] = useState<AppTab>("markets");
  const [apiOnline, setApiOnline] = useState<boolean | null>(null);
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(null);

  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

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

  const [converterModal, setConverterModal] = useState<ConverterModalState>({
    open: false,
    initialDirection: "usdt_to_token",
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

  const fetchAccountBundle = useCallback(async () => {
    const token = await getAccessToken();
    if (!token) {
      return null;
    }
    const [meRes, positionsRes] = await Promise.all([
      getMe(token),
      getPositions(token),
    ]);
    return {
      profile: meRes,
      positions: positionsRes,
    };
  }, [getAccessToken]);

  const fetchMarketOpenOrders = useCallback(
    async (marketId: string): Promise<OrderHistoryItem[]> => {
      if (!marketId) {
        return [];
      }
      const token = await getAccessToken();
      if (!token) {
        return [];
      }
      const [openRes, partialRes] = await Promise.all([
        getHistory(token, { marketId, status: "Open", limit: 100 }),
        getHistory(token, { marketId, status: "Partial", limit: 100 }),
      ]);
      return mergeOpenAndPartialOrders(openRes.orders, partialRes.orders);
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
            setProfile(bundle.profile);
            setPositions(bundle.positions);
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
        if (!active || !bundle) {
          return;
        }
        setProfile(bundle.profile);
        setPositions(bundle.positions);
        setApiOnline(true);
      })
      .catch((err) => {
        if (active) {
          setFeedback({ kind: "error", text: getApiErrorMessage(err) });
        }
      });

    return () => {
      active = false;
    };
  }, [claims, fetchAccountBundle]);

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

  const handleOpenConverter = (options?: {
    direction?: ConvertDirectionInput;
    suggestedAmountCents?: number | null;
  }) => {
    setConverterModal((prev) => ({
      open: true,
      initialDirection: options?.direction ?? "usdt_to_token",
      suggestedAmountCents: options?.suggestedAmountCents ?? null,
      instanceKey: prev.instanceKey + 1,
    }));
  };

  const handleCloseConverter = () => {
    setConverterModal((prev) => ({ ...prev, open: false }));
  };

  const handleConnect = async () => {
    setFeedback(null);

    const win = window as WindowWithSolana;
    const detectedWallet =
      win.solana ?? win.phantom?.solana ?? win.solflare ?? win.braveSolana;

    if (
      !detectedWallet ||
      (typeof detectedWallet.signIn !== "function" &&
        typeof detectedWallet.signMessage !== "function")
    ) {
      setFeedback({
        kind: "error",
        text: "No Solana wallet extension found. Install Phantom, Solflare, or another Solana wallet browser extension and refresh to connect.",
      });
      return;
    }

    setConnecting(true);
    try {
      if (
        typeof detectedWallet.signIn !== "function" &&
        !detectedWallet.publicKey?.toBase58 &&
        typeof detectedWallet.connect === "function"
      ) {
        await detectedWallet.connect();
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

      const credentials =
        win.solana === detectedWallet
          ? {
              chain: "solana" as const,
              statement: "Sign in to Prediction Market",
            }
          : {
              chain: "solana" as const,
              statement: "Sign in to Prediction Market",
              wallet: detectedWallet as unknown as Web3SolanaWallet,
            };

      const { error } = await supabase.auth.signInWithWeb3(credentials);
      if (error) {
        setFeedback({ kind: "error", text: error.message });
      }
    } catch (err) {
      const msg = getApiErrorMessage(err);
      const isMissingWallet =
        msg.includes("No compatible Solana wallet") ||
        msg.includes("window.solana");
      setFeedback({
        kind: "error",
        text: isMissingWallet
          ? "No Solana wallet extension found. Install Phantom, Solflare, or another Solana wallet extension and refresh to connect."
          : msg,
      });
    } finally {
      setConnecting(false);
    }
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
      setProfile(null);
      setPositions([]);
      setSelectedMarketOrders([]);
      setConverterModal((prev) => ({ ...prev, open: false }));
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

  const handleConvertTokens = async (
    payload: ConvertPayload,
  ): Promise<ConvertActionResult> => {
    setFeedback(null);
    const token = await getAccessToken();
    if (!token) {
      const msg = "Please connect your wallet first.";
      setFeedback({ kind: "error", text: msg });
      return { ok: false, error: msg };
    }

    try {
      const res = await convertTokens(token, payload);
      setProfile(res.updatedUser);
      const summary =
        res.direction === "UsdtToTradeToken"
          ? `Converted ${formatCents(res.amount)} USDT → ${formatCents(res.amount)} Trade Tokens.`
          : `Converted ${formatCents(res.amount)} Trade Tokens → ${formatCents(res.amount)} USDT.`;
      setFeedback({ kind: "success", text: summary });
      await refreshWorkspace();
      return { ok: true };
    } catch (err) {
      const msg = getApiErrorMessage(err);
      return { ok: false, error: msg };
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
        summaryText += `filled ${formatShares(res.filledQty)} ${sideLabel} shares for ${formatCents(res.actualCost)} in Trade Tokens.`;
      } else if (res.filledQty > 0) {
        summaryText += `filled ${formatShares(res.filledQty)} shares for ${formatCents(res.actualCost)} in Trade Tokens; ${formatShares(res.remainingQty)} resting on book.`;
      } else {
        summaryText += `${formatShares(payload.amount)} ${sideLabel} shares resting at ${payload.price}¢.`;
      }
      if (res.refund > 0) {
        summaryText += ` Refunded ${formatCents(res.refund)} Trade Tokens price improvement.`;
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
        summaryText += `sold ${formatShares(res.filledQty)} ${payload.type} shares for ${formatCents(res.proceeds)} in Trade Tokens.`;
      } else if (res.filledQty > 0) {
        summaryText += `sold ${formatShares(res.filledQty)} shares for ${formatCents(res.proceeds)} in Trade Tokens; ${formatShares(res.remainingQty)} resting on book.`;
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
        text: `Split ${formatCents(payload.amount * 100)} Trade Tokens into ${formatShares(payload.amount)} Yes + ${formatShares(payload.amount)} No shares.`,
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
        text: `Merged ${formatShares(payload.amount)} Yes + No share pairs for ${formatCents(payload.amount * 100)} in Trade Tokens.`,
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
          ? `Refunded ${formatCents(res.refundedTokens)} in Trade Tokens.`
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
        text: `Redeemed ${formatShares(res.redeemedQty)} winning ${res.resolution} shares for ${formatCents(res.payout)} in Trade Tokens.`,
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
      const bundle = await fetchAccountBundle();
      if (bundle) {
        setProfile(bundle.profile);
        setPositions(bundle.positions);
      }
      if (selectedMarketId) {
        const orders = await fetchMarketOpenOrders(selectedMarketId);
        setSelectedMarketOrders(orders);
      }
    } catch (err) {
      setFeedback({ kind: "error", text: getApiErrorMessage(err) });
    }
  };

  const handleOpenMarketFromPanel = (marketId: string) => {
    setSelectedMarketId(marketId);
    setActiveTab("markets");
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

  return (
    <div className="pm-app">
      <Header
        activeTab={activeTab}
        onTabChange={setActiveTab}
        isConnected={isConnected}
        authLoading={authLoading}
        connecting={connecting}
        disconnecting={disconnecting}
        address={displayAddress}
        usdtBalance={effectiveProfile?.usdtBalance ?? null}
        tradeTokenBalance={effectiveProfile?.tradeTokenBalance ?? null}
        apiOnline={apiOnline}
        onConnect={handleConnect}
        onDisconnect={handleDisconnect}
        onOpenConverter={() => handleOpenConverter()}
      />

      <main className="pm-main">
        <div className="pm-container pm-stack">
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

          {activeTab === "markets" && (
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
                    usdtBalance={effectiveProfile?.usdtBalance ?? null}
                    isConnected={isConnected}
                    tab={tradeTab}
                    side={tradeSide}
                    priceInput={tradePriceInput}
                    onTabChange={setTradeTab}
                    onSideChange={setTradeSide}
                    onPriceInputChange={setTradePriceInput}
                    onSubmitBuy={handleBuy}
                    onSubmitSell={handleSell}
                    onSubmitSplit={handleSplit}
                    onSubmitMerge={handleMerge}
                    onCancelOrder={handleCancelOrder}
                    onOpenConverter={handleOpenConverter}
                    onConnect={handleConnect}
                  />
                </aside>
              </section>
            </>
          )}

          {activeTab === "portfolio" && (
            <PortfolioPanel
              isConnected={isConnected}
              profile={effectiveProfile}
              positions={effectivePositions}
              historyRefreshKey={historyRefreshKey}
              getAccessToken={getAccessToken}
              onConvertTokens={handleConvertTokens}
              onCancelOrder={handleCancelOrder}
              onRedeemShares={handleRedeemShares}
              onOpenMarket={handleOpenMarketFromPanel}
              onConnect={handleConnect}
              onRefreshAccount={handleRefreshAccount}
            />
          )}
        </div>
      </main>

      <TokenConverterModal
        key={converterModal.instanceKey}
        open={converterModal.open}
        isConnected={isConnected}
        usdtBalance={effectiveProfile?.usdtBalance ?? null}
        tradeTokenBalance={effectiveProfile?.tradeTokenBalance ?? null}
        initialDirection={converterModal.initialDirection}
        suggestedAmountCents={converterModal.suggestedAmountCents}
        onConvert={handleConvertTokens}
        onConnect={handleConnect}
        onClose={handleCloseConverter}
      />
    </div>
  );
}

export default App;
