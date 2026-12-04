"use client";

import { createContext, useContext, type ReactNode } from "react";

/** Display name from the request cookie. The server render and hydration share it. */
const AuthHintContext = createContext<string | null>(null);

export function AuthHintProvider({
  name,
  children,
}: {
  name: string | null;
  children?: ReactNode;
}) {
  return <AuthHintContext.Provider value={name}>{children}</AuthHintContext.Provider>;
}

export function useServerNameHint(): string | null {
  return useContext(AuthHintContext);
}
