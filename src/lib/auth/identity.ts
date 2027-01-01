import { cookies } from "next/headers";
import { isStaleCustomerId } from "@/lib/billing/stripe";
import { getBillingCustomerIdNoMigrate, getPlanIdNoMigrate } from "@/lib/billing/store";
import { isEmailLoginConfigured } from "@/lib/auth/email-login";
import { getUserById, isGoogleOAuthConfigured } from "@/lib/auth/google";
import {
  SESSION_COOKIE,
  isDurableUserId,
  verifySessionToken,
} from "@/lib/auth/session";

export type ViewerIdentity =
  | { signedIn: false; googleEnabled: boolean; emailEnabled: boolean }
  | {
      signedIn: true;
      googleEnabled: boolean;
      emailEnabled: boolean;
      name: string | null;
      email: string | null;
      image: string | null;
      /** The resolved plan id, when the reader could compute one. */
      planId?: string | null;
      /** A stored Stripe customer id stands behind this account. */
      hasBillingCustomer?: boolean;
    };

export async function getViewerIdentity(): Promise<ViewerIdentity> {
  const googleEnabled = isGoogleOAuthConfigured();
  const emailEnabled = isEmailLoginConfigured();
  if (!process.env.TURSO_DATABASE_URL) {
    return { signedIn: false, googleEnabled, emailEnabled };
  }
  try {
    // No schema migration here. Home and sign-in only need the cookie, and
    // a signed-in lookup goes through getUserById, which migrates itself.
    // Running the jobs migrator first made every screen wait on Turso.
    const token = (await cookies()).get(SESSION_COOKIE)?.value;
    const session = await verifySessionToken(token);
    if (!session || !isDurableUserId(session.userId)) {
      return { signedIn: false, googleEnabled, emailEnabled };
    }
    const user = await getUserById(session.userId);
    // The plan rides along so a post-checkout landing can tell once the
    // webhook has granted it. Read without migrating (this path must not
    // wait on schema work), and a failure degrades to "unknown", never to
    // signed-out.
    const [planId, customerId] = await Promise.all([
      getPlanIdNoMigrate(session.userId).catch(() => null),
      getBillingCustomerIdNoMigrate(session.userId).catch(() => null),
    ]);
    return {
      signedIn: true,
      googleEnabled,
      emailEnabled,
      name: user?.name ?? null,
      email: user?.email ?? null,
      image: user?.image ?? null,
      planId,
      hasBillingCustomer: Boolean(customerId && !isStaleCustomerId(customerId)),
    };
  } catch {
    return { signedIn: false, googleEnabled, emailEnabled };
  }
}
