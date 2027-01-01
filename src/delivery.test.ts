/** @format */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { init, type Config, type MetrioxClient } from "./index";
import { closePage, fakeIngest, initDataOf, newPageLoad, setVisibility, settle } from "./testing";

const BOT = "11111111-1111-1111-1111-111111111111";
const realFetch = globalThis.fetch;
let clients: MetrioxClient[] = [];

function open(config: Partial<Config> = {}) {
  const c = init({ botId: BOT, auth: { initData: initDataOf(1) }, context: false, retryCount: 0, ...config });
  clients.push(c);
  return c;
}

const unique = (events: any[]) => new Set(events.map((e) => e.EventId)).size;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  newPageLoad();
});

afterEach(async () => {
  for (const c of clients) c.shutdown();
  clients = [];
  await settle();
  vi.useRealTimers();
  vi.restoreAllMocks();
  (globalThis as any).fetch = realFetch;
});

describe("closing", () => {
  it("shutdown sends what is still queued", async () => {
    const ingest = fakeIngest();
    const c = open();
    c.track("last_words");
    c.shutdown();
    await settle();

    expect(ingest.names()).toEqual(["last_words"]);
  });

  it("sends every queued event when the page goes, not one batch of them", async () => {
    const ingest = fakeIngest();
    const c = open({ maxBatch: 20, auth: () => Promise.resolve({ initData: initDataOf(1) }) });
    c.track("first");
    await c.flush();

    // Two batches' worth in one go: the flush that the 20th event starts is still waiting for auth().
    for (let i = 0; i < 45; i++) c.track(`e${i}`);
    closePage();

    // Nothing is awaited: the page is gone when the handler returns.
    expect(ingest.names().filter((n) => n !== "first")).toHaveLength(45);
    expect(ingest.requests.every((r) => r.init.keepalive)).toBe(true);
  });

  it("sends a batch that was waiting for its next attempt", async () => {
    const ingest = fakeIngest((n) => ({ status: n === 1 ? 503 : 202 }));
    const c = open({ retryCount: 3, retryBaseMs: 10_000 });
    c.track("retrying");
    void c.flush();
    await settle();
    expect(ingest.requests).toHaveLength(1);

    closePage();
    await settle();

    expect(ingest.delivered().map((e) => e.EventName)).toEqual(["retrying"]);
  });

  // "offline" is what Chromium says of a request it is delivering while it tears the page down.
  it.each(["hang", "offline"] as const)("keeps the requests of one close inside the browser's shared 64KB, and the rest for the next launch (%s)", async (answer) => {
    const first = fakeIngest(() => answer);
    const c = open();
    for (let i = 0; i < 30; i++) c.track("big", { i, blob: "ы".repeat(2000) });
    closePage();
    await settle();

    const bytes = first.requests.filter((r) => r.init.keepalive).reduce((sum, r) => sum + new TextEncoder().encode(r.init.body).length, 0);
    expect(bytes).toBeLessThanOrEqual(64 * 1024);

    newPageLoad();
    const second = fakeIngest();
    const again = open();
    await again.flush();

    const all = [...first.requests, ...second.requests].flatMap((r) => r.body.Events);
    expect(unique(all)).toBe(30);
    expect(all).toHaveLength(30);
  });
});

describe("auth", () => {
  it.each([
    ["throws", () => { throw new Error("no"); }],
    ["rejects", () => Promise.reject(new Error("no"))],
  ])("an auth() that %s does not cost the events", async (_, bad) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const ingest = fakeIngest();
    let broken = true;
    const c = open({ auth: () => (broken ? (bad as any)() : { initData: initDataOf(1) }) });
    c.track("kept");
    await c.flush().catch(() => {});

    broken = false;
    await c.flush();
    expect(ingest.names()).toEqual(["kept"]);
  });

  it("waits for initData instead of sending without it, and says so once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ingest = fakeIngest((n) => ({ status: 202 }));
    let initData = "";
    const c = open({ auth: () => ({ initData }) });

    c.track("early");
    await c.flush();
    await c.flush();
    expect(ingest.requests).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);

    initData = initDataOf(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ingest.names()).toEqual(["early"]);
  });

  it("holds no more than maxQueue events while it waits", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const ingest = fakeIngest();
    let initData = "";
    const c = open({ auth: () => ({ initData }), maxQueue: 10 });
    for (let i = 0; i < 25; i++) c.track(`e${i}`);
    await settle();

    initData = initDataOf(1);
    await c.flush();
    expect(ingest.names()).toEqual(Array.from({ length: 10 }, (_, i) => `e${i + 15}`));
  });

  it("keeps the events of a session that outlived its initData, and sends them at the next launch", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const expired = fakeIngest(() => ({ status: 401, body: '"initData is expired"' }));
    const c = open();
    c.track("minute_16");
    await c.flush();
    await c.flush();
    expect(expired.requests).toHaveLength(1); // the same string cannot pass the second time either
    closePage();

    newPageLoad();
    const ingest = fakeIngest();
    await open({ auth: { initData: initDataOf(1, undefined, 1_800_009_999) } }).flush();
    expect(ingest.names()).toEqual(["minute_16"]);
  });
});

