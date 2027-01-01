/** @format */

import type { TelegramInfo } from "./index.js";

/**
 * True when there is a browser to instrument.
 *
 * Next, Nuxt, SvelteKit and Angular Universal all evaluate the module and run component setup on
 * the server first, where neither global exists. `init()` used to attach its unload listeners
 * unconditionally, so it threw a ReferenceError on every one of them — the SDK could not be called
 * from a component at all, only from inside an already-mounted callback.
 *
 * The failure was easy to miss because it happens during render: the framework reports its own
 * hydration error, and the SDK does not appear in the stack a developer reads first.
 */
export function hasDom(): boolean {
  return typeof window !== "undefined" && typeof document !== "undefined";
}

/** The Telegram bridge, or undefined — the SDK also loads in a plain browser and must not throw. */
export function tgWebApp(): any {
  return (globalThis as any).Telegram?.WebApp;
}

/** What `read` returns, or undefined when it throws. */
export function safe<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/**
 * Context that cannot change during a launch: which client, which device, which session.
 *
 * Key naming here is load-bearing. Since the ingest started stamping `EventOrigin = "platform"` on
 * this endpoint (audit A3) the promote-shim is *live* on WebApp events — a property literally named
 * `tg.<field>` gets lifted into the reserved `$tg` section whenever `<field>` is canonical. That is
 * a trap for exactly this data: `$tg.chat_type` already means *the message chat's* type, so a
 * WebApp key of that name would silently conflate two different fields. The server's own registry
 * keeps them apart as `webapp_chat_type`, and nothing below uses a `tg.` prefix for the same
 * reason — `tg_` is an ordinary custom key and stays at the top level.
 *
 * Every number is an integer on purpose: a server without `PropsFloat` files a fraction as text.
 * Device pixel ratio is therefore scaled by 100 rather than rounded away — 1.5 and 2.0 are different
 * devices.
 *
 * `telegram` stands in for `window.Telegram` in apps that talk to Telegram through another library.
 */
export function collectStaticContext(sessionId: string, telegram?: TelegramInfo): Record<string, any> {
  const wa = { ...pick(tgWebApp()), ...telegram };
  const nav: any = (globalThis as any).navigator;
  const scr: any = (globalThis as any).screen;

  const ctx: Record<string, any> = { session_id: sessionId };

  ctx.tg_platform = wa.platform;
  ctx.tg_client_version = wa.version;
  ctx.tg_color_scheme = wa.colorScheme;

  if (nav) ctx.language = nav.language;
  ctx.timezone = safe(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  ctx.referrer = safe(() => document.referrer) || undefined;

  if (scr) {
    ctx.screen_w = scr.width;
    ctx.screen_h = scr.height;
  }

  const dpr = safe(() => (globalThis as any).devicePixelRatio);
  if (typeof dpr === "number" && dpr > 0) ctx.dpr_x100 = Math.round(dpr * 100);

  return ctx;
}

/**
 * Context that moves while the app is open. Read at enqueue time rather than at flush time, so a
 * batched event reports the viewport it actually happened in.
 */
export function collectDynamicContext(): Record<string, any> {
  const wa = tgWebApp();
  const ctx: Record<string, any> = {};

  ctx.path = currentPath();

  const w = safe(() => (globalThis as any).innerWidth);
  const h = safe(() => (globalThis as any).innerHeight);
  if (typeof w === "number") ctx.viewport_w = Math.round(w);
  if (typeof h === "number") ctx.viewport_h = Math.round(h);

  if (wa) {
    if (typeof wa.viewportHeight === "number") ctx.tg_viewport_h = Math.round(wa.viewportHeight);
    if (typeof wa.isExpanded === "boolean") ctx.tg_is_expanded = wa.isExpanded;
    // Mini Apps 8.0+; absent on older clients, and absent is the honest answer there.
    if (typeof wa.isFullscreen === "boolean") ctx.tg_is_fullscreen = wa.isFullscreen;
    if (typeof wa.isActive === "boolean") ctx.tg_is_active = wa.isActive;
  }

  return ctx;
}

const pick = (wa: any): TelegramInfo => (wa ? { platform: wa.platform, version: wa.version, colorScheme: wa.colorScheme } : {});

/**
 * The address of the screen, without anything secret.
 *
 * The hash is read only when it is a route (`#/cart`). Telegram opens a Mini App with the signed
 * initData in the hash, and whoever holds that string can write events as the person.
 */
export function currentPath(): string {
  return (
    safe(() => {
      const route = location.hash.startsWith("#/") ? location.hash.split(/[?&]?tgWebApp/)[0] : "";
      return location.pathname + location.search.replace(/(tgWebAppData=)[^&]*/, "$1") + route;
    }) || ""
  );
}

/** Where this launch came from, as far as the page's own address says: `mx_source` and the UTM tags. */
export function launchSource(): Record<string, string> {
  const out: Record<string, string> = {};
  const params = safe(() => new URLSearchParams(location.search));
  for (const key of ["mx_source", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
    const value = params?.get(key);
    if (value) out[key] = value.slice(0, 256);
  }
  return out;
}
