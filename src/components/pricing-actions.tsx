"use client";

import { useState } from "react";

/**
 * The one interactive control on the pricing page.
 *
 * Checkout and the portal are POSTs that answer `{ url }`, so the button does
 * the round trip and then leaves the page for Stripe. The label of the thing
 * it opens is the only difference between the two, which is why this is one
 * component and not two.
 */

type BillingAction = "checkout" | "portal";

export function BillingButton({
  action,
  plan,
  label,
  pendingLabel,
  className,
}: {
  action: BillingAction;
  plan?: "go" | "premium";
  label: string;
  pendingLabel: string;
  className: string;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function go() {
    setPending(true);
    setError(null);
    try {
      const response = await fetch(`/api/billing/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(plan ? { plan } : {}),
      });
      const body = (await response.json().catch(() => null)) as {
        url?: string;
        error?: string;
      } | null;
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
        {pending ? pendingLabel : label}
      </button>
      {error ? (
        <span role="alert" className="font-sans text-xs text-muted-foreground">
          {error}
        </span>
      ) : null}
    </span>
  );
}
