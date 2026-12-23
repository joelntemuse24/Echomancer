/**
 * The section playlist is written for the contiguous prefix that starts at
 * section 0. A later section finishing first is not enough. Fetching
 * `live.m3u8` before section 0 is playable only produces 404s. An already
 * attached session keeps polling so a growing playlist is not dropped.
 */
export function shouldFetchLivePlaylist(input: {
  section0Ready: boolean;
  attached: boolean;
}): boolean {
  return input.section0Ready || input.attached;
}
