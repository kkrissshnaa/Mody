import { useEffect, useId, useState } from "react";
import {
  formatCents,
  formatCentsInput,
  MAX_POSTGRES_INT32,
  parseUsdToCents,
} from "../lib/format";
import type { ConvertDirectionInput, ConvertPayload } from "../types/market";

export interface ConvertActionResult {
  ok: boolean;
  error?: string;
}

export interface TokenConverterProps {
  isConnected: boolean;
  usdtBalance: number | null;
  tradeTokenBalance: number | null;
  initialDirection?: ConvertDirectionInput;
  suggestedAmountCents?: number | null;
  variant?: "card" | "modal";
  onConvert: (payload: ConvertPayload) => Promise<ConvertActionResult>;
  onConnect: () => void;
  onClose?: () => void;
}

const PRESET_AMOUNTS: ReadonlyArray<{ label: string; value: string }> = [
  { label: "$1", value: "1" },
  { label: "$5", value: "5" },
  { label: "$10", value: "10" },
  { label: "$25", value: "25" },
];

export function TokenConverter({
  isConnected,
  usdtBalance,
  tradeTokenBalance,
  initialDirection = "usdt_to_token",
  suggestedAmountCents = null,
  variant = "card",
  onConvert,
  onConnect,
  onClose,
}: TokenConverterProps) {
  const inputId = useId();
  const [direction, setDirection] =
    useState<ConvertDirectionInput>(initialDirection);
  const [amountInput, setAmountInput] = useState<string>(() =>
    suggestedAmountCents && suggestedAmountCents > 0
      ? formatCentsInput(suggestedAmountCents)
      : "",
  );
  const [submitting, setSubmitting] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [inlineSuccess, setInlineSuccess] = useState<string | null>(null);

  const isToTokens = direction === "usdt_to_token";
  const sourceLabel = isToTokens ? "USDT" : "Trade Tokens";
  const targetLabel = isToTokens ? "Trade Tokens" : "USDT";
  const sourceBalance = isToTokens ? usdtBalance : tradeTokenBalance;
  const targetBalance = isToTokens ? tradeTokenBalance : usdtBalance;

  const trimmedAmount = amountInput.trim();
  const parsedCents = trimmedAmount ? parseUsdToCents(trimmedAmount) : null;
  const hasInvalidSyntax = trimmedAmount !== "" && parsedCents === null;
  const isZeroAmount = parsedCents === 0;
  const validCents =
    parsedCents !== null && parsedCents > 0 ? parsedCents : 0;

  const insufficientSource =
    isConnected && sourceBalance !== null && validCents > sourceBalance;
  const targetOverflow =
    isConnected &&
    targetBalance !== null &&
    validCents > 0 &&
    targetBalance + validCents > MAX_POSTGRES_INT32;

  const canPreview =
    isConnected &&
    usdtBalance !== null &&
    tradeTokenBalance !== null &&
    validCents > 0 &&
    !insufficientSource &&
    !targetOverflow;

  const previewUsdt =
    usdtBalance === null
      ? null
      : canPreview
        ? isToTokens
          ? usdtBalance - validCents
          : usdtBalance + validCents
        : usdtBalance;
  const previewTradeTokens =
    tradeTokenBalance === null
      ? null
      : canPreview
        ? isToTokens
          ? tradeTokenBalance + validCents
          : tradeTokenBalance - validCents
        : tradeTokenBalance;

  const handleSelectDirection = (next: ConvertDirectionInput) => {
    setDirection(next);
    setValidationError(null);
    setInlineSuccess(null);
  };

  const handleSwapDirection = () => {
    handleSelectDirection(isToTokens ? "token_to_usdt" : "usdt_to_token");
  };

  const handleAmountChange = (nextValue: string) => {
    setAmountInput(nextValue);
    setValidationError(null);
    setInlineSuccess(null);
  };

  const handleMaxClick = () => {
    if (!isConnected || sourceBalance === null || sourceBalance <= 0) {
      return;
    }
    setValidationError(null);
    setInlineSuccess(null);
    setAmountInput(formatCentsInput(sourceBalance));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError(null);
    setInlineSuccess(null);

    if (!isConnected) {
      setValidationError("Please connect your wallet first.");
      return;
    }
    if (!trimmedAmount) {
      setValidationError("Enter a USD amount to convert.");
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
    if (sourceBalance !== null && parsedCents > sourceBalance) {
      setValidationError(
        `Insufficient ${sourceLabel} balance (${formatCents(sourceBalance)} available).`,
      );
      return;
    }
    if (targetOverflow) {
      setValidationError(
        `Resulting ${targetLabel} balance exceeds maximum supported limit.`,
      );
      return;
    }

    setSubmitting(true);
    try {
      const result = await onConvert({
        direction,
        amount: parsedCents,
      });
      if (!result.ok) {
        setValidationError(result.error ?? "Conversion failed.");
        return;
      }

      setAmountInput("");
      if (variant === "modal" && onClose) {
        onClose();
      } else {
        setInlineSuccess(
          `Converted ${formatCents(parsedCents)} ${sourceLabel} → ${formatCents(parsedCents)} ${targetLabel}.`,
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const content = (
    <form className="pm-form" onSubmit={handleSubmit}>
      <div className="pm-converter-toggle" role="tablist" aria-label="Conversion direction">
        <button
          type="button"
          role="tab"
          aria-selected={isToTokens}
          className={`pm-converter-tab${isToTokens ? " pm-converter-tab--active" : ""}`}
          onClick={() => handleSelectDirection("usdt_to_token")}
        >
          USDT → Trade Tokens
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={!isToTokens}
          className={`pm-converter-tab${!isToTokens ? " pm-converter-tab--active" : ""}`}
          onClick={() => handleSelectDirection("token_to_usdt")}
        >
          Trade Tokens → USDT
        </button>
      </div>

      <div className="pm-converter-pair">
        <div className="pm-converter-leg">
          <span className="pm-stat-label">From · {sourceLabel}</span>
          <span className="pm-converter-balance tabular-nums">
            {isConnected ? formatCents(sourceBalance) : "—"}
          </span>
        </div>

        <button
          type="button"
          className="pm-btn pm-btn--secondary pm-btn--sm pm-converter-swap"
          aria-label="Swap conversion direction"
          title="Swap conversion direction"
          onClick={handleSwapDirection}
        >
          ⇄
        </button>

        <div className="pm-converter-leg">
          <span className="pm-stat-label">To · {targetLabel}</span>
          <span className="pm-converter-balance tabular-nums">
            {isConnected ? formatCents(targetBalance) : "—"}
          </span>
        </div>
      </div>

      <div className="pm-field">
        <div className="pm-label-row">
          <label className="pm-label" htmlFor={inputId}>
            Amount (1:1 USD)
          </label>
          {isConnected && (
            <span className="text-xs text-muted tabular-nums">
              Available: {formatCents(sourceBalance)} {sourceLabel}
            </span>
          )}
        </div>

        <div className="pm-input-wrap pm-input-wrap--prefix">
          <span className="pm-input-prefix" aria-hidden="true">
            $
          </span>
          <input
            id={inputId}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            className="pm-input pm-input--num"
            placeholder="0.00"
            value={amountInput}
            onChange={(e) => handleAmountChange(e.target.value)}
          />
          <span className="pm-input-suffix">USD</span>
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
          <button
            type="button"
            className="pm-chip"
            disabled={!isConnected || sourceBalance === null || sourceBalance <= 0}
            onClick={handleMaxClick}
          >
            Max
          </button>
        </div>
      </div>

      <div className="pm-summary">
        <div className="pm-summary-row">
          <span className="pm-summary-label">Exchange Rate</span>
          <span className="pm-summary-value">1 USDT = $1.00 Trade Tokens</span>
        </div>
        <div className="pm-summary-row">
          <span className="pm-summary-label">Converting</span>
          <span className="pm-summary-value">
            {validCents > 0 ? formatCents(validCents) : "$0.00"} {sourceLabel} →{" "}
            {targetLabel}
          </span>
        </div>
        {isConnected && (
          <>
            <div className="pm-summary-row">
              <span className="pm-summary-label">Preview USDT Balance</span>
              <span className="pm-summary-value">
                {formatCents(previewUsdt)}
              </span>
            </div>
            <div className="pm-summary-row">
              <span className="pm-summary-label">
                Preview Trade Token Balance
              </span>
              <span className="pm-summary-value text-yes">
                {formatCents(previewTradeTokens)}
              </span>
            </div>
          </>
        )}
      </div>

      {hasInvalidSyntax && (
        <div className="pm-alert pm-alert--warning text-xs">
          <span>
            Enter a valid non-negative USD amount with up to 2 decimal places
            (e.g., 10.50).
          </span>
        </div>
      )}

      {isZeroAmount && (
        <div className="pm-alert pm-alert--warning text-xs">
          <span>Conversion amount must be at least $0.01.</span>
        </div>
      )}

      {insufficientSource && (
        <div className="pm-alert pm-alert--warning text-xs">
          <span>
            {formatCents(validCents)} exceeds available {sourceLabel} balance (
            {formatCents(sourceBalance)}).
          </span>
        </div>
      )}

      {targetOverflow && (
        <div className="pm-alert pm-alert--warning text-xs">
          <span>
            Resulting {targetLabel} balance exceeds maximum supported limit.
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

      <p className="text-xs text-muted">
        Trade Tokens are required for buying shares and splitting pairs. Convert
        between USDT and Trade Tokens 1:1 at any time, including during open
        markets or after redeeming winnings.
      </p>

      {!isConnected ? (
        <button
          type="button"
          className="pm-btn pm-btn--primary pm-btn--lg pm-btn--block"
          onClick={onConnect}
        >
          Connect Wallet to Convert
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
              ? "Converting…"
              : validCents > 0
                ? `Convert ${formatCents(validCents)} to ${targetLabel}`
                : `Convert to ${targetLabel}`}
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
          <h2 className="pm-card-title">Token Converter (1:1)</h2>
          <p className="text-xs text-secondary" style={{ marginTop: 2 }}>
            Instant 1:1 conversion between USDT and Trade Tokens
          </p>
        </div>
        <span className="pm-badge pm-badge--open">Anytime · 1:1</span>
      </div>
      <div className="pm-card-body">{content}</div>
    </div>
  );
}

interface TokenConverterModalProps
  extends Omit<TokenConverterProps, "variant" | "onClose"> {
  open: boolean;
  onClose: () => void;
}

export function TokenConverterModal({
  open,
  onClose,
  ...converterProps
}: TokenConverterModalProps) {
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
              Convert USDT &amp; Trade Tokens
            </h2>
            <p className="text-xs text-secondary" style={{ marginTop: 2 }}>
              1:1 instant swap · Convert anytime
            </p>
          </div>
          <button
            type="button"
            className="pm-btn pm-btn--ghost pm-btn--xs"
            aria-label="Close converter"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        <div className="pm-modal-body">
          <TokenConverter
            {...converterProps}
            variant="modal"
            onClose={onClose}
          />
        </div>
      </div>
    </div>
  );
}
