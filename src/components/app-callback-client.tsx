"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  APP_VERIFIER_MAX_AGE_MS,
  isValidCode,
} from "@/lib/auth/app-handoff-format";
import { APP_VERIFIER_STORAGE_KEY } from "@/lib/auth/app-sign-in-native";

function readVerifier(): string | null {
  try {
    const raw = localStorage.getItem(APP_VERIFIER_STORAGE_KEY);
    if (!raw) return null;
    if (raw.startsWith("{")) {
      const parsed = JSON.parse(raw) as { v?: unknown; ts?: unknown };
      if (typeof parsed.v !== "string") return null;
      if (typeof parsed.ts === "number" && Date.now() - parsed.ts > APP_VERIFIER_MAX_AGE_MS) {
        return null;
      }
      return parsed.v;
    }
    return raw;
  } catch {
    return null;
  }
}

function clearVerifier(): void {
  try {
    localStorage.removeItem(APP_VERIFIER_STORAGE_KEY);
  } catch {
    /* ignore quota / private-mode failures */
  }
}

export function AppCallbackClient({ code }: { code: string }) {
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function exchange() {
      if (!isValidCode(code)) {
        clearVerifier();
        if (!cancelled) setError("This sign-in link is incomplete.");
        return;
      }
      const verifier = readVerifier();
      if (!verifier) {
        clearVerifier();
        if (!cancelled) setError("This sign-in expired. Try again.");
        return;
      }
      try {
        const response = await fetch("/api/auth/app/exchange", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code, verifier }),
        });
        const body = (await response.json().catch(() => null)) as {
          ok?: boolean;
          next?: string;
        } | null;
        clearVerifier();
        if (response.ok && body?.ok && typeof body.next === "string") {
          window.location.replace(body.next);
          return;
        }
        if (!cancelled) setError("Sign-in didn't finish. Try again.");
      } catch {
        clearVerifier();
        if (!cancelled) setError("Sign-in didn't finish. Try again.");
      }
    }

    void exchange();
    return () => {
      cancelled = true;
    };
  }, [code]);

  if (!error) {
    return <p className="text-sm text-muted-foreground">Signing in…</p>;
  }

  return (
    <div className="space-y-4">
      <p role="alert" className="text-sm text-muted-foreground">
        {error}
      </p>
      <Link
        href="/sign-in"
        className="text-sm text-foreground underline underline-offset-4"
      >
        Sign in
      </Link>
    </div>
  );
}
