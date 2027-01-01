/** @format */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { init, type Config, type MetrioxClient } from "./index";
import { closePage, fakeIngest, initDataOf, newPageLoad, setVisibility, settle } from "./testing";

const BOT = "11111111-1111-1111-1111-111111111111";
const realFetch = globalThis.fetch;
let ingest: ReturnType<typeof fakeIngest>;
let clients: MetrioxClient[] = [];

function open(auto: Config["auto"], config: Partial<Config> = {}) {
  const c = init({ botId: BOT, auth: { initData: initDataOf(1) }, auto, ...config });
  clients.push(c);
  return c;
}

/** Everything recorded, each event as one flat object. */
async function recorded(name?: string) {
  closePage();
  await settle();
  return ingest.requests
    .flatMap((r) => r.body.Events as any[])
    .filter((e) => !name || e.EventName === name)
    .map((e) => ({ name: e.EventName, type: e.EventType, ...e.PropsString, ...e.PropsLong, ...e.PropsBool }));
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  newPageLoad();
  history.replaceState(null, "", "/");
  document.body.innerHTML = "";
  ingest = fakeIngest();
});

afterEach(async () => {
  for (const c of clients) c.shutdown();
  clients = [];
  await settle();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (globalThis as any).Telegram;
  (globalThis as any).fetch = realFetch;
});

describe("navigation", () => {
  it("records replaceState to another page, and nothing when the address did not change", async () => {
    open({ nav: true });
    history.replaceState({ a: 1 }, "", "/");
    history.pushState({ a: 2 }, "", "/");
    history.replaceState(null, "", "/cart");
    history.pushState(null, "", "/pay?step=1");
    history.replaceState(null, "", "/pay?step=1&q=typing");

    expect((await recorded("navigation")).map((e) => e.path)).toEqual(["/cart", "/pay?step=1"]);
  });

  it("two clients do not undo each other's hook, in whatever order they stop", async () => {
    const original = history.pushState;
    const other = "22222222-2222-2222-2222-222222222222";
    const a = open({ nav: true });
    const b = open({ nav: true }, { botId: other });
    a.shutdown();
    history.pushState(null, "", "/after-a");
    b.shutdown();

    expect(history.pushState).toBe(original);
    await settle();
    const navs = ingest.requests.filter((r) => r.body.Events.some((e: any) => e.EventName === "navigation"));
    expect(navs.map((r) => r.body.BotId)).toEqual([other]);
  });

  it("leaves a router's own hook in place when it stops", () => {
    const c = open({ nav: true });
    const ours = history.pushState;
    const router = vi.fn(function (this: History, ...args: any[]) { return ours.apply(this, args as any); });
    history.pushState = router as any;
    c.shutdown();
    history.pushState(null, "", "/x");
    expect(history.pushState).toBe(router);
    expect(router).toHaveBeenCalledTimes(1);
    delete (history as any).pushState;
  });

  it("reads the route of a hash router, and never Telegram's launch data", async () => {
    history.replaceState(null, "", "/#tgWebAppData=user%3Dsecret");
    open({ page: true, nav: true });
    history.pushState(null, "", "/#/orders/5");

    const events = await recorded();
    expect(events.map((e) => e.path)).toEqual(["/", "/#/orders/5"]);
    expect(JSON.stringify(ingest.requests.map((r) => r.body.Events))).not.toContain("secret");
  });
});

