import { JOB_LIST_UNFILED } from "@/lib/jobs/serialize";

/** Library list URL. Root is unfiled titles; a folder pages only that folder. */
export function libraryJobsListUrl(folderId: string | null, page = 1): string {
  const params = new URLSearchParams();
  params.set("folderId", folderId ?? JOB_LIST_UNFILED);
  if (page > 1) params.set("page", String(page));
  return `/api/jobs?${params.toString()}`;
}

export function libraryFolderScreenKey(folderId: string): string {
  return `jobs:folder:${folderId}`;
}
