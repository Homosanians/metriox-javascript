/** @format */

import type { MetrioxClient } from "./index.js";
import { currentPath, launchSource } from "./context.js";

/**
 * One opening of the app: from page load until the page is closed. Hiding it and coming back is the same
 * visit; a page restored from the back/forward cache after closing is a new one.
 */
export interface Visit {
  sessionId: string;
  source: Record<string, string>;
  /** app_opened has been recorded. */
  opened: boolean;
  closed: boolean;
  /** When the app last came on screen; null while it is hidden. */
  shownAt: number | null;
  activeMs: number;
  /** The last address seen, and the last one recorded as a page view. */
  path: string;
  viewed: string | null;
  /** The one client that records Telegram's own events, which carry nothing to tell two reports of one apart. */
  tgOwner?: MetrioxClient;
}

interface PageState {
  visits: Record<string, Visit>;
  /** What was already recorded, so that two copies of the SDK watching one page count it once. */
  seen: WeakMap<object, Set<unknown>>;
  listeners: Set<(method: string) => void>;
  /** Takes our wrapper off history again. Present while it is on. */
  unwrap?: () => void;
}

/**
 * State that belongs to the page rather than to a client. It lives on `window` because one page can load
 * the SDK more than once: the React entry and the script-tag build each carry their own copy.
 */
function page(): PageState {
  const key = Symbol.for("metriox.page");
  return ((globalThis as any)[key] ||= { visits: {}, seen: new WeakMap(), listeners: new Set() });
}

export const onScreen = () => typeof document !== "undefined" && document.visibilityState !== "hidden";

export function newVisit(botId: string, sessionId: string): Visit {
  return (page().visits[botId] = {
    sessionId,
    source: launchSource(),
    opened: false,
    closed: false,
    shownAt: onScreen() ? performance.now() : null,
    activeMs: 0,
    path: currentPath(),
    viewed: null,
  });
}

export const visitOf = (botId: string): Visit | undefined => page().visits[botId];

/** True the first time `who` reports this browser event. */
export function firstReport(event: object, who: unknown): boolean {
  const { seen } = page();
  const by = seen.get(event) || new Set();
  seen.set(event, by);
  return !by.has(who) && !!by.add(who);
}

/**
 * Calls `listener` after every pushState and replaceState. However many listeners there are, history is
 * wrapped once. The original comes back with the last of them, unless somebody has wrapped it since: then
 * ours stays underneath and only passes calls on.
 */
export function onHistoryChange(listener: (method: string) => void): () => void {
  const state = page();
  state.listeners.add(listener);

  if (!state.unwrap) {
    const originals = { pushState: history.pushState, replaceState: history.replaceState };
    const ours: Record<string, any> = {};

    for (const method of ["pushState", "replaceState"] as const) {
      history[method] = ours[method] = function (this: History, ...args: any[]) {
        const result = originals[method].apply(this, args as any);
        state.listeners.forEach((fn) => fn(method));
        return result;
      };
    }

    state.unwrap = () => {
      if (history.pushState !== ours.pushState || history.replaceState !== ours.replaceState) return;
      Object.assign(history, originals);
      state.unwrap = undefined;
    };
  }

  return () => {
    state.listeners.delete(listener);
    if (!state.listeners.size) state.unwrap?.();
  };
}
