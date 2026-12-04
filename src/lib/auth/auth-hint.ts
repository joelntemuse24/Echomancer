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
 * Runs at the end of `<body>`, before first paint. Sets `data-auth` and,
 * when the header slot is already parsed, the display name via `textContent`.
 * The source is static. The cookie value is never interpolated.
 */
export const AUTH_HINT_BOOT =
  "(function(){try{var p=document.cookie.split(';');function read(n){var k=n+'=';for(var i=0;i<p.length;i++){var s=p[i].replace(/^\\s+/,'');if(s.indexOf(k)===0)return s.slice(k.length);}return '';}var root=document.documentElement;var v=read('ec_signed_in');if(v==='1')root.dataset.auth='in';else if(v==='0')root.dataset.auth='out';var slot=document.querySelector('.auth-hint-name');function clear(){delete root.dataset.name;if(slot)slot.textContent='';}if(v!=='1'){clear();return;}var raw=read('ec_name');var name='';try{name=decodeURIComponent(raw.replace(/\\+/g,' '));}catch(e){if(raw&&!/%[0-9A-Fa-f]/.test(raw))name=raw.replace(/\\+/g,' ');}name=name.replace(/[\\r\\n\\t]/g,' ').replace(/\\s+/g,' ').trim();if(!name||name.length>" +
  NAME_HINT_MAX +
  "||name.indexOf('@')>=0||/user_|anon_/i.test(name)){clear();return;}if(!slot)return;slot.textContent=name;root.dataset.name='1';}catch(e){}})();";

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

/**
 * One decode of a Cookie header or `document.cookie` value. A `%` that
 * starts a hex escape but does not decode is dropped. A literal percent
 * (`100%`, already decoded, or stored that way) is kept.
 */
export function nameHintFromCookieValue(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const plus = raw.replace(/\+/g, " ");
  try {
    return nameHintValue(decodeURIComponent(plus));
  } catch {
    if (/%[0-9A-Fa-f]/.test(plus)) return null;
    return nameHintValue(plus);
  }
}

export function parseNameHintCookie(header: string | undefined | null): string | null {
  return nameHintFromCookieValue(cookieValue(header, NAME_HINT_COOKIE));
}

/** Signed-in bit plus a display name, from the two hint cookies. */
export function authHintFromCookiePair(
  signedIn: string | undefined | null,
  name: string | undefined | null
): { auth: AuthHint; name: string | null } {
  const auth = authHintFromValue(signedIn);
  if (auth !== "in") return { auth, name: null };
  // `cookies().get().value` is already decoded. Decoding again drops "100%".
  return { auth, name: nameHintValue(name) };
}

/**
 * Puts the hint cookies onto `<html>` after hydration. The boot script does
 * this before paint; React can clear an attribute it does not render.
 */
export function applyDocumentAuthHint(cookie: string | null | undefined): string | null {
  if (typeof document === "undefined") return null;
  const root = document.documentElement;
  const auth = parseAuthHintCookie(cookie);
  switch (auth) {
    case "in":
      root.dataset.auth = "in";
      break;
    case "out":
      root.dataset.auth = "out";
      break;
    case "unknown":
      delete root.dataset.auth;
      break;
    default: {
      const unreachable: never = auth;
      return unreachable;
    }
  }
  const name = auth === "in" ? parseNameHintCookie(cookie) : null;
  if (!name) {
    delete root.dataset.name;
    return null;
  }
  root.dataset.name = "1";
  return name;
}

/** Cookie read for the header. Null unless the signed-in bit and the name both pass. */
export function hintedNameFromCookieHeader(header: string | undefined | null): string | null {
  if (parseAuthHintCookie(header) !== "in") return null;
  return parseNameHintCookie(header);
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
