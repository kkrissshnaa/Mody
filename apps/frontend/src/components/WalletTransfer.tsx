import { useEffect, useId, useState } from "react";
import {
  formatAddress,
  formatCents,
  formatCentsInput,
  MAX_POSTGRES_INT32,
  parseUsdToCents,
} from "../lib/format";
import type { WalletAddPayload, WalletSendPayload } from "../types/market";

export type WalletTransferTab = "add" | "send";

export interface WalletActionResult {
  ok: boolean;
  error?: string;
}

export interface WalletTransferProps {
  isConnected: boolean;
  address: string | null;
  tradeTokenBalance: number | null;
  withdrawableBalance: number | null;
  bonusBalance: number | null;
  initialTab?: WalletTransferTab;
  suggestedAmountCents?: number | null;
  variant?: "card" | "modal";
  onAddUsdt: (payload: WalletAddPayload) => Promise<WalletActionResult>;
  onSendUsdt: (payload: WalletSendPayload) => Promise<WalletActionResult>;
  onConnect: () => void;
  onClose?: () => void;
}

const PRESET_AMOUNTS: ReadonlyArray<{ label: string; value: string }> = [
  { label: "$5", value: "5" },
  { label: "$10", value: "10" },
  { label: "$25", value: "25" },
  { label: "$50", value: "50" },
  { label: "$100", value: "100" },
];

