/** @format */

import type { Config } from "./index.js";
import { hasDom, safe, tgWebApp } from "./context.js";
import { parseStartPayload } from "./links.js";

/** What the caller should do with a batch after an attempt. `hold` waits for a different initData. */
export type SendOutcome = "sent" | "retry" | "drop" | "hold";

/**
 * Largest total of request bodies that may be in flight with `keepalive`, with headroom under the
 * browsers' 64KB cap.
 *
 * `keepalive` is what lets a request outlive the page, and the cap is shared by every such request of
 * the page, not given to each. Past it the browser refuses the request outright, so without this the
 * flush of a closing Mini App is precisely the one that is lost.
 */
export const MAX_KEEPALIVE_BYTES = 60 * 1024;

/** How long an event may wait in storage for the next launch. */
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** A copy of the SDK that has not touched its stored events for this long is taken for dead. */
const ABANDONED_MS = 3 * 60 * 1000;
/** Share of localStorage one copy may take, in characters. The app needs the rest of its 5MB. */
const MAX_STORED_CHARS = 256 * 1024;
const MAX_WAIT_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const SAVE_DELAY_MS = 300;

const byteLength = (value: string) => new TextEncoder().encode(value).length;

/**
 * Classifies an HTTP status the way the ingest means it.
 *
 * The server returns 4xx specifically so a permanently bad batch stops being retried. 408 and 429 are
 * the two that genuinely mean "later", so they keep their retry.
 */
export function classifyStatus(status: number): SendOutcome {
  if (status >= 200 && status < 300) return "sent";
  if (status === 408 || status === 429) return "retry";
  if (status >= 400 && status < 500) return "drop";
  return "retry";
}

interface Options {
  botId: string;
  auth: Config["auth"];
  endpoint: string;
  flushMs: number;
  maxBatch: number;
  maxQueue: number;
  retryBaseMs: number;
  retryCount: number;
  log: (...args: any[]) => void;
  /** Called with the Telegram user id as soon as it is known, before anything is sent. */
  onUser: (userId: number) => void;
}

/** One copy's unsent events, as they lie in localStorage. */
interface Stored {
  /** When they were last touched. */
  t: number;
  /** 1 while their owner is on screen; 0 once it has let go of them and anybody may send them. */
  live: 0 | 1;
  /** The deep link of the launch they were recorded in. */
  start: string;
  e: any[];
}

/** localStorage, or nothing where the browser refuses it. */
const storage = () => safe(() => window.localStorage) || undefined;

/**
 * Gets recorded events to the ingest, and is the only part that decides when one may be forgotten.
 *
 * An event is in exactly one place at a time: in `queue`, in a request, or (once the page is hidden) in
 * localStorage. While the page is on screen, storage holds a copy of the queue in case the web view is
 * killed without notice.
 *
 * A request handed over while the page closes counts as delivered unless the server says otherwise. Its
 * answer usually comes after the page is gone, and Chromium reports such a request as failed while
 * delivering it. Sending it again at the next launch would be worse than losing a few: the server folds a
 * repeated EventId together only within one day, and bills it each time. That is why nothing is handed over
 * when the network was already known to be down.
 */
