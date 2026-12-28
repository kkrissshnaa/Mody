import { formatAddress, formatCents } from "../lib/format";

export type AppTab = "markets" | "portfolio";

interface HeaderProps {
  activeTab: AppTab;
  onTabChange: (tab: AppTab) => void;
  isConnected: boolean;
  authLoading: boolean;
  connecting: boolean;
  disconnecting: boolean;
  address: string | null;
  usdtBalance: number | null;
  tradeTokenBalance: number | null;
  apiOnline: boolean | null;
  onConnect: () => void;
  onDisconnect: () => void;
  onOpenConverter: () => void;
}

const NAV_ITEMS: ReadonlyArray<{ id: AppTab; label: string }> = [
  { id: "markets", label: "Markets" },
  { id: "portfolio", label: "Portfolio" },
];

export function Header({
  activeTab,
  onTabChange,
  isConnected,
  authLoading,
  connecting,
  disconnecting,
  address,
  usdtBalance,
  tradeTokenBalance,
  apiOnline,
  onConnect,
  onDisconnect,
  onOpenConverter,
}: HeaderProps) {
  return (
    <header className="pm-header">
      <div className="pm-container pm-header-inner">
        <div className="pm-row">
          <button
            type="button"
            className="pm-brand"
            style={{ background: "transparent", border: 0, padding: 0 }}
            onClick={() => onTabChange("markets")}
          >
            <span className="pm-brand-mark" aria-hidden="true">
              PM
            </span>
            <span className="pm-brand-title">Prediction Market</span>
          </button>

          {apiOnline === false && (
            <span
              className="pm-badge pm-badge--partial"
              title="Backend API could not be reached"
            >
              API Offline
            </span>
          )}
        </div>

        <nav className="pm-nav" aria-label="Primary navigation">
          {NAV_ITEMS.map((item) => {
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`pm-nav-tab${isActive ? " pm-nav-tab--active" : ""}`}
                aria-current={isActive ? "page" : undefined}
                onClick={() => onTabChange(item.id)}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="pm-header-actions">
          {authLoading ? (
            <span className="text-xs text-muted">Checking wallet…</span>
          ) : !isConnected ? (
            <button
              type="button"
              className="pm-btn pm-btn--primary pm-btn--sm"
              onClick={onConnect}
              disabled={connecting}
            >
              {connecting ? "Connecting…" : "Connect Wallet"}
            </button>
          ) : (
            <>
              <div
                className="pm-balance-pill pm-balance-pill--tokens"
                title="Available Trade Tokens (used for trading & splits)"
              >
                <span>
                  {tradeTokenBalance !== null
                    ? formatCents(tradeTokenBalance)
                    : "—"}
                </span>
                <span className="text-xs text-yes font-medium">
                  Trade Tokens
                </span>
              </div>

              <div className="pm-balance-pill" title="Available USDT Balance">
                <span>
                  {usdtBalance !== null ? formatCents(usdtBalance) : "—"}
                </span>
                <span className="text-xs text-muted font-medium">USDT</span>
              </div>

              <button
                type="button"
                className="pm-btn pm-btn--secondary pm-btn--sm"
                onClick={onOpenConverter}
              >
                Convert
              </button>

              <div
                className="pm-wallet-chip"
                title={address ?? "Connected Solana wallet"}
              >
                <span className="mono text-xs">
                  {address ? formatAddress(address) : "Connected"}
                </span>
              </div>

              <button
                type="button"
                className="pm-btn pm-btn--secondary pm-btn--sm"
                onClick={onDisconnect}
                disabled={disconnecting}
              >
                {disconnecting ? "Disconnecting…" : "Disconnect"}
              </button>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
