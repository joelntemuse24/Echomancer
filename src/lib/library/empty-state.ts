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
  foldersReady: boolean;
  filedCount: number;
  hasOlder: boolean;
}): boolean {
  if (opts.inFolder || opts.visibleCount > 0) return false;
  if (opts.hasOlder) return true;
  return opts.foldersReady && opts.filedCount > 0;
}

/** True empty library: unfiled is empty and no folder holds a book. */
export function libraryRootShowsNoBooks(opts: {
  inFolder: boolean;
  unfiledCount: number;
  loading: boolean;
  foldersReady: boolean;
  filedCount: number;
}): boolean {
  return (
    !opts.inFolder &&
    !opts.loading &&
    opts.unfiledCount === 0 &&
    opts.foldersReady &&
    opts.filedCount === 0
  );
}
