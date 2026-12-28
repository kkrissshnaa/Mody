import { useEffect, useId } from "react";
import type { DetectedSolanaWallet } from "../lib/wallets";

export type WalletSelectionPurpose = "connect" | "withdraw";

interface WalletSelectorModalProps {
  open: boolean;
  purpose: WalletSelectionPurpose;
  wallets: ReadonlyArray<DetectedSolanaWallet>;
  submitting?: boolean;
  onSelect: (wallet: DetectedSolanaWallet) => void;
  onClose: () => void;
}

/** Modal shown when multiple browser Solana wallet extensions are detected. */
export function WalletSelectorModal({
  open,
  purpose,
  wallets,
  submitting = false,
  onSelect,
  onClose,
}: WalletSelectorModalProps) {
  const titleId = useId();

  useEffect(() => {
    if (!open) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) {
        onClose();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose, open, submitting]);

  if (!open) {
    return null;
  }

  const isWithdraw = purpose === "withdraw";

  return (
    <div
      className="pm-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div
        className="pm-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="pm-modal-header">
          <div>
            <h2 id={titleId} className="pm-modal-title">
              {isWithdraw
                ? "Select Wallet to Confirm Withdrawal"
                : "Choose Solana Wallet Extension"}
            </h2>
            <p className="text-xs text-secondary" style={{ marginTop: 2 }}>
              {isWithdraw
                ? "Multiple Solana wallet extensions are active in your browser. Choose which one to confirm this USDT withdrawal with."
                : `${wallets.length} Solana wallet extensions detected in your browser. Select which one you want to connect.`}
            </p>
          </div>

          <button
            type="button"
            className="pm-btn pm-btn--ghost pm-btn--xs"
            aria-label="Close wallet chooser"
            disabled={submitting}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className="pm-modal-body">
          <div className="pm-wallet-option-list">
            {wallets.map((wallet) => (
              <button
                key={wallet.id}
                type="button"
                className="pm-wallet-option"
                disabled={submitting}
                onClick={() => onSelect(wallet)}
              >
                <div className="pm-row" style={{ gap: 12, minWidth: 0 }}>
                  {wallet.icon ? (
                    <img
                      className="pm-wallet-option-icon"
                      src={wallet.icon}
                      alt=""
                      aria-hidden="true"
                    />
                  ) : (
                    <span
                      className="pm-wallet-option-monogram"
                      aria-hidden="true"
                    >
                      {wallet.name.slice(0, 1).toUpperCase()}
                    </span>
                  )}
                  <div
                    className="pm-stack-sm"
                    style={{ gap: 2, minWidth: 0, textAlign: "left" }}
                  >
                    <span className="font-semibold text-ink">
                      {wallet.name}
                    </span>
                    <span className="text-xs text-muted">
                      {wallet.isDefaultWindowSolana
                        ? "Detected · Active browser extension"
                        : "Detected browser extension"}
                    </span>
                  </div>
                </div>

                <span className="pm-badge pm-badge--neutral">
                  {isWithdraw ? "Confirm →" : "Connect →"}
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="pm-modal-footer">
          <button
            type="button"
            className="pm-btn pm-btn--secondary pm-btn--sm"
            disabled={submitting}
            onClick={onClose}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
