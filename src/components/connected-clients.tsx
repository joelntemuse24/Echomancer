"use client";

import { useEffect, useState } from "react";
import { companionPlatform } from "@/lib/auth/companion-client";
import { READER_NAME } from "@/lib/reader/name";

type Client = { familyId: string; clientId: string; createdAt: number };
const endpoint = "/api/account/companions";

export function ConnectedClients() {
  const [clients, setClients] = useState<Client[] | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    void fetch(endpoint, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!Array.isArray(data.clients)) throw new Error();
        if (!controller.signal.aborted) setClients(data.clients);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("Could not load connected clients. Reload to try again.");
      });
    return () => controller.abort();
  }, []);

  async function disconnect(familyId: string) {
    setPending(familyId);
    setError("");
    try {
      const response = await fetch(endpoint, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ familyId }),
      });
      if (response.status !== 204) throw new Error();
      setClients((list) => list?.filter((item) => item.familyId !== familyId) ?? null);
    } catch {
      setError("Could not disconnect this client. Try again.");
    } finally {
      setPending(null);
    }
  }

  return (
    <section className="space-y-3 text-sm" aria-labelledby="connected-clients">
      <h2 id="connected-clients" className="text-muted-foreground">Connected clients</h2>
      {!clients && !error && <p role="status">Loading...</p>}
      {clients?.length === 0 && <p>No connected clients.</p>}
      <ul className="space-y-4">
        {clients?.map(({ familyId, clientId, createdAt }) => (
          <li key={familyId} className="flex items-center justify-between gap-4">
            <div>
              {READER_NAME} for {companionPlatform(clientId)}
              <p className="text-xs text-muted-foreground">Connected {new Date(createdAt).toLocaleString()}</p>
            </div>
            <button type="button" className="min-h-11 underline underline-offset-4 disabled:opacity-50"
              disabled={!!pending} onClick={() => void disconnect(familyId)}>
              {pending === familyId ? "Disconnecting..." : "Disconnect"}
            </button>
          </li>
        ))}
      </ul>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
