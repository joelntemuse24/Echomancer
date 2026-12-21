export interface StudioPrefetchPayload {
  studio: unknown;
  voices: unknown;
  pronunciation: unknown;
}

const cache = new Map<string, Promise<StudioPrefetchPayload>>();

export function prefetchStudio(jobId: string): Promise<StudioPrefetchPayload> {
  const existing = cache.get(jobId);
  if (existing) return existing;
  const pending = Promise.all([
    fetch(`/api/jobs/${jobId}/studio`).then(async (response) => {
      if (!response.ok) throw new Error("Could not open Studio");
      return response.json();
    }),
    fetch("/api/tts/voices").then(async (response) => (response.ok ? response.json() : { voices: [] })),
    fetch(`/api/jobs/${jobId}/pronunciation`).then(async (response) =>
      response.ok ? response.json() : { entries: [], suggestions: [] }
    ),
  ]).then(([studio, voices, pronunciation]) => ({ studio, voices, pronunciation }));
  cache.set(jobId, pending);
  pending.catch(() => {
    cache.delete(jobId);
  });
  return pending;
}

export function invalidateStudioPrefetch(jobId: string): void {
  cache.delete(jobId);
}

export function peekStudioPrefetch(jobId: string): Promise<StudioPrefetchPayload> | undefined {
  return cache.get(jobId);
}
