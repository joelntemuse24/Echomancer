"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";

export interface InlineSelectOption {
  value: string;
  label: string;
  group?: string;
}

export function InlineSelect({
  label,
  value,
  options,
  onChange,
  disabled = false,
  describedBy,
  title,
  serif = false,
}: {
  label: string;
  value: string;
  options: InlineSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  describedBy?: string;
  title?: string;
  serif?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const selected = options.find((option) => option.value === value);
  const selectedIndex = Math.max(
    0,
    options.findIndex((option) => option.value === value)
  );

  const listOpen = open && !disabled;

  useEffect(() => {
    if (!listOpen) return;
    const onPointer = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") {
        if (event.key === "Enter" || event.key === " ") {
          const option = options[activeIndex];
          if (!option) return;
          event.preventDefault();
          onChange(option.value);
          setOpen(false);
          triggerRef.current?.focus();
        }
        return;
      }
      event.preventDefault();
      if (options.length === 0) return;
      setActiveIndex((current) => {
        if (event.key === "Home") return 0;
        if (event.key === "End") return options.length - 1;
        const delta = event.key === "ArrowDown" ? 1 : -1;
        return (current + delta + options.length) % options.length;
      });
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [listOpen, onChange, options, activeIndex]);

  const openList = () => {
    if (disabled) return;
    setActiveIndex(selectedIndex);
    setOpen(true);
  };

  return (
    <div ref={rootRef} className="relative">
      <span className="block text-xs uppercase tracking-wide text-muted-foreground">{label}</span>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={listOpen}
        aria-controls={listOpen ? listId : undefined}
        aria-describedby={describedBy}
        title={title}
        disabled={disabled}
        onClick={() => (listOpen ? setOpen(false) : openList())}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            openList();
          }
        }}
        className="inline-flex min-h-11 w-full items-center justify-between gap-3 border-b border-foreground/15 text-left text-sm text-foreground transition-colors hover:border-foreground/40 disabled:opacity-40"
      >
        <span className={serif ? "font-serif text-lg" : undefined}>
          {selected?.label ?? "Choose"}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={`h-3 w-3 shrink-0 text-muted-foreground transition-transform ${listOpen ? "rotate-180" : ""}`}
          strokeWidth={1.5}
        />
      </button>
      {listOpen ? (
        <ul
          id={listId}
          role="listbox"
          aria-label={label}
          className="absolute left-0 right-0 z-20 mt-1 max-h-[min(18rem,50vh)] overflow-y-auto border border-foreground/15 bg-background py-1"
        >
          {options.map((option, index) => {
            const isSelected = option.value === value;
            const isActive = index === activeIndex;
            const header =
              option.group && option.group !== options[index - 1]?.group
                ? option.group
                : null;
            return (
              <li key={option.value} role="none">
                {header ? (
                  <div
                    role="presentation"
                    className="border-t border-foreground/10 px-3 pb-1 pt-2 text-[11px] uppercase tracking-wide text-muted-foreground first:border-t-0"
                  >
                    {header}
                  </div>
                ) : null}
                <button
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => {
                    onChange(option.value);
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                  className={`flex min-h-11 w-full items-center px-3 text-left text-sm transition-colors ${
                    serif ? "font-serif text-lg" : ""
                  } ${
                    isSelected || isActive
                      ? "text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {option.label}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
