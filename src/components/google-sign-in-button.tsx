"use client";

import { signInWithGoogle } from "@/lib/auth/actions";
import { startNativeGoogleSignIn } from "@/lib/auth/app-sign-in-native";

export function GoogleSignInButton({
  next,
  className,
  label,
  role,
  onClick,
}: {
  next?: string;
  className: string;
  label: string;
  role?: "menuitem";
  onClick?: () => void;
}) {
  return (
    <form
      action={signInWithGoogle.bind(null, next)}
      onSubmit={(event) => {
        onClick?.();
        if (typeof window === "undefined") return;
        if (!window.EchomancerNative?.openSignIn) return;
        event.preventDefault();
        void startNativeGoogleSignIn(next ?? "/dashboard/queue");
      }}
    >
      <button type="submit" role={role} className={className}>
        {label}
      </button>
    </form>
  );
}
