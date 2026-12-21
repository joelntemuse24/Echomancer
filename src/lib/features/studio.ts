/**
 * Studio is not production-ready. It stays in the tree so it can be turned
 * back on with `NEXT_PUBLIC_STUDIO_ENABLED=true`. Unset, or any other value,
 * keeps it off.
 */
export function isStudioEnabled(): boolean {
  return process.env.NEXT_PUBLIC_STUDIO_ENABLED === "true";
}
