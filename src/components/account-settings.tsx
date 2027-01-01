"use client";

import { useState, useSyncExternalStore } from "react";
import { ReadingVoiceSetting } from "@/components/reading-voice-setting";
import { AuthControls } from "@/components/auth-controls";
import { ConnectedClients } from "@/components/connected-clients";
import { CloneAccountList } from "@/components/clone-account-list";
import { BillingButton } from "@/components/pricing-actions";
import { DarkModeToggle } from "@/components/dark-mode-toggle";
import type { ViewerIdentity } from "@/lib/auth/identity";
import { NAV } from "@/lib/ux-copy";

function subscribeNativeReady(listener: () => void) {
  window.addEventListener("sonalit-native-ready", listener);
  return () => window.removeEventListener("sonalit-native-ready", listener);
}

function AndroidReaderSettings() {
  const available = useSyncExternalStore(subscribeNativeReady,
    () => typeof window.EchomancerNative?.openReaderSettings === "function", () => false);
  return available ? <button type="button" className="min-h-11 text-sm underline underline-offset-4"
    onClick={() => window.EchomancerNative?.openReaderSettings?.()}>Sonalit Anywhere settings</button> : null;
}

export function AccountSettings({ identity }: { identity: ViewerIdentity }) {
  const [catalogRevision, setCatalogRevision] = useState(0);
  if (!identity.signedIn) {
    return (
      <div className="mx-auto max-w-lg space-y-12 pt-6">
        <h1 className="font-serif text-5xl tracking-tight text-foreground" style={{ fontWeight: 300 }}>
          {NAV.account}
        </h1>
        <p className="text-sm text-muted-foreground">
          Sign in to see your account.
        </p>
        <AuthControls identity={identity} callbackUrl="/dashboard/account" menu={false} />
        <AndroidReaderSettings />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-lg space-y-16 pt-6">
      <h1 className="font-serif text-5xl tracking-tight text-foreground" style={{ fontWeight: 300 }}>
        {NAV.account}
      </h1>

      <dl className="space-y-8 text-sm">
        <div>
          <dt className="text-muted-foreground">Name</dt>
          <dd className="mt-1 text-foreground">{identity.name || "—"}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Email</dt>
          <dd className="mt-1 text-foreground">{identity.email || "—"}</dd>
        </div>
      </dl>

      {identity.hasBillingCustomer ? (
        <div className="text-sm">
          <BillingButton
            action="portal"
            label="Manage billing"
            className="self-start text-muted-foreground underline underline-offset-4 transition-colors hover:text-foreground"
          />
        </div>
      ) : null}

      <ReadingVoiceSetting key={catalogRevision} />

      <CloneAccountList onChange={() => setCatalogRevision((n) => n + 1)} />

      <ConnectedClients />
      <AndroidReaderSettings />

      <DarkModeToggle className="flex w-full items-center justify-between text-sm text-foreground" />

      <div className="text-sm">
        <form action="/api/auth/logout" method="POST">
          <button type="submit" className="text-muted-foreground hover:text-foreground">
            {NAV.signOut}
          </button>
        </form>
      </div>
    </div>
  );
}