export function createDelivery(o: Options) {
  const prefix = `mx.q.${o.botId}.`;
  const instance = Math.random().toString(36).slice(2, 10);

  let queue: any[] = [];
  let running: Promise<void> | null = null;
  let flushTimer: any = null;
  let saveTimer: any = null;
  let rescueTimer: any = null;
  let wake: (() => void) | null = null;

  /** Recording: between start() and stop(). Away: hidden or stopped, so nothing may wait in memory. */
  let started = false;
  let away = false;
  let closing = false;
  /** Our own events lie in storage and no longer in `queue`. */
  let released = false;

  let initData = "";
  let refused = "";
  let user: number | undefined;
  let start = "";

  let failures = 0;
  /** The last request got no answer at all. */
  let unreachable = false;
  let keepaliveBytes = 0;
  const warned = new Set<string>();

  const keyOf = (userId = user) => `${prefix}${userId}.${instance}`;

  function warnOnce(message: string) {
    if (!warned.has(message)) console.warn(`[metriox] ${message}`);
    warned.add(message);
  }

  // ---- who is sending ----

  /** initData from the caller, or from Telegram itself. Empty while there is none. */
  function readAuth(): string | Promise<string> {
    const { auth } = o;
    const v: any = typeof auth === "function" ? auth() : auth || tgWebApp();
    return typeof v?.then === "function" ? v.then((x: any) => x?.initData || "") : v?.initData || "";
  }

  function authFailed(error: unknown) {
    warnOnce(`auth() failed, so events are waiting: ${error}`);
  }

  /** Learns what can be learnt without waiting. An auth() that answers with a promise is used when it does. */
  function peekAuth() {
    try {
      const now = readAuth();
      if (typeof now === "string") use(now);
      else now.then(use).catch(authFailed);
    } catch (error) {
      authFailed(error);
    }
  }

  function use(next: string) {
    if (!next || next === initData) return;
    const params = new URLSearchParams(next);
    const id = safe(() => JSON.parse(params.get("user") || "").id);
    if (user && id !== user) {
      // Another account. What is queued belongs to the previous one.
      release();
      queue = [];
    }

    initData = next;
    start = params.get("start_param") || "";
    if (id === user) return;
    user = id;
    released = false;
    if (user) {
      o.onUser(user);
      claim();
    }
  }

  // ---- storage ----

  function read(key: string): Stored | null {
    const v = safe(() => JSON.parse(storage()!.getItem(key)!));
    return v && Array.isArray(v.e) ? v : null;
  }

  function takeOwn() {
    if (!released) return;
    released = false;
    const own = read(keyOf());
    if (own) queue = own.e.concat(queue);
  }

  /** Copies the queue to storage. Returns whether all that is there can be relied on. */
  function save(live: 0 | 1): boolean {
    clearTimeout(saveTimer);
    saveTimer = null;
    const store = storage();
    if (!user || !store) return false;
    takeOwn();

    // The newest events are kept when they do not all fit.
    let from = queue.length;
    for (let room = MAX_STORED_CHARS; from > 0 && (room -= JSON.stringify(queue[from - 1]).length) > 0; ) from--;
    const value: Stored = { t: Date.now(), live, start, e: queue.slice(from) };

    try {
      if (queue.length) store.setItem(keyOf(), JSON.stringify(value));
      else store.removeItem(keyOf());
      return true;
    } catch {
      // What lies there now is older than the queue, and would be sent a second time.
      safe(() => store.removeItem(keyOf()));
      return false;
    }
  }

  function release() {
    if (!save(0)) return;
    queue = [];
    released = true;
  }

  /** Takes over what earlier launches of this person left unsent, and clears out what nobody came back for. */
  function claim() {
    const store = storage();
    if (!store || !user) return;
    takeOwn();

    const now = Date.now();
    const known = new Set(queue.map((e) => e.EventId));
    const found: any[] = [];

    for (const key of safe(() => Object.keys(store)) || []) {
      if (!key.startsWith("mx.q.") || key === keyOf()) continue;
      const left = read(key);
      const expired = !left || now - left.t > MAX_AGE_MS;
      const ours = key.startsWith(`${prefix}${user}.`) && left && (!left.live || now - left.t > ABANDONED_MS);
      if (!expired && !ours) continue;

      // Removed before anything is sent, so two launches cannot both take it.
      if (safe(() => (store.removeItem(key), true)) && !expired && left) {
        for (const e of left.e) {
          if (known.has(e.EventId) || now - Date.parse(e.EventDate) > MAX_AGE_MS) continue;
          known.add(e.EventId);
          found.push(left.start === start ? e : recordedUnder(left.start, e));
        }
      }
    }

    if (found.length) {
      o.log(`found ${found.length} unsent events of an earlier launch`);
      queue = found.concat(queue);
      trim();
    }
    save(1);
  }

  /**
   * The server credits every event to the deep link in the initData it came with. That is wrong for an
   * event of an earlier launch: it would date the new campaign before the person ever opened it. So such
   * an event names its own link, or an empty one when there was none.
   */
  function recordedUnder(link: string, e: any) {
    if (e.PropsString && "tg.start_raw" in e.PropsString) return e;
    return { ...e, PropsString: { ...e.PropsString, ...parseStartPayload(link) } };
  }

  // ---- queue ----

  function trim() {
    const excess = queue.length - o.maxQueue;
    if (excess <= 0) return;
    queue.splice(0, excess);
    o.log(`queue is full, dropped the ${excess} oldest events`);
  }

  /** Cuts the next batch off the queue: no more than maxBatch events and, past the first, `room` bytes. */
  function take(room: number, strict: boolean) {
    const head = `{"BotId":${JSON.stringify(o.botId)},"Auth":${JSON.stringify({ InitData: initData })},"Events":[`;
    const parts: string[] = [];
    let bytes = byteLength(head) + 2;

    while (parts.length < queue.length && parts.length < Math.max(1, o.maxBatch)) {
      const part = JSON.stringify(queue[parts.length]);
      const size = byteLength(part) + 1;
      if (bytes + size > room && (strict || parts.length)) break;
      parts.push(part);
      bytes += size;
    }

    return parts.length ? { events: queue.splice(0, parts.length), body: `${head}${parts.join(",")}]}`, bytes } : null;
  }

  async function post(batch: NonNullable<ReturnType<typeof take>>): Promise<SendOutcome> {
    const { events, body, bytes } = batch;
    const owner = user;
    const sentWith = initData;
    // A single event too large to travel with keepalive still goes, it just cannot outlive the page.
    const keepalive = keepaliveBytes + bytes <= MAX_KEEPALIVE_BYTES;
    if (keepalive) keepaliveBytes += bytes;

    // A request that never ends would hold up every event behind it.
    const abort = typeof AbortController === "function" ? new AbortController() : null;
    const timeout = setTimeout(() => abort?.abort(), REQUEST_TIMEOUT_MS);

    let outcome: SendOutcome = "retry";
    let detail = 0;
    try {
      const res = await fetch(o.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        keepalive,
        credentials: "omit",
        signal: abort?.signal,
      });
      outcome = classifyStatus(res.status);
      unreachable = false;
      detail = res.status;

      // Telegram signs initData once per launch and never again, so a long session can outlive it. The
      // events are fine: they wait for the next launch.
      const text = res.status === 401 || o.log !== noLog ? await Promise.resolve(safe(() => res.text())).catch(() => "") : "";
      if (res.status === 401 && /expired/i.test(text || "")) outcome = "hold";
      o.log(outcome, events.length, "events", events.map((e) => e.EventName), res.status, text);
    } catch (error) {
      // No verdict from the server, so it is worth another attempt, if there is anybody left to make it.
      if (closing) outcome = "sent";
      else unreachable = true;
      o.log("no answer", error);
    }
    clearTimeout(timeout);
    if (keepalive) keepaliveBytes -= bytes;

    if (outcome === "drop") warnOnce(`The server refused events for good: ${detail}. Set debug: true to see why.`);
    if (outcome === "hold") {
      refused = sentWith;
      warnOnce("This Mini App has been open longer than its initData is accepted. New events are kept and sent when it is opened again.");
    }
    if (outcome === "retry" || outcome === "hold") putBack(events, owner);
    return outcome;
  }

  function putBack(events: any[], owner: number | undefined) {
    if (owner !== user) {
      // The account changed meanwhile. Left in storage for its next launch.
      safe(() => storage()!.setItem(`${prefix}${owner}.${instance}r`, JSON.stringify({ t: Date.now(), live: 0, start: "", e: events })));
      return;
    }
    takeOwn();
    queue = events.concat(queue);
    trim();
    if (away) release();
    else save(1);
  }

  // ---- sending ----

  async function drain() {
    clearTimeout(flushTimer);
    flushTimer = null;
    try {
      const now = await readAuth();
      if (away) return; // hidden meanwhile, and sendAll() has dealt with the queue
      use(now);
    } catch (error) {
      authFailed(error);
      failures++;
      return;
    }
    claim();

    for (let attempt = 0; queue.length && !away; ) {
      if (!initData) {
        warnOnce("No Telegram initData yet, so events are waiting. Outside Telegram there is none and nothing is sent. Inside it, load telegram-web-app.js or pass `auth`.");
        failures++;
        return;
      }
      if (initData === refused) {
        failures++;
        return;
      }

      const outcome = await post(take(MAX_KEEPALIVE_BYTES, false)!);
      if (outcome === "retry") {
        if (attempt >= o.retryCount) {
          failures++;
          return;
        }
        await new Promise<void>((done) => {
          const t = setTimeout(done, o.retryBaseMs * 2 ** attempt++);
          wake = () => (clearTimeout(t), done());
        });
        wake = null;
      } else if (outcome !== "hold") {
        attempt = failures = 0;
        // Storage must not go on holding what has just been delivered.
        if (!away) save(1);
      }
    }
  }

  function schedule() {
    if (!started || away || flushTimer || !hasDom()) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flush();
    }, Math.min(o.flushMs * 2 ** Math.min(failures, 10), Math.max(MAX_WAIT_MS, o.flushMs)));
  }

  function flush(): Promise<void> {
    // There is no signed initData on a server: what a render records belongs to a place that cannot send it.
    if (!hasDom()) {
      queue = [];
      return Promise.resolve();
    }
    if (away) {
      sendAll();
      return Promise.resolve();
    }
    return (running ||= drain().finally(() => {
      running = null;
      if (away) release();
      else save(1);
      if (queue.length) schedule();
    }));
  }

  /**
   * Hands everything to the browser at once, because the page may not exist a moment later. Nothing here
   * may wait: an auth() that answers with a promise is represented by what it answered last.
   */
  function sendAll() {
    peekAuth();
    takeOwn();

    const stored = (unreachable || navigator.onLine === false) && save(0);
    if (initData && initData !== refused && !stored) {
      for (let batch; queue.length && (batch = take(MAX_KEEPALIVE_BYTES - keepaliveBytes, true)); ) {
        // What did not fit follows as soon as an answer frees the room, if the page is still there.
        void post(batch).then((outcome) => {
          if (away && !closing && (outcome === "sent" || outcome === "drop")) sendAll();
        });
      }
    }
    release();
    wake?.();
  }

  function stopTimers() {
    for (const t of [flushTimer, saveTimer, rescueTimer]) clearTimeout(t);
    flushTimer = saveTimer = null;
  }

  return {
    add(event: any) {
      queue.push(event);
      trim();
      if (!started) return;
      if (away) return sendAll();
      // While the server is not answering, a full queue is no reason to ask it again.
      if (queue.length >= o.maxBatch && !failures) void flush();
      else schedule();
      saveTimer ||= setTimeout(() => {
        if (!user) peekAuth();
        save(1);
      }, SAVE_DELAY_MS);
    },
    flush,
    /** Something changed for the better: the network is back, or Telegram has loaded. */
    retryNow() {
      failures = 0;
      unreachable = false;
      if (started && !away) void flush();
    },
    start() {
      started = true;
      away = closing = false;
      schedule();
      // A launch right after a crash finds events that still look owned.
      rescueTimer = setTimeout(() => void flush(), ABANDONED_MS + 1000);
    },
    hide(forGood: boolean) {
      stopTimers();
      away = true;
      closing ||= forGood;
      sendAll();
    },
    show() {
      if (!started || !away) return;
      away = closing = false;
      failures = 0;
      void flush();
    },
    stop() {
      if (!started) return;
      stopTimers();
      away = true;
      sendAll();
      started = false;
    },
  };
}

export const noLog = () => {};
