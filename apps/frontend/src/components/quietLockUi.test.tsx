/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  Market,
  MarketOrderbookResponse,
  OrderHistoryItem,
  Position,
  UserProfile,
} from "../types/market";
import { Orderbook } from "./Orderbook";
import { UserWindow } from "./PortfolioPanel";
import { TradePanel } from "./TradePanel";

const SAMPLE_MARKET: Market = {
  id: "mkt-1",
  title: "Will ETH surpass $5k?",
  description: "Resolves Yes if ETH trades >= $5k.",
  resolutionDescription: "Spot close price check.",
  yesOrderbook: {
    bids: [{ price: 45, qty: 10, orderCount: 1 }],
    asks: [{ price: 55, qty: 12, orderCount: 1 }],
    bestBid: 45,
    bestAsk: 55,
  },
  noOrderbook: {
    bids: [{ price: 45, qty: 8, orderCount: 1 }],
    asks: [{ price: 55, qty: 9, orderCount: 1 }],
    bestBid: 45,
    bestAsk: 55,
  },
  totalQty: 25,
  orderCount: 4,
  resolution: null,
  creatorId: null,
  createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-20T00:00:00.000Z",
};

const SAMPLE_BOOK: MarketOrderbookResponse = {
  marketId: "mkt-1",
  resolution: null,
  totalQty: 25,
  yes: SAMPLE_MARKET.yesOrderbook,
  no: SAMPLE_MARKET.noOrderbook,
};

const SAMPLE_PROFILE: UserProfile = {
  id: "user-1",
  address: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
  username: "trader",
  tradeTokenBalance: 15000,
  bonusBalance: 10000,
  withdrawableBalance: 5000,
  bonusGranted: true,
};

const SAMPLE_POSITIONS: Position[] = [
  {
    id: "pos-1",
    userId: "user-1",
    marketId: "mkt-1",
    type: "Yes",
    qty: 10,
    market: SAMPLE_MARKET,
  },
];

const SAMPLE_OPEN_ORDERS: OrderHistoryItem[] = [
  {
    id: "ord-1",
    orderType: "Buy",
    positionType: "Yes",
    status: "Open",
    qty: 5,
    filledQty: 0,
    price: 45,
    userId: "user-1",
    marketId: "mkt-1",
    createdAt: "2026-12-30T10:00:00.000Z",
    updatedAt: "2026-12-30T10:00:00.000Z",
    market: SAMPLE_MARKET,
  },
];

const FORBIDDEN_LOCK_TEXT = [
  "Orderbook Locked",
  "Orderbook locked",
  "Locked…",
  "pm-badge--locked",
  "pm-alert--lock",
  "pm-orderbook--locked",
  "pm-ticket--locked",
  "Shares Locked",
];

function assertNoLockUiText(html: string): void {
  for (const forbidden of FORBIDDEN_LOCK_TEXT) {
    assert.equal(
      html.includes(forbidden),
      false,
      `Expected rendered HTML not to contain "${forbidden}"`,
    );
  }
  assert.equal(
    />Locked</.test(html),
    false,
    'Expected rendered HTML not to contain ">Locked<"',
  );
}

describe("Silent orderbook lock UI", () => {
  it("keeps Orderbook controls disabled while locked without showing lock notices or badges", () => {
    const html = renderToStaticMarkup(
      <Orderbook
        market={SAMPLE_MARKET}
        orderbook={SAMPLE_BOOK}
        loading={false}
        positions={SAMPLE_POSITIONS}
        isConnected={true}
        redeeming={false}
        isOrderbookLocked={true}
        onSelectPrice={() => {}}
        onRedeem={() => {}}
        onRefresh={() => {}}
      />,
    );

    assertNoLockUiText(html);
    assert.match(html, />Refresh Book</);
    assert.match(html, /disabled=""/);
    assert.match(html, /Click any price level to populate trade price/);
  });

  it("keeps TradePanel submit and cancel buttons silently disabled while locked", () => {
    const html = renderToStaticMarkup(
      <TradePanel
        market={SAMPLE_MARKET}
        orderbook={SAMPLE_BOOK}
        positions={SAMPLE_POSITIONS}
        openOrders={SAMPLE_OPEN_ORDERS}
        tradeTokenBalance={SAMPLE_PROFILE.tradeTokenBalance}
        withdrawableBalance={SAMPLE_PROFILE.withdrawableBalance}
        bonusBalance={SAMPLE_PROFILE.bonusBalance}
        isConnected={true}
        isOrderbookLocked={true}
        tab="sell"
        side="Yes"
        amountInput="5"
        priceInput="55"
        onTabChange={() => {}}
        onSideChange={() => {}}
        onAmountInputChange={() => {}}
        onPriceInputChange={() => {}}
        onSubmitBuy={async () => true}
        onSubmitSell={async () => true}
        onSubmitSplit={async () => true}
        onSubmitMerge={async () => true}
        onCancelOrder={async () => {}}
        onOpenUserWallet={() => {}}
        onConnect={() => {}}
      />,
    );

    assertNoLockUiText(html);
    assert.match(html, /Shares Sold/);
    assert.match(html, />Sell Yes @ 55¢</);
    assert.match(html, />Cancel</);
    assert.match(html, /type="submit"[^>]*disabled=""/);
  });

  it("keeps UserWindow controls silently disabled when locked and retains Betting Bonus card", () => {
    const resolvedMarket: Market = {
      ...SAMPLE_MARKET,
      resolution: "Yes",
    };
    const winningPosition: Position = {
      ...SAMPLE_POSITIONS[0]!,
      market: resolvedMarket,
    };

    const html = renderToStaticMarkup(
      <UserWindow
        isConnected={true}
        address={SAMPLE_PROFILE.address}
        profile={SAMPLE_PROFILE}
        positions={[winningPosition]}
        markets={[resolvedMarket]}
        selectedMarketId={resolvedMarket.id}
        orderbook={{ ...SAMPLE_BOOK, resolution: "Yes" }}
        orderbookLoading={false}
        redeemingMarketId={null}
        lockedMarkets={new Map([[resolvedMarket.id, "redeem"]])}
        historyRefreshKey={0}
        disconnecting={false}
        getAccessToken={async () => null}
        onSelectMarket={() => {}}
        onRefreshOrderbook={() => {}}
        onUpdateUsername={async () => SAMPLE_PROFILE}
        onAddUsdt={async () => ({ ok: true })}
        onSendUsdt={async () => ({ ok: true })}
        onRefundPendingWithdraw={async () => {}}
        onCancelOrder={async () => {}}
        onRedeemShares={async () => {}}
        onOpenMarket={() => {}}
        onConnect={() => {}}
        onDisconnect={() => {}}
        onRefreshAccount={async () => {}}
      />,
    );

    assertNoLockUiText(html);
    assert.match(html, /Betting Bonus \(Non-Transferable\)/);
    assert.match(html, />Refresh</);
    assert.match(html, />Redeem \$10\.00</);
    assert.match(html, /disabled=""/);
  });
});
