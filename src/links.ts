/** @format */

import { safe } from "./context.js";

/**
 * The names the server recognises inside a `start` / `startapp` value, in the order they are written:
 * `source-tgads_campaign-june`. A mirror of the backend's `TelegramStartPayload.CanonicalKeys`.
 */
const START_KEYS = ["source", "medium", "campaign", "content", "term", "ref"];
const MAX_START_LENGTH = 64;

/** What the server would record for a launch with this deep link, as event properties. */
export function parseStartPayload(raw: string): Record<string, string> {
  const link = /^[\w-]{1,64}$/.test(raw) ? raw : "";
  const out: Record<string, string> = { "tg.start_raw": link };
  for (const pair of link.split("_")) {
    const [, key, value] = /^([^-]+)-(.+)$/.exec(pair) || [];
    const name = key && `tg.start_${key.toLowerCase()}`;
    if (name && START_KEYS.includes(key.toLowerCase()) && !(name in out)) out[name] = value;
  }
  return out;
}

/** The page's UTM tags as a `start` value. A tag that does not fit is left out whole. */
function startPayloadOf(search: string): string {
  const params = new URLSearchParams(search);
  let out = "";
  for (const key of START_KEYS) {
    // "_" separates one tag from the next, so a value cannot contain it either.
    const value = (params.get(`utm_${key}`) || "").replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
    const next = value && `${out && `${out}_`}${key}-${value}`;
    if (next && next.length <= MAX_START_LENGTH) out = next;
  }
  return out;
}

export interface TagLinksOptions {
  /** Usernames of bots to tag besides those that end in "bot". Nothing else in a link tells a bot from a channel. */
  bots?: string[];
  /** Where to look. The whole document by default. */
  root?: ParentNode;
}

/**
 * For an ordinary website: puts the page's UTM tags into its links to a bot, so the bot's reports show
 * the campaign that brought the person to the site.
 *
 * `https://t.me/my_bot` on a page opened with `?utm_source=google&utm_campaign=june` becomes
 * `https://t.me/my_bot?start=source-google_campaign-june`. A link that already carries a value is left
 * alone, and so is everything that is not a link to a bot or its Mini App. Nothing is sent or stored.
 *
 * Returns how many links were changed. Call it again after adding links to the page.
 */
export function tagTelegramLinks(options: TagLinksOptions = {}): number {
  if (typeof document === "undefined") return 0;
  const payload = startPayloadOf(location.search);
  if (!payload) return 0;

  const bots = (options.bots || []).map((b) => b.replace(/^@/, "").toLowerCase());
  let changed = 0;

  (options.root || document).querySelectorAll<HTMLAnchorElement>("a[href]").forEach((a) => {
    const href = a.getAttribute("href")!;
    const url = safe(() => new URL(href, location.href));
    if (!url) return;

    let username: string | null;
    let app: string | null | undefined;
    if (url.protocol === "tg:") {
      if (!/^tg:(\/\/)?resolve\?/i.test(href)) return;
      username = url.searchParams.get("domain");
      app = url.searchParams.get("appname");
    } else {
      if (!/^https?:$/.test(url.protocol) || !/^(www\.)?(t\.me|telegram\.me|telegram\.dog)$/i.test(url.hostname)) return;
      const path = url.pathname.split("/").filter(Boolean);
      if (path.length > 2 || /^\d+$/.test(path[1] || "")) return; // a post, not an app
      [username, app] = [path[0], path[1]];
    }

    if (!username || !(/bot$/i.test(username) || bots.includes(username.toLowerCase()))) return;
    // Anything but an empty start/startapp means the link already does something of its own.
    const has = (name: string) => url.searchParams.has(name);
    if (url.searchParams.get("start") || url.searchParams.get("startapp")) return;
    if (["startgroup", "startchannel", "startattach", "attach", "post", "game"].some(has)) return;

    const name = app || has("startapp") ? "startapp" : "start";
    // Written by hand: URLSearchParams would also rewrite the parameters that were already there.
    const [base, hash] = href.split("#");
    const clean = base.replace(/([?&])start(app)?=?(?=&|$)&?/gi, "$1").replace(/[?&]$/, "");
    a.setAttribute("href", `${clean}${clean.includes("?") ? "&" : "?"}${name}=${payload}${hash === undefined ? "" : `#${hash}`}`);
    changed++;
  });

  return changed;
}
