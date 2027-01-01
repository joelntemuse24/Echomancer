// Local cancellation is an optimization; the database is the authority.
const active = new Map<AbortController, { sessionId: string; familyId: string }>();

export function trackReaderCall(controller: AbortController, sessionId: string, familyId: string) {
  active.set(controller, { sessionId, familyId });
  return () => active.delete(controller);
}

export function cancelLocalSession(id: string) {
  for (const [controller, call] of active) if (call.sessionId === id) controller.abort();
}

export function cancelLocalFamily(id: string) {
  for (const [controller, call] of active) if (call.familyId === id) controller.abort();
}
