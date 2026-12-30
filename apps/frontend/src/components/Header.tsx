import { memo } from "react";
import modyLogo from "../assets/mody-logo-transparent.png";
import { formatCents } from "../lib/format";

export type AppView = "markets" | "user";

interface HeaderProps {
  activeView: AppView;
  isConnected: boolean;
  authLoading: boolean;
  connecting: boolean;
  tradeTokenBalance: number | null;
  onGoHome: () => void;
  onOpenUserWindow: () => void;
  onPreloadUserWindow?: () => void;
  onConnect: () => void;
}

export const Header = memo(function Header({
  activeView,
  isConnected,
  authLoading,
  connecting,
  tradeTokenBalance,
  onGoHome,
  onOpenUserWindow,
  onPreloadUserWindow,
  onConnect,
}: HeaderProps) {
  const isUserWindowOpen = activeView === "user";

  return (
    <header className="pm-header">
      <div className="pm-container pm-header-inner">
        <button type="button" className="pm-brand" onClick={onGoHome}>
          <img
            className="pm-brand-logo"
            src={modyLogo}
            alt=""
            aria-hidden="true"
          />
          <span className="pm-brand-title">mody</span>
        </button>

        <div className="pm-header-actions">
          {authLoading ? (
            <span className="text-xs text-muted">Checking wallet…</span>
          ) : !isConnected ? (
            <button
              type="button"
              className="pm-btn pm-btn--accent pm-btn--sm"
              onClick={onConnect}
              disabled={connecting}
            >
              {connecting ? "Connecting…" : "Connect Wallet"}
            </button>
          ) : (
            <>
              <div
                className="pm-balance-pill pm-balance-pill--tokens"
                title="Available Trading Tokens (used for trading & splits)"
              >
                <span>
                  {tradeTokenBalance !== null
                    ? formatCents(tradeTokenBalance)
                    : "—"}
                </span>
                <span className="text-xs text-yes font-medium">
                  Trading Tokens
                </span>
              </div>

              <button
                type="button"
                className={`pm-user-btn${isUserWindowOpen ? " pm-user-btn--active" : ""}`}
                aria-label="Open user window"
                aria-pressed={isUserWindowOpen}
                title="Open user window"
                onMouseEnter={onPreloadUserWindow}
                onFocus={onPreloadUserWindow}
                onClick={onOpenUserWindow}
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
                  <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
                  <circle cx="12" cy="7" r="4" />
                </svg>
              </button>
            </>
          )}
        </div>
      </div>
    </header>
  );
});
