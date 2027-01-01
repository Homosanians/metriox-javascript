/** @format */

import { vi } from "vitest";

/** Made-up initData of the right shape. Nothing here is signed by Telegram. */
export function initDataOf(userId: number, startParam?: string, authDate = 1_800_000_000) {
  const p = new URLSearchParams({ user: JSON.stringify({ id: userId, first_name: "Test" }), auth_date: String(authDate), signature: "fake" });
  if (startParam) p.set("start_param", startParam);
  return p.toString();
}

export type Reply = { status: number; body?: string } | "offline" | "hang";

/** Replaces fetch with an ingest that answers what `reply` says, and remembers every event it was given. */
export function fakeIngest(reply: (n: number) => Reply = () => ({ status: 202 })) {
  const requests: Array<{ body: any; init: any; reply: Reply }> = [];

  (globalThis as any).fetch = vi.fn((_url: string, init: any) => {
    const answer = reply(requests.length + 1);
    requests.push({ body: JSON.parse(init.body), init, reply: answer });
    if (answer === "offline") return Promise.reject(new TypeError("Failed to fetch"));
    if (answer === "hang") return new Promise(() => {});
    return Promise.resolve({ ok: answer.status < 300, status: answer.status, text: async () => answer.body ?? "" });
  });

  return {
    requests,
    /** Events of the requests that were answered 2xx, in order. */
    delivered: () => requests.filter((r) => typeof r.reply === "object" && r.reply.status < 300).flatMap((r) => r.body.Events as any[]),
    names: () => requests.flatMap((r) => r.body.Events.map((e: any) => e.EventName as string)),
  };
}

export function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

export const closePage = () => window.dispatchEvent(new Event("pagehide"));

const listening: Array<() => void> = [];
for (const target of [window, document]) {
  const add = target.addEventListener;
  target.addEventListener = function (this: any, type: string, fn: any, options?: any) {
    if (/^(visibilitychange|page|online)/.test(type)) listening.push(() => target.removeEventListener(type, fn, options));
    return add.call(target, type, fn, options);
  } as any;
}

/** What a page load resets and a test file does not: state kept on `window`, and everybody who was listening. */
export function newPageLoad() {
  for (const stop of listening.splice(0)) stop();
  if (vi.isFakeTimers()) vi.clearAllTimers();
  delete (globalThis as any)[Symbol.for("metriox.page")];
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
}

/** Lets promise chains finish without moving the clock. */
export const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
