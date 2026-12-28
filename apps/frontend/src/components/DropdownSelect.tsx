import {
  type CSSProperties,
  type KeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

export interface DropdownSelectOption<T extends string> {
  value: T;
  label: string;
}

export interface DropdownSelectProps<T extends string> {
  options: ReadonlyArray<DropdownSelectOption<T>>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  disabled?: boolean;
  size?: "sm" | "xs" | "md";
  style?: CSSProperties;
  placeholder?: string;
}

/**
 * Accessible custom listbox dropdown with keyboard navigation and animated chevron.
 */
export function DropdownSelect<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  disabled = false,
  size = "md",
  style,
  placeholder = "No options available",
}: DropdownSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState(-1);

  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const baseId = useId();
  const listboxId = `${baseId}-listbox`;

  const isEmpty = options.length === 0;
  const isDisabled = disabled || isEmpty;
  const isOpen = open && !isDisabled;

  const selectedIndex = options.findIndex((option) => option.value === value);
  const selectedOption =
    selectedIndex >= 0 ? options[selectedIndex] : options[0];
  const displayLabel = selectedOption ? selectedOption.label : placeholder;

  const activeIndex = isOpen
    ? focusedIndex >= 0 && focusedIndex < options.length
      ? focusedIndex
      : selectedIndex >= 0
        ? selectedIndex
        : 0
    : -1;

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        wrapRef.current &&
        target instanceof Node &&
        !wrapRef.current.contains(target)
      ) {
        setOpen(false);
      }
    };

    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || activeIndex < 0) {
      return;
    }
    optionRefs.current[activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, isOpen]);

  const getOptionId = (index: number) => `${baseId}-option-${index}`;

  const openMenu = (initialIndex?: number) => {
    if (isDisabled) {
      return;
    }
    const fallbackIndex = selectedIndex >= 0 ? selectedIndex : 0;
    const nextIndex =
      typeof initialIndex === "number"
        ? Math.max(0, Math.min(options.length - 1, initialIndex))
        : fallbackIndex;
    setFocusedIndex(nextIndex);
    setOpen(true);
  };

  const closeMenu = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  };

  const selectOption = (option: DropdownSelectOption<T>) => {
    if (option.value !== value) {
      onChange(option.value);
    }
    closeMenu(true);
  };

  const handleTriggerClick = () => {
    if (isDisabled) {
      return;
    }
    if (isOpen) {
      closeMenu(false);
    } else {
      openMenu();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isDisabled) {
      return;
    }

    const lastIndex = options.length - 1;
    const currentIndex =
      activeIndex >= 0 ? activeIndex : selectedIndex >= 0 ? selectedIndex : 0;

    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        if (!isOpen) {
          openMenu(selectedIndex >= 0 ? selectedIndex : 0);
        } else {
          setFocusedIndex(Math.min(lastIndex, currentIndex + 1));
        }
        break;
      }
      case "ArrowUp": {
        event.preventDefault();
        if (!isOpen) {
          openMenu(selectedIndex >= 0 ? selectedIndex : lastIndex);
        } else {
          setFocusedIndex(Math.max(0, currentIndex - 1));
        }
        break;
      }
      case "Home": {
        event.preventDefault();
        if (!isOpen) {
          openMenu(0);
        } else {
          setFocusedIndex(0);
        }
        break;
      }
      case "End": {
        event.preventDefault();
        if (!isOpen) {
          openMenu(lastIndex);
        } else {
          setFocusedIndex(lastIndex);
        }
        break;
      }
      case "Enter":
      case " ": {
        event.preventDefault();
        if (!isOpen) {
          openMenu();
        } else {
          const option = options[activeIndex];
          if (option) {
            selectOption(option);
          } else {
            closeMenu(true);
          }
        }
        break;
      }
      case "Escape": {
        if (isOpen) {
          event.preventDefault();
          event.stopPropagation();
          closeMenu(true);
        }
        break;
      }
      case "Tab": {
        if (isOpen) {
          closeMenu(false);
        }
        break;
      }
    }
  };

  const triggerClassName = [
    "pm-select-trigger",
    size === "sm" ? "pm-select-trigger--sm" : "",
    size === "xs" ? "pm-select-trigger--xs" : "",
    isOpen ? "pm-select-trigger--open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      ref={wrapRef}
      className="pm-select-wrap"
      style={style}
      onKeyDown={handleKeyDown}
    >
      <button
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-activedescendant={
          isOpen && activeIndex >= 0 ? getOptionId(activeIndex) : undefined
        }
        aria-label={ariaLabel}
        disabled={isDisabled}
        onClick={handleTriggerClick}
      >
        <span className="pm-select-label">{displayLabel}</span>
        <svg
          className="pm-select-chevron"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {isOpen && (
        <div
          id={listboxId}
          className="pm-select-menu"
          role="listbox"
          aria-label={ariaLabel}
        >
          {options.map((option, index) => {
            const isSelected = option.value === value;
            const isFocused = index === activeIndex;
            const optionClassName = [
              "pm-select-option",
              isSelected ? "pm-select-option--selected" : "",
              isFocused ? "pm-select-option--focused" : "",
            ]
              .filter(Boolean)
              .join(" ");

            return (
              <button
                key={option.value}
                id={getOptionId(index)}
                ref={(element) => {
                  optionRefs.current[index] = element;
                }}
                type="button"
                role="option"
                aria-selected={isSelected}
                tabIndex={-1}
                className={optionClassName}
                onMouseDown={(event) => {
                  event.preventDefault();
                }}
                onMouseEnter={() => setFocusedIndex(index)}
                onClick={() => selectOption(option)}
              >
                <span style={{ minWidth: 0 }}>{option.label}</span>
                {isSelected && (
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2.25}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M20 6 9 17l-5-5" />
                  </svg>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
