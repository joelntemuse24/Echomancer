"use client";

import { useRef, useState } from "react";
import { signInWithGoogle } from "@/lib/auth/actions";
import {
  hasNativeGoogleSignIn,
  NATIVE_SIGN_IN_START_ERROR,
  startNativeGoogleSignIn,
} from "@/lib/auth/app-sign-in-native";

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
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const launchNative = (): boolean => {
    if (!hasNativeGoogleSignIn()) return false;
    if (inFlight.current) return true;
    inFlight.current = true;
    setError(null);
    // Start the async work before a menu-close callback can unmount this form.
    void startNativeGoogleSignIn(next ?? "/dashboard/queue")
      .then((result) => {
        if (!result.ok) setError(result.error);
      })
      .catch(() => {
        setError(NATIVE_SIGN_IN_START_ERROR);
      })
      .finally(() => {
        inFlight.current = false;
      });
    return true;
  };

  return (
    <>
      <form
        action={signInWithGoogle.bind(null, next)}
        onSubmit={(event) => {
          if (launchNative()) {
            event.preventDefault();
            onClick?.();
            return;
          }
          onClick?.();
        }}
      >
        <button
          type="submit"
          role={role}
          className={className}
          onClick={(event) => {
            if (!hasNativeGoogleSignIn()) return;
            event.preventDefault();
            launchNative();
            onClick?.();
          }}
        >
          {label}
        </button>
      </form>
      {error ? (
        <p role="alert" className="text-sm text-muted-foreground">
          {error}
        </p>
      ) : null}
    </>
  );
}
