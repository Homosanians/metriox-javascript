/** @format */

import type { ClickMode, EventType, MetrioxClient, mergeAuto } from "./index.js";
import { currentPath, safe, tgWebApp } from "./context.js";
import { firstReport, onHistoryChange, type Visit } from "./page.js";

/**
 * The Telegram WebApp events worth recording, the category each belongs to, and the fields kept from
 * what Telegram hands the app with it. `mainButtonClicked` is recorded as `tg_main_button_clicked`.
 *
 * The fields are an allow-list because several of these carry something the person did not choose to send
 * us: scanned and pasted text, a location, and the biometric token, which is a credential. That such a
 * thing happened is analytics; its contents are the user's.
 *
 * Unknown events are simply absent on older clients — `onEvent` accepts the subscription and never
 * fires, which is the correct outcome and needs no version gate. Motion sensors and safe-area changes
 * are left out: they fire many times a second and say nothing about what the person did.
 */
const TG_EVENTS: Array<[event: string, type: EventType, keep?: string]> = [
  ["mainButtonClicked", "interaction"],
  ["secondaryButtonClicked", "interaction"],
  ["backButtonClicked", "interaction"],
  ["settingsButtonClicked", "interaction"],
  ["popupClosed", "interaction", "button_id"],
  ["scanQrPopupClosed", "interaction"],
  ["writeAccessRequested", "interaction", "status"],
  ["contactRequested", "interaction", "status"],
  ["biometricAuthRequested", "interaction", "isAuthenticated"],
  ["locationRequested", "interaction"],
  ["homeScreenAdded", "interaction"],
  ["homeScreenChecked", "platform", "status"],
  ["shareMessageSent", "interaction"],
  ["shareMessageFailed", "platform", "error"],
  ["emojiStatusSet", "interaction"],
  ["emojiStatusFailed", "platform", "error"],
  ["emojiStatusAccessRequested", "interaction", "status"],
  ["fileDownloadRequested", "interaction", "status"],
  ["qrTextReceived", "interaction"],
  ["clipboardTextReceived", "interaction"],
  ["invoiceClosed", "payment", "status"],
  ["themeChanged", "platform"],
  ["viewportChanged", "platform"],
  ["fullscreenChanged", "platform"],
  ["fullscreenFailed", "platform", "error"],
  ["activated", "platform"],
  ["deactivated", "platform"],
];

const snake = (name: string) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

const CLICKABLE = "a,button,[role=button],input[type=submit],input[type=button]";
const EDITABLE = "input,textarea,select,[contenteditable]:not([contenteditable=false])";
const MAX_LABEL = 100;

/** The words on an element, leaving out anything a person may have typed. */
function textOf(el: Element): string {
  let out = "";
  const visit = (node: Node) => {
    if (out.length > MAX_LABEL * 2) return;
    if (node.nodeType === 3) out += node.nodeValue;
    else if (node.nodeType === 1 && !(node as Element).matches(`${EDITABLE},[data-mx-ignore],script,style`)) {
      node.childNodes.forEach(visit);
      out += " ";
    }
  };
  visit(el);
  return out;
}

function labelOf(el: Element): string {
  // On these two inputs `value` is the caption the developer wrote.
  const text = el.matches("input[type=submit],input[type=button]")
    ? (el as HTMLInputElement).value
    : el.closest(EDITABLE)
      ? ""
      : el.getAttribute("aria-label") || textOf(el) || el.getAttribute("title") || "";
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_LABEL);
}

/** Who a browser event is counted for. Two clients of one bot on a page are one counter. */
const counterOf = (client: MetrioxClient) => (client as any).botId ?? client;

/** Records clicks inside `root`. Shared by `auto.clicks` and the React provider's `auto`. */
export function watchClicks(client: MetrioxClient, root: EventTarget, mode: ClickMode): () => void {
  const onClick = (e: Event) => {
    const target = e.target as Element | null;
    const tagged = target?.closest?.("[data-mx]");
    const clicked = target?.closest?.(CLICKABLE);
    const el = tagged || (mode === "tagged" ? null : clicked);
    if (!el || el.closest("[data-mx-ignore]") || target!.closest("[data-mx-ignore]")) return;
    if (!firstReport(e, counterOf(client))) return;

    const label = labelOf(clicked && el.contains(clicked) ? clicked : el);
    client.interaction("click", {
      ...(tagged && { mx: tagged.getAttribute("data-mx") || "" }),
      ...(label && { label }),
      tag: el.tagName,
      id: el.id || "",
    });
  };

  root.addEventListener("click", onClick, true);
  return () => root.removeEventListener("click", onClick, true);
}

