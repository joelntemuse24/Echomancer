import { useState } from "react";
import { createRoot } from "react-dom/client";
import PlayerPage from "../src/app/dashboard/player/[id]/page";
import { PlaybackProvider } from "../src/components/playback-provider";

function AuditPlayer() {
  const [showPlayer, setShowPlayer] = useState(true);
  return <>
    <button onClick={() => {
      history.pushState(null, "", showPlayer ? "/dashboard/queue" : "/");
      setShowPlayer(!showPlayer);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }}>{showPlayer ? "Open fixture queue" : "Return to fixture player"}</button>
    {showPlayer && <PlayerPage />}
  </>;
}

createRoot(document.getElementById("root")!).render(
  <PlaybackProvider>
    <AuditPlayer />
  </PlaybackProvider>
);
