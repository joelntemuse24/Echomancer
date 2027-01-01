import { createHash } from "node:crypto";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SonalitHomeCorner } from "@/components/sonalit-logo";
import { validateClient } from "@/lib/auth/companion";
import { isDurableUserId, SESSION_COOKIE, verifySessionToken } from "@/lib/auth/session";
import { READER_NAME } from "@/lib/reader/name";
import { getReadingVoice } from "@/lib/reader/voice";
import { CompanionConsent } from "./consent";

export const metadata: Metadata = {
  title: `Connect ${READER_NAME}`,
  robots: { index: false },
  referrer: "no-referrer",
};

type Params = Record<string, string | string[] | undefined>;

async function consent(params: Params) {
  const { client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, state } = params;
  if (typeof clientId !== "string" || typeof redirectUri !== "string" ||
      params.code_challenge_method !== "S256" ||
      typeof challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
      typeof state !== "string" || !/^[A-Za-z0-9_-]{1,512}$/.test(state) ||
      !validateClient(clientId, redirectUri)) {
    return <p role="alert">Invalid connection request. Start again from {READER_NAME}.</p>;
  }

  const session = await verifySessionToken((await cookies()).get(SESSION_COOKIE)?.value);
  if (!session || !isDurableUserId(session.userId)) {
    const query = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge,
      code_challenge_method: "S256", state,
    });
    redirect(`/sign-in?next=${encodeURIComponent(`/auth/companion?${query}`)}`);
  }

  const { userId } = session;
  // The layout can import a legacy browser pick during hydration. Still ask
  // for confirmation when this connection began without an account default.
  const needsConfirmation = (await getReadingVoice(userId)) === null;
  const viewerKey = createHash("sha256").update(userId).digest("hex").slice(0, 16);
  return <CompanionConsent key={state} viewerKey={viewerKey} needsConfirmation={needsConfirmation}
    request={{ userId, clientId, redirectUri, challenge, state }} />;
}

export default async function CompanionPage({ searchParams }: { searchParams: Promise<Params> }) {
  return (
    <main className="relative min-h-screen px-8 py-24 text-foreground">
      <SonalitHomeCorner />
      <div className="mx-auto max-w-sm space-y-8 font-sans text-sm">
        <h1 className="font-serif text-5xl font-light tracking-tight">Connect {READER_NAME}</h1>
        {await consent(await searchParams)}
      </div>
    </main>
  );
}
