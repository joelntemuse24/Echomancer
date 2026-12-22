/**
 * Folder empty copy is only honest after the folder list has loaded and
 * there is no older page left. A first page of newer unfiled titles used
 * to hide every book in the folder and still show "Load more titles".
 */
export function libraryFolderShowsEmpty(opts: {
  inFolder: boolean;
  visibleCount: number;
  loading: boolean;
  hasOlder: boolean;
}): boolean {
  return opts.inFolder && !opts.loading && !opts.hasOlder && opts.visibleCount === 0;
}

export function libraryRootShowsEmptyCopy(opts: {
  inFolder: boolean;
  visibleCount: number;
  jobCount: number;
}): boolean {
  return !opts.inFolder && opts.visibleCount === 0 && opts.jobCount > 0;
}