/** Records form submits inside `root`. */
export function watchForms(client: MetrioxClient, root: EventTarget): () => void {
  const onSubmit = (e: Event) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement) || form.closest("[data-mx-ignore]")) return;
    if (!firstReport(e, counterOf(client))) return;
    // getAttribute, and not form.action: without the attribute that property is the address of the page,
    // with Telegram's signed launch data in it. A field named "action" would also hide it.
    const attr = (name: string) => form.getAttribute(name) || "";
    client.interaction("form_submit", { formId: attr("id"), method: form.method || "", action: attr("action") });
  };

  root.addEventListener("submit", onSubmit, true);
  return () => root.removeEventListener("submit", onSubmit, true);
}

/**
 * Calls `ready` once Telegram's script is there. It may be loaded after init(), and until then there is no
 * platform to report, nothing to subscribe to and no initData. Given up on after half a minute.
 */
export function whenTelegramLoads(ready: () => void): () => void {
  if (tgWebApp()) {
    ready();
    return () => {};
  }
  let tries = 60;
  const timer = setInterval(() => {
    if (!tgWebApp() && --tries) return;
    clearInterval(timer);
    if (tries) ready();
  }, 500);
  return () => clearInterval(timer);
}

/** Subscribes to Telegram's own events. Called once Telegram's script is there, which may be after init(). */
export function watchTelegram(client: MetrioxClient, visit: () => Visit): () => void {
  const wa = tgWebApp();
  if (typeof wa?.onEvent !== "function") return () => {};

  const cleanups: Array<() => void> = [];
  let lastViewportH: number | null = null;

  for (const [event, type, keep] of TG_EVENTS) {
    const handler = (arg?: any) => {
      if ((visit().tgOwner ||= client) !== client) return;

      // The viewport is the one subscription here that fires without the user doing anything,
      // and it fires in bursts: every frame of an animated resize, then the settled value, and
      // the same settled value again on the way back. Unfiltered, opening the keyboard once can
      // enqueue a dozen events that each carry the full context block — enough to push the
      // maxQueue eviction that drops the purchase event the customer actually cared about.
      //
      // Two filters, because they catch different things: isStateStable drops the intermediate
      // frames of one gesture, and the height comparison drops a settled value we already
      // reported. Only a viewport the user has not been in before is worth an event.
      if (event === "viewportChanged") {
        if (arg && arg.isStateStable === false) return;

        const h = typeof wa.viewportHeight === "number" ? Math.round(wa.viewportHeight) : null;
        if (h !== null && h === lastViewportH) return;
        lastViewportH = h;
      }

      const value = keep && arg?.[keep];
      client.track(`tg_${snake(event)}`, value != null && keep ? { [snake(keep)]: value } : {}, { type });
    };

    safe(() => wa.onEvent(event, handler));
    cleanups.push(() => wa.offEvent?.(event, handler));
  }

  return () => {
    if (visit().tgOwner === client) visit().tgOwner = undefined;
    cleanups.forEach((fn) => safe(fn));
  };
}

/** Everything that listens to the page itself. Telegram and the opening and closing of the app are apart. */
export function watchPage(client: MetrioxClient, enabled: ReturnType<typeof mergeAuto>, visit: () => Visit): () => void {
  const cleanups: Array<() => void> = [];
  const describe = (path: string) => ({ path, title: document.title });

  const listen = (event: string, fn: (e: any) => void) => {
    const once = (e: Event) => firstReport(e, counterOf(client)) && fn(e);
    window.addEventListener(event, once);
    cleanups.push(() => window.removeEventListener(event, once));
  };

  if (enabled.page) {
    const v = visit();
    const path = currentPath();
    if (v.viewed !== path) {
      v.viewed = path;
      client.page("page_view", describe(path));
    }
  }

  if (enabled.nav) {
    const screenOf = (path: string) => path.replace(/\?[^#]*/, "");
    const onMove = (method: string) => {
      const v = visit();
      const path = currentPath();
      if (path === v.path) return;
      const from = v.path;
      v.path = v.viewed = path;
      // Filters and search boxes keep themselves in the address with replaceState, one call per keystroke.
      if (method === "replaceState" && screenOf(path) === screenOf(from)) return;
      client.page("navigation", describe(path));
    };

    cleanups.push(onHistoryChange(onMove));
    listen("popstate", () => onMove("popstate"));
  }

  if (enabled.clicks) cleanups.push(watchClicks(client, document, enabled.clicks));
  if (enabled.forms) cleanups.push(watchForms(client, document));

  if (enabled.errors) {
    listen("error", (e: ErrorEvent) => client.track("error_unhandled", { message: e.message || "", source: (e.filename || "").split("#")[0], line: e.lineno || 0, col: e.colno || 0 }));
    listen("unhandledrejection", (e: PromiseRejectionEvent) => client.track("promise_rejection", { message: String(e.reason?.message || e.reason || "") }));
  }

  return () => cleanups.forEach((fn) => safe(fn));
}
