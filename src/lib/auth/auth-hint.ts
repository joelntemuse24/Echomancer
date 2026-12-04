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
 * Runs before first paint. Sets `data-auth` only. The display name is
 * written with `textContent` by {@link authHintNameScript}, never here.
 */
export const AUTH_HINT_BOOT =
  "(function(){try{var p=document.cookie.split(';');function read(n){var k=n+'=';for(var i=0;i<p.length;i++){var s=p[i].replace(/^\\s+/,'');if(s.indexOf(k)===0)return s.slice(k.length);}return '';}var v=read('ec_signed_in');if(v==='1')document.documentElement.dataset.auth='in';else if(v==='0')document.documentElement.dataset.auth='out';}catch(e){}})();";

/**
 * Inline script placed immediately after the name slot. The source is
 * static: the cookie value is applied with `textContent` after the same
 * checks as {@link paintAuthHintName}. `elementId` is a React `useId`.
 */
export function authHintNameScript(elementId: string): string {
  return (
    "(function(){try{var el=document.getElementById(" +
    JSON.stringify(elementId) +
    ");if(!el)return;var p=document.cookie.split(';');function read(n){var k=n+'=';for(var i=0;i<p.length;i++){var s=p[i].replace(/^\\s+/,'');if(s.indexOf(k)===0)return s.slice(k.length);}return '';}function clear(){el.textContent='';delete document.documentElement.dataset.name;}if(read('ec_signed_in')!=='1'){clear();return;}var raw=read('ec_name');var name='';try{name=decodeURIComponent(raw.replace(/\\+/g,' '));}catch(e){name='';}name=name.replace(/\\s+/g,' ').trim();if(!name||name.length>" +
    NAME_HINT_MAX +
    "||name.indexOf('@')>=0||/user_|anon_/i.test(name)){clear();return;}document.documentElement.dataset.name='1';el.textContent=name;}catch(e){}})();"
  );
}

/** Same rules as the inline script. Used after hydration and on soft navigations. */
export function paintAuthHintName(el: HTMLElement, cookie: string): void {
  const root = el.ownerDocument.documentElement;
  const name = parseAuthHintCookie(cookie) === "in" ? parseNameHintCookie(cookie) : null;
  if (!name) {
    el.textContent = "";
    delete root.dataset.name;
    return;
  }
  root.dataset.name = "1";
  el.textContent = name;
}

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

export function nameHintFromCookieValue(raw: string | undefined | null): string | null {
  if (!raw) return null;
  try {
    return nameHintValue(decodeURIComponent(raw.replace(/\+/g, " ")));
  } catch {
    return null;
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
  return { auth, name: nameHintFromCookieValue(name) };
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
