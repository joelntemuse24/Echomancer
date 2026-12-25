"use client";

import { useEffect } from "react";

export function AppReturnTrigger({ deepLink }: { deepLink: string }) {
  useEffect(() => {
    window.location.assign(deepLink);
  }, [deepLink]);

  return (
    <div className="space-y-6">
      <a
        href={deepLink}
        className="inline-flex w-full items-center justify-center gap-2 bg-foreground px-5 py-2.5 text-sm text-background hover:bg-foreground/85 transition-colors"
      >
        Open Echomancer
      </a>
      <p className="text-sm text-muted-foreground">
        If the app did not open, tap Open Echomancer.
      </p>
    </div>
  );
}
