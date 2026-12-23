/**
 * The section playlist is written when section 0 is playable. Fetching
 * `live.m3u8` before that only produces 404s. An already attached session
 * keeps polling so a growing playlist is not dropped.
 */
export function shouldFetchLivePlaylist(input: {
  hasPlayableAudio: boolean;
  attached: boolean;
}): boolean {
  return input.hasPlayableAudio || input.attached;
}
