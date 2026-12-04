/** Hide and close stop the pings. A visible tab does not. */
export function omnivoiceWarmShouldStop(input: {
  type: string;
  visibilityState?: string;
}): boolean {
  if (input.type === "pagehide") return true;
  return input.type === "visibilitychange" && input.visibilityState === "hidden";
}
