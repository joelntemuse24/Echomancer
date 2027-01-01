"use client";

import { useState } from "react";

type PortalFlow = "payment_method_update" | "subscription_update" | "subscription_cancel";

type BillingButtonProps = {
  label: string;
  className: string;
} & (
  | { action: "checkout"; plan: "go" | "premium" }
  | { action: "portal"; flow?: PortalFlow }
);

export function BillingButton(props: BillingButtonProps) {
  const { action, label, className } = props;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function go() {
    setPending(true);
    setError(null);
    try {
      const response = await fetch(`/api/billing/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(props.action === "checkout" ? { plan: props.plan } : { flow: props.flow }),
      });
      const body = (await response.json().catch(() => null)) as {
        url?: string;
        error?: string;
        code?: string;
      } | null;
      if (body?.code === "NO_BILLING_ACCOUNT") {
        // No billing customer stands behind this account, so reloading would
        // only return to the same page and the same button. Say so instead.
        setError(body.error || "Choose a plan to set up billing.");
        setPending(false);
        return;
      }
      if (!response.ok || !body?.url) {
        setError(body?.error || "That didn't open. Try again.");
        setPending(false);
        return;
      }
      window.location.assign(body.url);
    } catch {
      setError("That didn't open. Try again.");
      setPending(false);
    }
  }

  return (
    <span className="flex w-full flex-col items-stretch gap-2">
      <button
        type="button"
        onClick={go}
        disabled={pending}
        className={`${className} disabled:opacity-60`}
      >
        {pending ? "Opening…" : label}
      </button>
      {error ? (
        <span role="alert" className="font-sans text-xs text-muted-foreground">
          {error}
        </span>
      ) : null}
    </span>
  );
}
