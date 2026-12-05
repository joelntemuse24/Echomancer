import { cn } from "@/lib/utils";

export function GenerationSubtitle({
  activity,
  line,
  announce = true,
}: {
  activity: string | null;
  line?: string | null;
  announce?: boolean;
}) {
  const subtitle = activity ?? line;
  return (
    <div className={cn("text-xs text-muted-foreground", !subtitle && "sr-only")}>
      <p role="status" aria-live={announce ? "polite" : "off"} aria-atomic="true">
        {activity ? (
          <span
            key={activity}
            aria-hidden="true"
            className="me-1.5 inline-block size-1.5 rounded-full bg-current align-middle opacity-75 motion-safe:animate-pulse motion-safe:[animation-iteration-count:2]"
          />
        ) : null}
        {subtitle}
      </p>
      {activity && line && line !== activity ? <p className="mt-1 tabular-nums">{line}</p> : null}
    </div>
  );
}
