"use client";

import { useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Mic2, Library, Plus, SlidersHorizontal } from "lucide-react";
import { AuthControls } from "@/components/auth-controls";
import { useViewerIdentity } from "@/components/viewer-identity";
import { Wordmark } from "@/components/wordmark";
import { prepareNewAudiobook } from "@/lib/capacity/client";
import {
  CREATE_HREF,
  DASHBOARD_NAV,
  LIBRARY_HREF,
  PREFETCH_SCREEN,
  dashboardNavItems,
  showHeaderNewBook,
  VOICES_HREF,
} from "@/lib/nav/routes";
import { warmJobs, warmVoices } from "@/lib/nav/screen-cache";
import { NAV } from "@/lib/ux-copy";
import { cn } from "@/lib/utils";

function navLabel(label: (typeof DASHBOARD_NAV)[number]["label"]): string {
  switch (label) {
    case "voices":
      return NAV.voices;
    case "library":
      return NAV.library;
    case "studio":
      return NAV.studio;
    default: {
      const exhaustive: never = label;
      return exhaustive;
    }
  }
}

function navIcon(label: (typeof DASHBOARD_NAV)[number]["label"]) {
  switch (label) {
    case "voices":
      return Mic2;
    case "library":
      return Library;
    case "studio":
      return SlidersHorizontal;
    default: {
      const exhaustive: never = label;
      return exhaustive;
    }
  }
}

function dashboardNav() {
  return dashboardNavItems().map((item) => ({
    href: item.href,
    label: navLabel(item.label),
    icon: navIcon(item.label),
  }));
}

function voicesIntent(href: string): { onMouseEnter?: () => void; onFocus?: () => void } {
  if (href !== VOICES_HREF) return {};
  const warm = () => warmVoices();
  return { onMouseEnter: warm, onFocus: warm };
}

export function DashboardChrome({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const identity = useViewerIdentity();
  const showNewBook = showHeaderNewBook(pathname);
  const navItems = dashboardNav();

  useEffect(() => {
    warmJobs();
  }, []);

  return (
    <div className="min-h-screen flex flex-col font-sans">
      <header className="sticky top-0 z-50 bg-background">
        <div className="container mx-auto px-4">
          <div className="flex h-16 items-center justify-between gap-4">
            <Link
              href={CREATE_HREF}
              prefetch={PREFETCH_SCREEN}
              aria-label="Echomancer"
              className="text-foreground hover:opacity-70 transition-opacity"
            >
              <Wordmark size="mark" />
            </Link>

            <div className="flex items-center gap-6">
              <nav className="hidden md:flex items-center gap-6">
                {navItems.map((item) => {
                  const isActive =
                    pathname.startsWith(item.href) ||
                    (item.href === LIBRARY_HREF &&
                      pathname.startsWith("/dashboard/player"));
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      prefetch={PREFETCH_SCREEN}
                      {...voicesIntent(item.href)}
                      className={cn(
                        "text-sm transition-colors",
                        isActive
                          ? "font-medium text-foreground"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      {item.label}
                    </Link>
                  );
                })}
              </nav>
              {showNewBook ? (
                <Link
                  href={CREATE_HREF}
                  prefetch={PREFETCH_SCREEN}
                  aria-label={NAV.newBook}
                  title={NAV.newBook}
                  onClick={() => prepareNewAudiobook()}
                  className="inline-flex h-11 w-11 shrink-0 items-center justify-center text-sm text-muted-foreground transition-colors hover:text-foreground"
                >
                  <Plus aria-hidden="true" className="h-4 w-4" strokeWidth={1.5} />
                </Link>
              ) : null}
              <AuthControls
                identity={identity}
                callbackUrl={pathname || "/dashboard/queue"}
                menu={false}
              />
            </div>
          </div>
        </div>
      </header>

      <main className="container mx-auto flex-1 px-6 py-12 md:px-8 md:py-16">
        {children}
      </main>

      <footer className="container mx-auto px-4 pb-24 md:pb-8">
        <div className="flex justify-end">
          <Link
            href="/pricing"
            className="font-sans text-xs text-foreground/40 transition-colors hover:text-foreground/80"
          >
            {NAV.pricing}
          </Link>
        </div>
      </footer>


      <nav
        data-tab-bar=""
        className="md:hidden fixed bottom-0 left-0 right-0 z-50 h-[4.5rem] bg-background"
      >
        <div className="flex h-full items-center justify-around">
          {navItems.map((item) => {
            const isActive =
              pathname.startsWith(item.href) ||
              (item.href === LIBRARY_HREF &&
                pathname.startsWith("/dashboard/player"));
            return (
              <Link
                key={item.href}
                href={item.href}
                prefetch={PREFETCH_SCREEN}
                {...voicesIntent(item.href)}
                className={cn(
                  "flex flex-col items-center gap-1 px-3 py-2 text-xs",
                  isActive ? "font-medium text-foreground" : "text-muted-foreground"
                )}
              >
                <item.icon className="h-5 w-5" />
                {item.label}
              </Link>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
