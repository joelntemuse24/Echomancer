/**
 * Non-HttpOnly hints the header can read before `/api/viewer`.
 *
 * `ec_signed_in` is 1 or 0. `ec_name` is the display name only: no email,
 * no id. The session cookie stays HttpOnly. `/api/viewer` is still the
 * source of truth and replaces the label when it returns.
 */

export const AUTH_HINT_COOKIE = "ec_signed_in";
export const NAME_HINT_COOKIE = "ec_name";
export const NAME_HINT_MAX = 80;

export type AuthHint = "in" | "out" | "unknown";

/**
 * Runs before first paint. Sets `data-auth` and, for a signed-in visitor
 * with a name hint, `--auth-name` so the header can show that name.
 */
export const AUTH_HINT_BOOT =
  "(function(){try{var p=document.cookie.split('; ');function read(n){var k=n+'=';for(var i=0;i<p.length;i++){if(p[i].indexOf(k)===0)return p[i].slice(k.length);}return '';}var v=read('ec_signed_in');if(v==='1')document.documentElement.dataset.auth='in';else if(v==='0')document.documentElement.dataset.auth='out';if(v!=='1')return;var raw=read('ec_name');var name='';try{name=decodeURIComponent(raw.replace(/\\+/g,' '));}catch(e){name='';}name=name.replace(/\\s+/g,' ').trim();if(!name||name.length>80||name.indexOf('@')>=0)return;document.documentElement.dataset.name='1';document.documentElement.style.setProperty('--auth-name',JSON.stringify(name));}catch(e){}})();";

export function authHintFromValue(value: string | undefined | null): AuthHint {
  if (value === "1") return "in";
  if (value === "0") return "out";
  return "unknown";
}

function cookieValue(header: string | undefined | null, name: string): string | null {
  if (!header) return null;
  const parts = header.split(";");
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(`${name}=`)) continue;
    return trimmed.slice(name.length + 1);
  }
  return null;
}

export function parseAuthHintCookie(header: string | undefined | null): AuthHint {
  return authHintFromValue(cookieValue(header, AUTH_HINT_COOKIE));
}

/**
 * Display name safe to put in the hint cookie. Empty, too long, or an
 * address is left out. The caller does not pass an email or an id.
 */
export function nameHintValue(name: string | null | undefined): string | null {
  if (!name) return null;
  const trimmed = name.replace(/[\r\n\t]/g, " ").replace(/\s+/g, " ").trim();
  if (!trimmed || trimmed.length > NAME_HINT_MAX) return null;
  if (trimmed.includes("@")) return null;
  if (/user_|anon_/i.test(trimmed)) return null;
  return trimmed;
}

export function parseNameHintCookie(header: string | undefined | null): string | null {
  const raw = cookieValue(header, NAME_HINT_COOKIE);
  if (!raw) return null;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    decoded = raw;
  }
  return nameHintValue(decoded);
}

/**
 * What the header shows before `/api/viewer`, and after it.
 * A name hint is used only while the viewer has not answered.
 */
export function visibleHeaderLabel(
  hint: AuthHint,
  nameHint: string | null,
  identity: { signedIn: boolean; name?: string | null; email?: string | null } | null
): string {
  if (identity?.signedIn) return identity.name || identity.email || "account";
  if (identity && !identity.signedIn) return "sign-in";
  if (hint === "out") return "sign-in";
  if (hint === "in") return nameHint || "account";
  return "reserved";
}

/**
 * The home intro is the signed-out line. A known signed-in visitor never
 * sees it. Unknown stays hidden until the hint or the viewer says otherwise.
 */
export function showSignedOutIntro(
  hint: AuthHint,
  signedIn: boolean | null
): boolean {
  if (signedIn === true) return false;
  if (signedIn === false) return true;
  return hint === "out";
}

/** What the header slot shows before, and after, `/api/viewer`. */
export function headerAuthKind(
  hint: AuthHint,
  identity: { signedIn: boolean } | null
): "sign-in" | "account" | "reserved" {
  if (identity?.signedIn) return "account";
  if (identity && !identity.signedIn) return "sign-in";
  if (hint === "out") return "sign-in";
  if (hint === "in") return "account";
  return "reserved";
}
