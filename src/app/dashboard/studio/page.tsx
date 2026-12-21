import { redirect } from "next/navigation";
import { isStudioEnabled } from "@/lib/features/studio";
import { LIBRARY_HREF } from "@/lib/nav/routes";
import StudioWorkspace from "./studio-workspace";

export default function StudioPage() {
  if (!isStudioEnabled()) {
    redirect(LIBRARY_HREF);
  }
  return <StudioWorkspace />;
}