describe("clicks", () => {
  const html = `
    <button id="buy"><span>Buy  <b>now</b></span></button>
    <a id="docs" href="/docs">Docs</a>
    <div id="role" role="button" aria-label="Close">x</div>
    <input id="submit" type="button" value="Pay">
    <div id="card" data-mx="card"><button id="inner">Open</button><p id="text">Words</p></div>
    <p id="plain">Nothing</p>
    <div data-mx-ignore><button id="private">Chat with Ann</button></div>
    <textarea id="area" data-mx="note">typed by a person</textarea>
    <button id="editor">Reply <span contenteditable="true">typed by a person</span></button>`;

  const clickAll = () => document.querySelectorAll<HTMLElement>("[id]").forEach((el) => el.click());

  it("records every button and link with its words, and never what a person typed", async () => {
    document.body.innerHTML = html;
    open({ clicks: true });
    clickAll();

    const clicks = (await recorded("click")).map(({ id, mx, label, tag }) => ({ id, mx, label, tag }));
    expect(clicks).toEqual([
      { id: "buy", mx: undefined, label: "Buy now", tag: "BUTTON" },
      { id: "docs", mx: undefined, label: "Docs", tag: "A" },
      { id: "role", mx: undefined, label: "Close", tag: "DIV" },
      { id: "submit", mx: undefined, label: "Pay", tag: "INPUT" },
      { id: "card", mx: "card", label: "Open Words", tag: "DIV" },
      { id: "card", mx: "card", label: "Open", tag: "DIV" },
      { id: "card", mx: "card", label: "Open Words", tag: "DIV" },
      { id: "area", mx: "note", label: undefined, tag: "TEXTAREA" },
      { id: "editor", mx: undefined, label: "Reply", tag: "BUTTON" },
    ]);
  });

  it('"tagged" records only what carries data-mx', async () => {
    document.body.innerHTML = html;
    open({ clicks: "tagged" });
    clickAll();
    expect(new Set((await recorded("click")).map((e) => e.mx))).toEqual(new Set(["card", "note"]));
  });

  it("cuts a long label at 100 characters", async () => {
    document.body.innerHTML = `<button>${"word ".repeat(100)}</button>`;
    open({ clicks: true });
    document.querySelector("button")!.click();
    expect((await recorded("click"))[0].label.length).toBeLessThanOrEqual(100);
  });

  it("counts a click once when two clients of one bot watch the page", async () => {
    document.body.innerHTML = "<button>Buy</button>";
    open({ clicks: true });
    open({ clicks: true });
    document.querySelector("button")!.click();
    expect(await recorded("click")).toHaveLength(1);
  });

  it("does not record the page address, with the launch data in it, as the action of a form", async () => {
    history.replaceState(null, "", "/#tgWebAppData=secret");
    document.body.innerHTML = "<form></form>";
    open({ forms: true });
    document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true }));
    expect((await recorded("form_submit"))[0].action).toBe("");
  });
});

describe("opening and closing", () => {
  it("records one opening and one closing, and splits the time on screen between them", async () => {
    open({ session: true });
    await vi.advanceTimersByTimeAsync(4000);
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(60_000); // not on screen, not counted
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(1500);
    setVisibility("hidden");
    closePage();
    setVisibility("hidden");
    closePage();

    const events = (await recorded()).map(({ name, active_ms, total_active_ms, first_open }) => ({ name, active_ms, total_active_ms, first_open }));
    expect(events).toEqual([
      { name: "app_opened", first_open: true },
      { name: "app_hidden", active_ms: 4000, total_active_ms: 4000 },
      { name: "app_hidden", active_ms: 1500, total_active_ms: 5500 },
      { name: "app_closed", active_ms: 0, total_active_ms: 5500 },
    ]);
  });

  it("says first_open once for each person, and not at all when storage cannot tell", async () => {
    const launch = async (user: number) => {
      newPageLoad();
      ingest = fakeIngest();
      open({ session: true }, { auth: { initData: initDataOf(user) } });
      return (await recorded("app_opened"))[0].first_open;
    };
    expect([await launch(1), await launch(1), await launch(2)]).toEqual([true, false, true]);

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
    expect(await launch(3)).toBeUndefined();
  });

  it("is off unless asked for", async () => {
    open({ page: true });
    expect((await recorded()).map((e) => e.name)).toEqual(["page_view"]);
  });
});