export function WalletTransfer({
  isConnected,
  address,
  tradeTokenBalance,
  withdrawableBalance,
  bonusBalance,
  initialTab = "add",
  suggestedAmountCents = null,
  variant = "card",
  onAddUsdt,
  onSendUsdt,
  onConnect,
  onClose,
}: WalletTransferProps) {
  const amountInputId = useId();
  const destinationInputId = useId();

  const [tab, setTab] = useState<WalletTransferTab>(initialTab);
  const [amountInput, setAmountInput] = useState<string>(() =>
    initialTab === "add" &&
    suggestedAmountCents &&
    suggestedAmountCents > 0
      ? formatCentsInput(suggestedAmountCents)
      : "",
  );
  const [customDestination, setCustomDestination] = useState<string | null>(
    null,
  );
  const [submitting, setSubmitting] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [inlineSuccess, setInlineSuccess] = useState<string | null>(null);

  const isAddTab = tab === "add";
  const connectedAddress = address?.trim() ?? "";
  const destinationValue = customDestination ?? connectedAddress;
  const trimmedDestination = destinationValue.trim();

  const trimmedAmount = amountInput.trim();
  const parsedCents = trimmedAmount ? parseUsdToCents(trimmedAmount) : null;
  const hasInvalidSyntax = trimmedAmount !== "" && parsedCents === null;
  const isZeroAmount = parsedCents === 0;
  const validCents =
    parsedCents !== null && parsedCents > 0 ? parsedCents : 0;

  const insufficientWithdrawable =
    !isAddTab &&
    isConnected &&
    withdrawableBalance !== null &&
    validCents > withdrawableBalance;

  const isBlockedByBonusLock =
    insufficientWithdrawable &&
    bonusBalance !== null &&
    bonusBalance > 0 &&
    tradeTokenBalance !== null &&
    validCents <= tradeTokenBalance;

  const addOverflow =
    isAddTab &&
    isConnected &&
    tradeTokenBalance !== null &&
    validCents > 0 &&
    tradeTokenBalance + validCents > MAX_POSTGRES_INT32;

  const projectedTradeTokens =
    tradeTokenBalance === null
      ? null
      : isAddTab
        ? tradeTokenBalance + validCents
        : Math.max(0, tradeTokenBalance - validCents);

  const projectedWithdrawable =
    withdrawableBalance === null
      ? null
      : isAddTab
        ? withdrawableBalance + validCents
        : Math.max(0, withdrawableBalance - validCents);

  const handleTabChange = (nextTab: WalletTransferTab) => {
    if (nextTab === tab) {
      return;
    }
    setTab(nextTab);
    setAmountInput("");
    setValidationError(null);
    setInlineSuccess(null);
  };

  const handleAmountChange = (nextValue: string) => {
    setAmountInput(nextValue);
    setValidationError(null);
    setInlineSuccess(null);
  };

  const handleMaxClick = () => {
    if (
      !isConnected ||
      withdrawableBalance === null ||
      withdrawableBalance <= 0
    ) {
      return;
    }
    setValidationError(null);
    setInlineSuccess(null);
    setAmountInput(formatCentsInput(withdrawableBalance));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError(null);
    setInlineSuccess(null);

    if (!isConnected) {
      setValidationError("Please connect your Solana wallet first.");
      return;
    }
    if (!trimmedAmount) {
      setValidationError(
        isAddTab
          ? "Enter a USDT amount to add."
          : "Enter a USDT amount to send.",
      );
      return;
    }
    if (parsedCents === null) {
      setValidationError(
        "Enter a valid positive USD amount with up to 2 decimal places (cents).",
      );
      return;
    }
    if (parsedCents <= 0) {
      setValidationError("Amount must be at least $0.01.");
      return;
    }

    if (isAddTab) {
      if (addOverflow) {
        setValidationError(
          "Resulting Trading Token balance exceeds maximum supported limit.",
        );
        return;
      }

      setSubmitting(true);
      try {
        const result = await onAddUsdt({
          amount: parsedCents,
          asset: "USDT",
        });
        if (!result.ok) {
          setValidationError(result.error ?? "Failed to add USDT.");
          return;
        }
        setAmountInput("");
        if (variant === "modal" && onClose) {
          onClose();
        } else {
          setInlineSuccess(
            `Added ${formatCents(parsedCents)} USDT (+${formatCents(parsedCents)} Trading Tokens).`,
          );
        }
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!trimmedDestination) {
      setValidationError("Enter a destination Solana wallet address.");
      return;
    }
    if (/\s/.test(trimmedDestination)) {
      setValidationError("Destination Solana address cannot contain spaces.");
      return;
    }
    if (
      withdrawableBalance !== null &&
      parsedCents > withdrawableBalance
    ) {
      if (
        bonusBalance !== null &&
        bonusBalance > 0 &&
        tradeTokenBalance !== null &&
        parsedCents <= tradeTokenBalance
      ) {
        setValidationError(
          `Only ${formatCents(withdrawableBalance)} is transferable to your wallet. Your ${formatCents(bonusBalance)} bonus trading tokens cannot be sent as USDT (only profits and added USDT).`,
        );
      } else {
        setValidationError(
          `Insufficient transferable balance (${formatCents(withdrawableBalance)} USDT available).`,
        );
      }
      return;
    }

    setSubmitting(true);
    try {
      const result = await onSendUsdt({
        amount: parsedCents,
        toAddress: trimmedDestination,
        asset: "USDT",
      });
      if (!result.ok) {
        setValidationError(result.error ?? "Failed to send USDT.");
        return;
      }
      setAmountInput("");
      if (variant === "modal" && onClose) {
        onClose();
      } else {
        setInlineSuccess(
          `Sent ${formatCents(parsedCents)} USDT to ${formatAddress(trimmedDestination, 6, 6)}.`,
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const content = (
    <form className="pm-form" onSubmit={handleSubmit}>
      <div
        className="pm-transfer-toggle"
        role="tablist"
        aria-label="Wallet transfer action"
      >
        <button
          type="button"
          role="tab"
          aria-selected={isAddTab}
          className={`pm-transfer-tab${isAddTab ? " pm-transfer-tab--active" : ""}`}
          onClick={() => handleTabChange("add")}
        >
          Add USDT
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={!isAddTab}
          className={`pm-transfer-tab${!isAddTab ? " pm-transfer-tab--active" : ""}`}
          onClick={() => handleTabChange("send")}
        >
          Send USDT
        </button>
      </div>

      {isAddTab ? (
        <>
          <div className="pm-wallet-address-box">
            <div className="pm-stack-sm" style={{ gap: 2 }}>
              <span className="pm-stat-label">Connected Solana Wallet</span>
              <span
                className="mono text-xs text-ink"
                style={{ overflowWrap: "anywhere" }}
              >
                {isConnected
                  ? connectedAddress || "Connected"
                  : "Connect your Solana wallet"}
              </span>
            </div>
            <span className="pm-badge pm-badge--yes">USDT Only</span>
          </div>

          <div className="pm-usdt-only-box">
            <span className="text-xs font-semibold text-ink">
              USDT Only (asset: &quot;USDT&quot;)
            </span>
            <p className="text-xs text-secondary">
              Only Solana USDT is accepted (USDC, SOL, and other tokens are
              rejected). Added USDT converts 1:1 to Trading Tokens ($1.00 USDT =
              1.00 Trading Token) and stays transferable back to your wallet
              anytime.
            </p>
          </div>
        </>
      ) : (
        <>
          <div className="pm-transfer-grid">
            <div className="pm-transfer-leg pm-transfer-leg--highlight">
              <span className="pm-stat-label">
                Transferable to Wallet (USDT)
              </span>
              <span className="pm-transfer-balance tabular-nums text-yes">
                {isConnected ? formatCents(withdrawableBalance) : "—"}
              </span>
              <span className="text-xs text-secondary">
                Profits + added USDT
              </span>
            </div>

            <div className="pm-transfer-leg">
              <span className="pm-stat-label">
                Betting Bonus (Non-Transferable)
              </span>
              <span className="pm-transfer-balance tabular-nums">
                {isConnected ? formatCents(bonusBalance) : "—"}
              </span>
              <span className="text-xs text-muted">
                Used for betting only
              </span>
            </div>
          </div>

          <div className="pm-alert pm-alert--info text-xs">
            <span>
              Your 100 bonus trading tokens cannot be transferred to wallet;
              only profits and added USDT can be sent as USDT.
            </span>
          </div>

          <div className="pm-field">
            <div className="pm-label-row">
              <label className="pm-label" htmlFor={destinationInputId}>
                Destination Solana Address (USDT)
              </label>
              {isConnected &&
                customDestination !== null &&
                connectedAddress !== "" &&
                trimmedDestination !== connectedAddress && (
                  <button
                    type="button"
                    className="pm-btn pm-btn--ghost pm-btn--xs"
                    style={{ height: 20, padding: "0 6px" }}
                    onClick={() => {
                      setCustomDestination(null);
                      setValidationError(null);
                    }}
                  >
                    Use connected wallet
                  </button>
                )}
            </div>
            <input
              id={destinationInputId}
              type="text"
              autoComplete="off"
              spellCheck={false}
              className="pm-input mono"
              placeholder="Solana wallet address"
              value={destinationValue}
              onChange={(e) => {
                setCustomDestination(e.target.value);
                setValidationError(null);
                setInlineSuccess(null);
              }}
            />
          </div>
        </>
      )}

      <div className="pm-field">
        <div className="pm-label-row">
          <label className="pm-label" htmlFor={amountInputId}>
            {isAddTab ? "USDT Amount to Add" : "USDT Amount to Send"}
          </label>
          {isConnected && (
            <span className="text-xs text-muted tabular-nums">
              {isAddTab
                ? `Current Trading Tokens: ${formatCents(tradeTokenBalance)}`
                : `Transferable: ${formatCents(withdrawableBalance)} USDT`}
            </span>
          )}
        </div>

        <div className="pm-input-wrap pm-input-wrap--prefix">
          <span className="pm-input-prefix" aria-hidden="true">
            $
          </span>
          <input
            id={amountInputId}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            className="pm-input pm-input--num"
            placeholder="0.00"
            value={amountInput}
            onChange={(e) => handleAmountChange(e.target.value)}
          />
          <span className="pm-input-suffix">USDT</span>
        </div>

        <div className="pm-quick-chips">
          {PRESET_AMOUNTS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              className="pm-chip"
              onClick={() => handleAmountChange(preset.value)}
            >
              {preset.label}
            </button>
          ))}
          {!isAddTab && (
            <button
              type="button"
              className="pm-chip"
              disabled={
                !isConnected ||
                withdrawableBalance === null ||
                withdrawableBalance <= 0
              }
              onClick={handleMaxClick}
            >
              Max
            </button>
          )}
        </div>
      </div>

      <div className="pm-summary">
        <div className="pm-summary-row">
          <span className="pm-summary-label">Asset &amp; Rate</span>
          <span className="pm-summary-value">
            USDT Only · $1.00 = 1.00 Trading Token
          </span>
        </div>

        {isAddTab ? (
          <>
            <div className="pm-summary-row">
              <span className="pm-summary-label">You Receive</span>
              <span className="pm-summary-value text-yes">
                +{validCents > 0 ? formatCents(validCents) : "$0.00"} Trading
                Tokens
              </span>
            </div>
            {isConnected && (
              <>
                <div className="pm-summary-row">
                  <span className="pm-summary-label">
                    Projected Trading Tokens
                  </span>
                  <span className="pm-summary-value">
                    {formatCents(projectedTradeTokens)}
                  </span>
                </div>
                <div className="pm-summary-row">
                  <span className="pm-summary-label">
                    Projected Transferable (USDT)
                  </span>
                  <span className="pm-summary-value">
                    {formatCents(projectedWithdrawable)}
                  </span>
                </div>
              </>
            )}
          </>
        ) : (
          <>
            <div className="pm-summary-row">
              <span className="pm-summary-label">Sending to Wallet</span>
              <span className="pm-summary-value">
                {validCents > 0 ? formatCents(validCents) : "$0.00"} USDT
              </span>
            </div>
            <div className="pm-summary-row">
              <span className="pm-summary-label">Destination</span>
              <span className="pm-summary-value mono text-xs">
                {trimmedDestination
                  ? formatAddress(trimmedDestination, 6, 6)
                  : "—"}
              </span>
            </div>
            {isConnected && (
              <>
                <div className="pm-summary-row">
                  <span className="pm-summary-label">
                    Remaining Trading Tokens
                  </span>
                  <span className="pm-summary-value">
                    {formatCents(projectedTradeTokens)}
                  </span>
                </div>
                <div className="pm-summary-row">
                  <span className="pm-summary-label">
                    Remaining Transferable (USDT)
                  </span>
                  <span className="pm-summary-value">
                    {formatCents(projectedWithdrawable)}
                  </span>
                </div>
              </>
            )}
          </>
        )}
      </div>

      {hasInvalidSyntax && (
        <div className="pm-alert pm-alert--warning text-xs">
          <span>
            Enter a valid non-negative USD amount with up to 2 decimal places
            (e.g., 25.00).
          </span>
        </div>
      )}

      {isZeroAmount && (
        <div className="pm-alert pm-alert--warning text-xs">
          <span>Amount must be at least $0.01.</span>
        </div>
      )}

      {insufficientWithdrawable && (
        <div className="pm-alert pm-alert--warning text-xs">
          <span>
            {isBlockedByBonusLock
              ? `Only ${formatCents(withdrawableBalance)} is transferable to your wallet. Your ${formatCents(bonusBalance)} betting bonus cannot be sent as USDT.`
              : `${formatCents(validCents)} exceeds your transferable USDT balance (${formatCents(withdrawableBalance)}).`}
          </span>
        </div>
      )}

      {addOverflow && (
        <div className="pm-alert pm-alert--warning text-xs">
          <span>
            Resulting Trading Token balance exceeds maximum supported limit.
          </span>
        </div>
      )}

      {validationError && (
        <div className="pm-alert pm-alert--error text-xs" role="alert">
          <span>{validationError}</span>
        </div>
      )}

      {inlineSuccess && (
        <div className="pm-alert pm-alert--success text-xs" role="status">
          <span>{inlineSuccess}</span>
        </div>
      )}

      {!isConnected ? (
        <button
          type="button"
          className="pm-btn pm-btn--primary pm-btn--lg pm-btn--block"
          onClick={onConnect}
        >
          Connect Wallet
        </button>
      ) : (
        <div className="pm-row" style={{ gap: 10 }}>
          {variant === "modal" && onClose && (
            <button
              type="button"
              className="pm-btn pm-btn--secondary pm-btn--lg"
              onClick={onClose}
              disabled={submitting}
            >
              Cancel
            </button>
          )}
          <button
            type="submit"
            disabled={submitting}
            className="pm-btn pm-btn--primary pm-btn--lg pm-btn--block"
          >
            {submitting
              ? isAddTab
                ? "Adding USDT…"
                : "Sending USDT…"
              : isAddTab
                ? validCents > 0
                  ? `Add ${formatCents(validCents)} USDT`
                  : "Add USDT"
                : validCents > 0
                  ? `Send ${formatCents(validCents)} USDT`
                  : "Send USDT to Wallet"}
          </button>
        </div>
      )}
    </form>
  );

  if (variant === "modal") {
    return content;
  }

  return (
    <div className="pm-card">
      <div className="pm-card-header">
        <div>
          <h2 className="pm-card-title">Wallet Transfers (USDT Only)</h2>
          <p className="text-xs text-secondary" style={{ marginTop: 2 }}>
            Add USDT from Solana or send transferable profits back as USDT
          </p>
        </div>
        <span className="pm-badge pm-badge--open">USDT · 1:1</span>
      </div>
      <div className="pm-card-body">{content}</div>
    </div>
  );
}

interface WalletTransferModalProps
  extends Omit<WalletTransferProps, "variant" | "onClose"> {
  open: boolean;
  onClose: () => void;
}

export function WalletTransferModal({
  open,
  onClose,
  ...transferProps
}: WalletTransferModalProps) {
  const titleId = useId();

  useEffect(() => {
    if (!open) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  return (
    <div
      className="pm-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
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
              Add / Send USDT
            </h2>
            <p className="text-xs text-secondary" style={{ marginTop: 2 }}>
              USDT Only · 1.00 Trading Token = $1.00 USDT
            </p>
          </div>
          <button
            type="button"
            className="pm-btn pm-btn--ghost pm-btn--xs"
            aria-label="Close wallet transfer modal"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        <div className="pm-modal-body">
          <WalletTransfer
            {...transferProps}
            variant="modal"
            onClose={onClose}
          />
        </div>
      </div>
    </div>
  );
}