describe("kept between launches", () => {
  /** Records one event without a network and closes the page. */
  async function leaveOne(name: string, auth: string, config: Partial<Config> = {}) {
    const offline = fakeIngest(() => "offline");
    const c = open({ auth: { initData: auth }, ...config });
    c.track(name);
    await c.flush();
    closePage();
    await settle();
    newPageLoad();
    return offline.requests[0].body.Events[0];
  }

  it("sends what was recorded offline, under the same EventId and date", async () => {
    const lost = await leaveOne("offline_event", initDataOf(1));

    const ingest = fakeIngest();
    await open().flush();

    expect(ingest.delivered()).toHaveLength(1);
    expect(ingest.delivered()[0]).toMatchObject({ EventId: lost.EventId, EventDate: lost.EventDate, EventName: "offline_event" });

    // And once: a third launch has nothing left to send.
    closePage();
    newPageLoad();
    const third = fakeIngest();
    await open().flush();
    expect(third.requests).toHaveLength(0);
  });

  it("finds them by itself, without anything new being recorded", async () => {
    await leaveOne("offline_event", initDataOf(1));
    const ingest = fakeIngest();
    open();
    await vi.advanceTimersByTimeAsync(6000);
    expect(ingest.names()).toEqual(["offline_event"]);
  });

  it("never sends one account's events as another", async () => {
    await leaveOne("by_user_1", initDataOf(1));

    const other = fakeIngest();
    await open({ auth: { initData: initDataOf(2) } }).flush();
    expect(other.requests).toHaveLength(0);
    closePage();
    newPageLoad();

    const owner = fakeIngest();
    await open().flush();
    expect(owner.names()).toEqual(["by_user_1"]);
  });

  it("never sends one bot's events to another", async () => {
    await leaveOne("for_bot_1", initDataOf(1));
    const other = fakeIngest();
    await open({ botId: "22222222-2222-2222-2222-222222222222" }).flush();
    expect(other.requests).toHaveLength(0);
  });

  it("forgets what is older than three days", async () => {
    await leaveOne("stale", initDataOf(1));
    vi.setSystemTime(Date.now() + 4 * 24 * 3600_000);
    const ingest = fakeIngest();
    await open().flush();
    expect(ingest.requests).toHaveLength(0);
    expect(localStorage.length).toBe(0);
  });

  it("does not credit an old event to the deep link of a later launch", async () => {
    await leaveOne("organic", initDataOf(1));
    await leaveOne("from_ad", initDataOf(1, "source-old_campaign-june"));

    const ingest = fakeIngest();
    const c = open({ auth: { initData: initDataOf(1, "source-new") } });
    c.track("now");
    await c.flush();

    const props = Object.fromEntries(ingest.delivered().map((e) => [e.EventName, e.PropsString]));
    expect(props.organic["tg.start_raw"]).toBe("");
    expect(props.from_ad).toMatchObject({ "tg.start_raw": "source-old_campaign-june", "tg.start_source": "old", "tg.start_campaign": "june" });
    expect(props.now["tg.start_raw"]).toBeUndefined();
  });

  it("does not resend what was handed to the browser as the page closed", async () => {
    // The answer comes after the page is gone. The server folds a repeated EventId together only within one
    // day and bills it either way, so "probably delivered" has to count as delivered.
    const first = fakeIngest(() => "hang");
    const c = open();
    c.track("on_close");
    closePage();
    expect(first.names()).toEqual(["on_close"]);

    newPageLoad();
    const second = fakeIngest();
    await open().flush();
    expect(second.requests).toHaveLength(0);
  });

  it("does not take the browser's word that a request failed once the page is closing", async () => {
    // Chromium rejects the promise as it tears the page down, and delivers the request all the same.
    const first = fakeIngest(() => "offline");
    const c = open();
    c.track("on_close");
    closePage();
    await settle();
    expect(first.names()).toEqual(["on_close"]);

    newPageLoad();
    const second = fakeIngest();
    await open().flush();
    expect(second.requests).toHaveLength(0);
  });

  it("does not trust the browser with them when the last request got no answer", async () => {
    const first = fakeIngest(() => "offline");
    const c = open();
    c.track("a");
    await c.flush();
    c.track("b");
    closePage();
    await settle();
    expect(first.requests).toHaveLength(1);

    newPageLoad();
    const second = fakeIngest();
    await open().flush();
    expect(second.names()).toEqual(["a", "b"]);
  });

  it("does not trust the browser with them when it says it is offline", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const first = fakeIngest(() => "hang");
    const c = open();
    c.track("on_close");
    closePage();
    expect(first.requests).toHaveLength(0);

    vi.restoreAllMocks();
    newPageLoad();
    const second = fakeIngest();
    await open().flush();
    expect(second.names()).toEqual(["on_close"]);
  });

  it("two open copies do not send each other's events", async () => {
    const ingest = fakeIngest((n) => (n <= 2 ? "offline" : { status: 202 }));
    const a = open();
    const b = open();
    a.track("from_a");
    b.track("from_b");
    await a.flush();
    await b.flush();
    await vi.advanceTimersByTimeAsync(1000);
    await a.flush();
    await b.flush();

    expect(ingest.delivered().map((e) => e.EventName).sort()).toEqual(["from_a", "from_b"]);
  });

  it("picks up after a copy that died without closing", async () => {
    // No pagehide at all: the system killed the web view.
    fakeIngest(() => "offline");
    const dead = open();
    dead.track("orphan");
    await dead.flush();
    await vi.advanceTimersByTimeAsync(1000);
    const left = { ...localStorage };
    dead.shutdown();
    await settle();
    localStorage.clear();
    for (const k of Object.keys(left)) localStorage.setItem(k, left[k]);

    newPageLoad();
    const ingest = fakeIngest();
    open();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(ingest.names()).toEqual(["orphan"]);
  });

  it("does not resend delivered batches when the web view is killed half way through the queue", async () => {
    await leaveOne("e0", initDataOf(1));
    const first = fakeIngest((n) => (n < 3 ? { status: 202 } : "hang"));
    const c = open({ maxBatch: 1 });
    c.track("e1");
    c.track("e2");
    c.track("e3");
    await settle();
    expect(first.delivered()).toHaveLength(2);

    newPageLoad(); // no pagehide
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    const second = fakeIngest();
    await open().flush();
    const again = second.names();
    for (const e of first.delivered()) expect(again).not.toContain(e.EventName);
    expect(again).toContain("e3");
  });

  it("sends the rest when a hidden page comes back", async () => {
    let online = false;
    const ingest = fakeIngest(() => (online ? { status: 202 } : "offline"));
    const c = open();
    c.track("a");
    setVisibility("hidden");
    await settle();
    online = true;
    setVisibility("visible");
    await settle();
    expect(ingest.delivered().map((e) => e.EventName)).toEqual(["a"]);
    c.track("b");
    await c.flush();
    expect(ingest.delivered().map((e) => e.EventName)).toEqual(["a", "b"]);
  });

  it.each(["full", "forbidden"])("works when localStorage is %s", async (how) => {
    const refuse = () => { throw new DOMException("no"); };
    if (how === "full") vi.spyOn(Storage.prototype, "setItem").mockImplementation(refuse);
    else vi.spyOn(window, "localStorage", "get").mockImplementation(refuse);
    const ingest = fakeIngest((n) => (n === 1 ? "offline" : { status: 202 }));
    const c = open();
    c.track("still_here");
    await c.flush();
    closePage();
    await settle();
    expect(ingest.delivered().map((e) => e.EventName)).toEqual(["still_here"]);
  });

  it("never writes initData to storage", async () => {
    await leaveOne("x", initDataOf(1, "source-a"));
    expect(JSON.stringify({ ...localStorage })).not.toMatch(/signature|auth_date|first_name/);
  });
});