describe("Telegram", () => {
  function telegram(extra = {}) {
    const handlers: Record<string, Array<(arg?: any) => void>> = {};
    (globalThis as any).Telegram = {
      WebApp: {
        platform: "ios",
        version: "9.0",
        colorScheme: "dark",
        onEvent: (e: string, h: any) => (handlers[e] ||= []).push(h),
        offEvent: (e: string, h: any) => (handlers[e] = (handlers[e] || []).filter((x) => x !== h)),
        ...extra,
      },
    };
    return (event: string, arg?: any) => (handlers[event] || []).forEach((h) => h(arg));
  }

  it("records the newer events without the secrets they carry", async () => {
    const fire = telegram();
    open({ tg: true });
    fire("biometricAuthRequested", { isAuthenticated: true, biometricToken: "secret-token" });
    fire("locationRequested", { locationData: { latitude: 55.123, longitude: 37.456 } });
    fire("homeScreenChecked", { status: "added" });
    fire("shareMessageFailed", { error: "USER_DECLINED" });
    fire("scanQrPopupClosed");

    const events = await recorded();
    expect(events.map((e) => e.name)).toEqual(["tg_biometric_auth_requested", "tg_location_requested", "tg_home_screen_checked", "tg_share_message_failed", "tg_scan_qr_popup_closed"]);
    expect(events[0].is_authenticated).toBe(true);
    expect(events[2].status).toBe("added");
    expect(events[3].error).toBe("USER_DECLINED");
    expect(JSON.stringify(events)).not.toMatch(/secret-token|55\.123|37\.456/);
  });

  it("keeps the names the first events already had", async () => {
    const fire = telegram();
    open({ tg: true });
    fire("mainButtonClicked");
    fire("popupClosed", { button_id: "ok" });
    fire("qrTextReceived", { data: "private" });
    fire("invoiceClosed", { status: "paid", url: "x" });
    const events = await recorded();
    expect(events.map((e) => [e.name, e.type])).toEqual([
      ["tg_main_button_clicked", "interaction"],
      ["tg_popup_closed", "interaction"],
      ["tg_qr_text_received", "interaction"],
      ["tg_invoice_closed", "payment"],
    ]);
    expect(events[1].button_id).toBe("ok");
    expect(JSON.stringify(events)).not.toContain("private");
  });

  it("is picked up when its script loads after init()", async () => {
    const c = open({ tg: true }, { auth: undefined });
    c.track("early");
    await vi.advanceTimersByTimeAsync(1200);
    const fire = telegram({ initData: initDataOf(1) });
    await vi.advanceTimersByTimeAsync(600);
    fire("mainButtonClicked");

    const events = await recorded();
    expect(events.map((e) => e.name)).toEqual(["early", "tg_main_button_clicked"]);
    expect(events[1].tg_platform).toBe("ios");
  });

  it("two clients of one bot record a Telegram event once, and the second takes over from the first", async () => {
    const fire = telegram();
    const a = open({ tg: true });
    open({ tg: true });
    fire("mainButtonClicked");
    a.shutdown();
    fire("mainButtonClicked");
    expect(await recorded("tg_main_button_clicked")).toHaveLength(2);
  });

  it("platform and version can be given by an app that has no window.Telegram", async () => {
    open({ page: true }, { telegram: { platform: "android", version: "8.0" } });
    expect((await recorded())[0]).toMatchObject({ tg_platform: "android", tg_client_version: "8.0" });
  });
});

describe("events", () => {
  it("carries the launch source of the page on every event, also after navigation", async () => {
    history.replaceState(null, "", "/?mx_source=menu&utm_source=ads&utm_campaign=june&token=abc");
    const c = open({ nav: true });
    history.pushState(null, "", "/cart");
    c.track("x");
    for (const e of await recorded()) expect(e).toMatchObject({ mx_source: "menu", utm_source: "ads", utm_campaign: "june" });
  });

  it("payment() records a whole amount under a name no report of confirmed payments reads", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = open(false);
    c.payment({ amount: 29900, currency: "rub", plan: "pro" });
    c.payment({ amount: 299.5, currency: "RUB" });

    const [good, bad] = await recorded();
    expect(good).toMatchObject({ name: "app_payment", type: "interaction", amount: 29900, currency: "RUB", plan: "pro" });
    expect(bad.amount).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("debug names what was sent and refused, and never prints initData", async () => {
    const out: any[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => void out.push(args));
    vi.spyOn(console, "warn").mockImplementation((...args) => void out.push(args));
    ingest = fakeIngest(() => ({ status: 409, body: "Bot is not found" }));
    const c = open(false, { debug: true });
    c.track("x");
    await c.flush();
    expect(JSON.stringify(out)).toMatch(/"x".*409.*Bot is not found/);
    expect(JSON.stringify(out)).not.toMatch(/signature|auth_date/);
  });
});
