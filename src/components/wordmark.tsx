import { cn } from "@/lib/utils";

type WordmarkSize = "hero" | "nav" | "mark";

const SIZE_CLASS: Record<WordmarkSize, string> = {
  hero: "text-5xl sm:text-6xl",
  nav: "text-2xl",
  mark: "text-2xl",
};

export function Wordmark({
  size,
  className,
}: {
  size: WordmarkSize;
  className?: string;
}) {
  return (
    <span
      aria-hidden={size === "mark" ? true : undefined}
      className={cn(
        "font-serif tracking-tight",
        size === "mark" && "font-light",
        SIZE_CLASS[size],
        className
      )}
      style={{ letterSpacing: "-0.03em", fontWeight: 300 }}
    >
      {size === "mark" ? (
        <>
          <span className="md:hidden">E</span>
          <span className="hidden whitespace-nowrap md:inline">Echomancer</span>
        </>
      ) : (
        "Echomancer"
      )}
    </span>
  );
}
