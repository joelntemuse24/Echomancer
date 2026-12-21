"use client";

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { signInWithGoogle } from "@/lib/auth/actions";
import { applyDocumentAuthHint, hintedNameFromCookieHeader } from "@/lib/auth/auth-hint";
import { publishAuthChangeFromHere } from "@/components/viewer-identity";
import type { ViewerIdentity } from "@/lib/auth/identity";
import { isStudioEnabled } from "@/lib/features/studio";
import { LIBRARY_HREF, STUDIO_HREF, VOICES_HREF } from "@/lib/nav/routes";
import { LANDING, NAV } from "@/lib/ux-copy";
import { DarkModeToggle } from "@/components/dark-mode-toggle";

const MENU_ITEM_CLASS =
  "block w-full px-3 py-1.5 text-left text-sm text-foreground/90 hover:text-foreground focus-visible:text-foreground";

function subscribeAuthHint(): () => void {
  return () => {};
}

function readDocumentNameHint(): string | null {
  return hintedNameFromCookieHeader(document.cookie);
}

export function AuthControls({
  identity,
  callbackUrl,
  menu = true,
}: {
  identity: ViewerIdentity | null;
  callbackUrl?: string;
  /** Signed out: open a small menu from "Sign in" instead of signing in directly. */
  menu?: boolean;
}) {
  // Static HTML has no name. Hydration uses that snapshot, then the client
  // snapshot (the cookie) replaces it before paint.
  const cookieName = useSyncExternalStore(subscribeAuthHint, readDocumentNameHint, () => null);
  const pendingName = identity == null ? cookieName : null;
  const hintRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (identity?.signedIn) {
      root.dataset.auth = "in";
      return;
    }
    if (identity && !identity.signedIn) {
      root.dataset.auth = "out";
      delete root.dataset.name;
      return;
    }
    const name = applyDocumentAuthHint(document.cookie);
    const slot = hintRef.current;
    if (slot && name) slot.textContent = name;
  }, [identity]);
  const providersOff =
    identity != null && !identity.googleEnabled && !identity.emailEnabled;
  const signIn = providersOff ? null : identity?.signedIn ? null : identity ? (
    menu ? (
      <HeaderMenu label={LANDING.signInCta}>
        {(close) => (
          <>
            <SignInAction
              identity={identity}
              callbackUrl={callbackUrl}
              className={MENU_ITEM_CLASS}
              onClick={close}
              role="menuitem"
            />
            <MenuLink href={VOICES_HREF} onClick={close}>
              {NAV.voices}
            </MenuLink>
            <MenuLink href={LIBRARY_HREF} onClick={close}>
              {NAV.library}
            </MenuLink>
            {isStudioEnabled() ? (
              <MenuLink href={STUDIO_HREF} onClick={close}>
                {NAV.studio}
              </MenuLink>
            ) : null}
          </>
        )}
      </HeaderMenu>
    ) : (
      <SignInAction
        identity={identity}
        callbackUrl={callbackUrl}
        className="text-sm text-muted-foreground hover:text-foreground"
      />
    )
  ) : (
    <Link
      href={
        callbackUrl ? `/sign-in?next=${encodeURIComponent(callbackUrl)}` : "/sign-in"
      }
      className="text-sm text-muted-foreground hover:text-foreground"
    >
      {LANDING.signInCta}
    </Link>
  );

  return (
    <div className="auth-slot inline-flex items-center justify-end">
      <div className="auth-pane auth-pane-out">{signIn}</div>
      <div className="auth-pane auth-pane-in">
        {identity?.signedIn ? (
          <AccountMenu identity={identity} />
        ) : (
          <span className="text-sm text-muted-foreground" aria-hidden="true">
            <span className="auth-hint-name" ref={hintRef} suppressHydrationWarning>
              {pendingName ?? ""}
            </span>
            {pendingName ? null : <span className="auth-hint-fallback">{NAV.account}</span>}
          </span>
        )}
      </div>
    </div>
  );
}

function SignInAction({
  identity,
  callbackUrl,
  className,
  onClick,
  role,
}: {
  identity: ViewerIdentity;
  callbackUrl?: string;
  className: string;
  onClick?: () => void;
  role?: "menuitem";
}) {
  if (identity.emailEnabled) {
    return (
      <Link
        href={
          callbackUrl
            ? `/sign-in?next=${encodeURIComponent(callbackUrl)}`
            : "/sign-in"
        }
        role={role}
        onClick={onClick}
        className={className}
      >
        {LANDING.signInCta}
      </Link>
    );
  }
  return (
    <form
      action={async () => {
        await signInWithGoogle(callbackUrl);
      }}
    >
      <button type="submit" role={role} className={className}>
        {LANDING.signInCta}
      </button>
    </form>
  );
}

function MenuLink({
  href,
  onClick,
  children,
}: {
  href: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Link href={href} role="menuitem" onClick={onClick} className={MENU_ITEM_CLASS}>
      {children}
    </Link>
  );
}

function AccountMenu({
  identity,
}: {
  identity: Extract<ViewerIdentity, { signedIn: true }>;
}) {
  const label = identity.name || identity.email || NAV.account;
  return (
    <HeaderMenu label={label}>
      {(close) => (
        <>
          <MenuLink href="/dashboard/account" onClick={close}>
            {NAV.settings}
          </MenuLink>
          <MenuLink href={VOICES_HREF} onClick={close}>
            {NAV.voices}
          </MenuLink>
          <MenuLink href={LIBRARY_HREF} onClick={close}>
            {NAV.library}
          </MenuLink>
          {isStudioEnabled() ? (
            <MenuLink href={STUDIO_HREF} onClick={close}>
              {NAV.studio}
            </MenuLink>
          ) : null}
          <MenuLink href="/pricing" onClick={close}>
            {NAV.plansAndBilling}
          </MenuLink>
          <DarkModeToggle
            role="menuitem"
            className="flex w-full items-center justify-between px-3 py-1.5 text-left text-sm text-foreground/90 hover:text-foreground focus-visible:text-foreground"
          />
          <form
            action="/api/auth/logout"
            method="POST"
            onSubmit={() => publishAuthChangeFromHere()}
          >
            <button
              type="submit"
              role="menuitem"
              className="w-full px-3 py-1.5 text-left text-sm text-muted-foreground hover:text-foreground focus-visible:text-foreground"
            >
              {NAV.signOut}
            </button>
          </form>
        </>
      )}
    </HeaderMenu>
  );
}

function HeaderMenu({
  label,
  children,
}: {
  label: string;
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((value) => !value)}
        className="tap max-w-[12rem] truncate text-sm text-muted-foreground hover:text-foreground"
      >
        {label}
      </button>
      {open ? (
        <div
          role="menu"
          className="absolute right-0 top-full z-50 mt-3 min-w-[11rem] border border-foreground/15 bg-background px-1 py-2 shadow-none"
        >
          {children(() => setOpen(false))}
        </div>
      ) : null}
    </div>
  );
}
