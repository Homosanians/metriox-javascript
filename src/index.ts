/** @format
 * MetrioxTG Web SDK (Telegram WebApp) - TypeScript
 */

import { watchTelegram, watchPage, whenTelegramLoads } from "./auto.js";
import { collectDynamicContext, collectStaticContext, hasDom, safe } from "./context.js";
import { createDelivery, noLog } from "./delivery.js";
import { tagTelegramLinks } from "./links.js";
import { newVisit, onScreen, visitOf } from "./page.js";

export { hasDom, collectStaticContext, collectDynamicContext } from "./context.js";
export { classifyStatus, MAX_KEEPALIVE_BYTES, type SendOutcome } from "./delivery.js";
export { tagTelegramLinks, type TagLinksOptions } from "./links.js";

// =========================
// Types
// =========================
/**
 * `true` records every button and link, `"tagged"` only elements with a `data-mx` attribute.
 * `data-mx-ignore` on an element or anything above it switches recording off there.
 */
export type ClickMode = boolean | "tagged";

export type AutoOptionObject = {
  page?: boolean;
  nav?: boolean;
  clicks?: ClickMode;
  forms?: boolean;
  errors?: boolean;
  /** Telegram WebApp lifecycle events (buttons, invoices, theme/viewport, activation). */
  tg?: boolean;
  /** Opening, hiding and closing the app, with the time it was on screen. */
  session?: boolean;
};
export type AutoOptions = boolean | AutoOptionObject;

/**
 * The canonical `$event.type` vocabulary, mirroring the server's `EventVocabulary.Type`. Anything
 * outside this set is coerced to `platform` by the ingest gate, which also raises an
 * `event_type_unknown` warning on every event that carries it — this SDK used to ship `"custom"`
 * and `"page"`, and is named in the platform's own contract audit (A7) for exactly that.
 */
export type EventType = "message" | "interaction" | "payment" | "membership" | "business" | "poll" | "reaction" | "boost" | "platform";

export const EVENT_TYPES: readonly EventType[] = [
  "message",
  "interaction",
  "payment",
  "membership",
  "business",
  "poll",
  "reaction",
  "boost",
  "platform",
];

/** Coerces a client-supplied type the same way the server does, so nothing changes on arrival. */
export function coerceEventType(type?: string): EventType {
  return (EVENT_TYPES as readonly string[]).includes(type as string) ? (type as EventType) : "platform";
}

/** What `window.Telegram.WebApp` would say about the client, for apps that do not load Telegram's script. */
export interface TelegramInfo {
  platform?: string;
  version?: string;
  colorScheme?: string;
}

export interface Config {
  /**
   * Optional, and ignored by the ingest: the server resolves the owning project from `botId` and
   * deliberately refuses to trust a caller-supplied project id (cross-project write / billing
   * bypass). Kept so existing call sites keep compiling.
   *
   * @deprecated Has no effect on where events land.
   */
  projectId?: string;
  botId: string;
  /**
   * The signed launch string, as an object or a function that returns one or a promise of one. Left out,
   * it is read from `window.Telegram.WebApp.initData`.
   */
  auth?: { initData?: string } | (() => { initData?: string } | Promise<{ initData?: string }>);
  flushMs?: number;
  maxBatch?: number;
  maxQueue?: number;
  retryBaseMs?: number;
  retryCount?: number;
  auto?: AutoOptions;
  /**
   * Attach the WebApp/browser context block (platform, client version, viewport, locale, session)
   * to every event. On by default — without it an event cannot be segmented by device or client.
   *
   * Nothing here duplicates initData: the user, chat type, chat instance and start param are
   * derived server-side from the signed string, so sending them again would only cost bytes.
   */
  context?: boolean;

  /**
   * Where events are POSTed. Defaults to Metriox's hosted ingest, so nobody needs to set it.
   *
   * Point it at a self-hosted or staging ingest, or at a local instance while developing. It must
   * be the full URL of the WebApp endpoint, not just an origin.
   */
  endpoint?: string;

  /** Platform, version and colour scheme when the app uses another library instead of `window.Telegram`. */
  telegram?: TelegramInfo;

  /** Writes to the console what was sent and what was refused and why. initData is never written. */
  debug?: boolean;
}

/** `amount` is an integer in the currency's smallest unit: 29900 for 299 roubles, 5 for 5 Telegram Stars. */
export interface PaymentProps {
  amount: number;
  /** ISO 4217 code, or XTR for Telegram Stars. */
  currency: string;
  [prop: string]: any;
}

export interface MetrioxClient {
  /**
   * Records a custom business event. `type` is the canonical `$event.type` category — omit it and
   * the event is recorded as `platform`, which is also what the server coerces an unknown value to.
   */
  track(name: string, props?: Record<string, any>, options?: { text?: string; type?: EventType }): void;
  page(name: string, props?: Record<string, any>): void;
  interaction(name: string, props?: Record<string, any>): void;
  /**
   * Records `app_payment`. This is what the browser says and not proof of payment, so it is kept apart from
   * confirmed payments: it has its own name, and the category `interaction` rather than `payment`.
   */
  payment(props: PaymentProps): void;
  flush(): Promise<void>;
  /** Sends what is queued and stops recording. */
  shutdown(): void;
  readonly botId?: string;
}

// =========================
// Constants / defaults
// =========================
/** Metriox's hosted ingest. Override per-client with `Config.endpoint`. */
export const DEFAULT_ENDPOINT = "https://ingest.metriox.com/tg/webapp";
const SDK_NAME = "metriox-tg-webapp";

// Must track package.json. The server promotes this into $source.sdk_version precisely so a bad
// rollout is diagnosable from the data, which only works if the number moves when the wire does.
const SDK_VERSION = "2.1.0";

const DEFAULTS = {
  flushMs: 5000,
  maxBatch: 20,
  maxQueue: 500,
  retryBaseMs: 400,
  retryCount: 2,
  auto: false,
  context: true,
};

// =========================
// Helpers
// =========================
function uuid() {
  // Prefer native randomUUID when available
  const rnd = globalThis.crypto as any;
  if (rnd?.randomUUID) return rnd.randomUUID();

  // Fallback to a simple RFC4122 version 4 style generator
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    let r: number;
    if (rnd?.getRandomValues) {
      r = rnd.getRandomValues(new Uint8Array(1))[0] & 15;
    } else {
      r = Math.floor(Math.random() * 16);
    }
    const v = ch === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Longest string property value the ingest accepts, in characters. Mirrors the server's
 * `PropsPolicy.MaxStringValueLen`; the server truncates past it and reports a `prop_value_truncated`
 * warning, so clamping here only avoids sending bytes that would be dropped anyway.
 *
 * This was 2048 — half the server's limit, which made the SDK stricter than the contract it targets
 * for no reason (flagged in the platform's own ingest-contract audit). It mattered for the compact
 * `$tg` blobs: a fully formatted message can carry 64 entity spans, and those cross 2048 while
 * staying well inside 4096. A clamped blob is invalid JSON, so the reader degrades to "no
 * formatting" — silently.
 */
export const MAX_PROP_STRING_LEN = 4096;

function clampString(value: unknown, maxLen: number = MAX_PROP_STRING_LEN) {
  if (typeof value !== "string") return value;
  return value.length <= maxLen ? value : value.slice(0, maxLen);
}

export function splitProps(props?: Record<string, any>) {
  const s: Record<string, any> = {};
  const f: Record<string, number> = {};
  const l: Record<string, number> = {};
  const b: Record<string, boolean> = {};
  if (!props) return {};

  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;

    if (typeof v === "string") {
      s[k] = clampString(v);
      continue;
    }
    if (typeof v === "boolean") {
      b[k] = v;
      continue;
    }
    if (typeof v === "number") {
      if (Number.isInteger(v) && Number.isSafeInteger(v)) l[k] = v as number;
      else {
        // Sent twice on purpose. A server that has no PropsFloat ignores it without a word, and the text
        // is what it would have kept before; a server that has it keeps the number and drops the text.
        // The server stores 32 bits, so a number that would come back changed goes as text only.
        s[k] = String(v);
        if (Number.isFinite(v) && parseFloat(Math.fround(v).toPrecision(7)) === v) f[k] = v;
      }
      continue;
    }

    try {
      s[k] = clampString(JSON.stringify(v));
    } catch {
      s[k] = clampString(String(v));
    }
  }

  const out: Record<string, any> = {};
  if (Object.keys(s).length) out.PropsString = s;
  if (Object.keys(f).length) out.PropsFloat = f;
  if (Object.keys(l).length) out.PropsLong = l;
  if (Object.keys(b).length) out.PropsBool = b;
  return out;
}

export function mergeAuto(auto: AutoOptions) {
  const on = (key: keyof AutoOptionObject) => auto === true || !!(auto && auto[key]);
  const clicks: ClickMode = auto && auto !== true && auto.clicks === "tagged" ? "tagged" : on("clicks");
  return { page: on("page"), nav: on("nav"), clicks, forms: on("forms"), errors: on("errors"), tg: on("tg"), session: on("session") };
}

// =========================
// Telegram inline keyboard
// =========================
export interface TgInlineButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface TgInlineKeyboardMarkup {
  inline_keyboard: TgInlineButton[][];
}

/**
 * Serializes a Telegram Bot API inline keyboard into the compact JSON string Metriox stores at
 * `$tg.inline_keyboard`, so the per-user conversation view can show which buttons a message offered
 * and resolve a pressed callback back to its button label.
 *
 * A callback button keeps its payload (`callback_data`), a url button keeps its target (`url`); both
 * keep their label (`text`). Other button kinds carry neither, so they are skipped. Returns `null` when
 * there is nothing to record — omit the property in that case.
 *
 * The keys are the Bot API's own `InlineKeyboardButton` field names, so the stored value reads as
 * itself. They were single letters (`t`/`d`/`u`) before 2026-07-26 — Metriox still accepts that spelling
 * on read, so an older SDK build keeps working, but new sends should use this one.
 *
 * Attach the result as `tg.inline_keyboard` on a Telegram message event, alongside
 * `tg.from_is_bot: true` (e.g. a Node bot reporting its own send).
 *
 * This works from a WebApp too. It did not use to: the ingest promotes reserved `tg.*` keys into
 * `$tg` only for platform-origin events, and the WebApp mapper wrote its own `"webapp"` literal
 * that nothing downstream recognised, so these events were classified as custom and never promoted
 * (audit A3). The mapper now stamps the shared `"platform"` literal on every WebApp event, so a
 * `tg.inline_keyboard` sent from here lands in `$tg` like any other producer's.
 */
export function serializeInlineKeyboard(markup?: TgInlineKeyboardMarkup | null): string | null {
  const rows = markup?.inline_keyboard;
  if (!Array.isArray(rows)) return null;

  const out: Array<{ text: string; callback_data?: string; url?: string }> = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const b of row) {
      if (!b) continue;
      if (b.callback_data) out.push({ text: b.text, callback_data: b.callback_data });
      else if (b.url) out.push({ text: b.text, url: b.url });
      // other button kinds carry no callback_data or url to surface — skipped
    }
  }

  return out.length ? JSON.stringify(out) : null;
}

/** One formatting span of a Telegram message, as the Bot API reports it. */
export interface TgMessageEntity {
  /** Bot-API token: `bold`, `italic`, `text_link`, `code`, `spoiler`, … */
  type: string;
  /** Start index in UTF-16 code units — the unit both Telegram and JavaScript use. */
  offset: number;
  length: number;
  /** Target for `text_link` spans. */
  url?: string;
}

/** Matches the backend cap: past a few dozen spans a message renders the same but the row keeps growing. */
export const MAX_MESSAGE_ENTITIES = 64;

/**
 * Serializes a message's formatting spans into the compact JSON string Metriox stores at
 * `$tg.entities`, so bold text, code and inline links render in the conversation view.
 *
 * Telegram never sends formatted text — it sends plain text plus these offset/length spans — so
 * without them a message's formatting cannot be recovered at all, only counted. Attach the result as
 * `tg.entities` on a Telegram message event, the same way as {@link serializeInlineKeyboard} — and,
 * as noted there, WebApp events reach `$tg` too now.
 *
 * Keys are the Bot API's own `MessageEntity` field names (`type`/`offset`/`length`/`url`); they were
 * single letters (`t`/`o`/`l`/`u`) before 2026-07-26, which Metriox still reads.
 *
 * Returns `null` when there is nothing to record, so an unformatted message carries no property.
 */
export function serializeMessageEntities(entities?: TgMessageEntity[] | null): string | null {
  if (!Array.isArray(entities)) return null;

  const out: Array<{ type: string; offset: number; length: number; url?: string }> = [];
  for (const e of entities) {
    if (!e || !e.type || !(e.length > 0) || !(e.offset >= 0)) continue;
    if (out.length === MAX_MESSAGE_ENTITIES) break;

    out.push(
      e.url
        ? { type: e.type, offset: e.offset, length: e.length, url: e.url }
        : { type: e.type, offset: e.offset, length: e.length },
    );
  }

  return out.length ? JSON.stringify(out) : null;
}

// =========================
// Cross-producer event identity
// =========================

/**
 * Keys that identify a Telegram event independently of who captured it. A MIRROR of the backend's
 * `TelegramEventKeys`; the strings are a published contract — both sides must agree exactly or the
 * same event captured twice becomes two rows.
 *
 * Note what is absent: `update_id`, and any bot identifier. `update_id` exists only in the Bot-API
 * getUpdates/webhook stream — Metriox's MTProto worker has no equivalent, so a key built from it can
 * never match. A bot identifier cannot appear because the server keys on its own internal bot id,
 * which no SDK knows; uniqueness is already scoped per bot server-side.
 *
 * Chat ids must be the Bot-API convention (`-100…` for channels/supergroups, negative for basic
 * groups), which is what the Bot API already gives you — pass them through unchanged.
 */
export const tgEventKeys = {
  message: (chatId: number | string, messageId: number | string) => `tg:msg:${chatId}:${messageId}`,
  messageEdit: (chatId: number | string, messageId: number | string, editUnixSeconds: number) =>
    `tg:edit:${chatId}:${messageId}:${editUnixSeconds}`,
  businessMessage: (chatId: number | string, messageId: number | string) => `tg:bizmsg:${chatId}:${messageId}`,
  callbackQuery: (queryId: string) => `tg:cbq:${queryId}`,
  inlineQuery: (queryId: string) => `tg:iq:${queryId}`,
  chosenInlineResult: (userId: number | string, resultId: string) => `tg:isend:${userId}:${resultId}`,
  preCheckoutQuery: (queryId: string) => `tg:pcq:${queryId}`,
  shippingQuery: (queryId: string) => `tg:sq:${queryId}`,
  reactions: (chatId: number | string, messageId: number | string) => `tg:react:${chatId}:${messageId}`,
  pollVote: (chatId: number | string, pollId: string) => `tg:pollvote:${chatId}:${pollId}`,
} as const;

// Namespace bytes of the backend's DeterministicUuid. Every byte is repeated within its field, so
// .NET's mixed-endian Guid.ToByteArray() layout and the RFC order coincide here — which is the only
// reason this is reproducible outside .NET without emulating those quirks.
const UUID5_NAMESPACE = new Uint8Array([
  0x11, 0x11, 0x11, 0x11, 0x22, 0x22, 0x33, 0x33, 0x44, 0x44, 0x55, 0x55, 0x55, 0x55, 0x55, 0x55,
]);

const hex = (b: number) => b.toString(16).padStart(2, "0");

/**
 * The event id for a key from {@link tgEventKeys}: UUID v5 (SHA-1) over the shared namespace, formatted
 * the way .NET's `Guid` prints the same bytes.
 *
 * That last part is the subtle bit. `new Guid(byte[])` reads the first three groups as little-endian,
 * so its string form reverses bytes 0-3, 4-5 and 6-7 relative to the hash. Emitting RFC-ordered hex
 * here would parse server-side into a *different* Guid and silently never dedup, so the byte order is
 * mirrored deliberately rather than left "standard".
 *
 * Async because it uses WebCrypto, which is the only SHA-1 available in both browsers and Node without
 * a dependency. Requires a secure context in browsers (Telegram WebApps always are).
 */
export async function telegramEventId(key: string): Promise<string> {
  const value = new TextEncoder().encode(key);

  const data = new Uint8Array(UUID5_NAMESPACE.length + value.length);
  data.set(UUID5_NAMESPACE, 0);
  data.set(value, UUID5_NAMESPACE.length);

  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", data));
  const b = digest.slice(0, 16);

  b[6] = (b[6] & 0x0f) | 0x50; // version 5
  b[8] = (b[8] & 0x3f) | 0x80; // variant

  const g1 = [b[3], b[2], b[1], b[0]].map(hex).join("");
  const g2 = [b[5], b[4]].map(hex).join("");
  const g3 = [b[7], b[6]].map(hex).join("");
  const g4 = [b[8], b[9]].map(hex).join("");
  const g5 = Array.from(b.slice(10, 16)).map(hex).join("");

  return `${g1}-${g2}-${g3}-${g4}-${g5}`;
}

// =========================
// Client
// =========================

/** A client that records nothing by itself until it is started, and can be started again after a stop. */
export interface StartableClient extends MetrioxClient {
  start(): void;
}

/**
 * Builds a client without touching the page: no listeners, timers or requests until `start()`. React needs
 * the two apart, because it may render a component and throw the result away. Use `init()` everywhere else.
 *
 * @internal
 */
export function createClient(config: Config): StartableClient {
  // projectId is not checked: the ingest derives the project from the bot and refuses to trust a
  // caller-supplied one, so demanding it here only blocked correct integrations.
  if (!config?.botId) throw new Error("botId required");

  const opts = { ...DEFAULTS, ...defined(config), endpoint: config.endpoint || DEFAULT_ENDPOINT };
  const auto = mergeAuto(opts.auto);
  const log = opts.debug ? (...args: any[]) => console.log("[metriox]", ...args) : noLog;
  const createdAt = new Date();

  let alive = true;
  let started = false;
  let seq = 0;
  let cleanups: Array<() => void> = [];
  /** app_opened, until it is known whose first opening it may be. */
  let opening: any;

  const visit = () => visitOf(opts.botId) || newVisit(opts.botId, uuid());

  let device: Record<string, any> | null = null;
  const readDevice = () => {
    device = opts.context ? collectStaticContext("", opts.telegram) : null;
  };
  if (hasDom()) readDevice();

  const delivery = createDelivery({
    ...opts,
    auth: config.auth,
    log,
    onUser(userId) {
      if (!opening) return;
      // Only what storage knows: a person who cleared it, or came from another device, looks new again.
      const key = `mx.seen.${opts.botId}.${userId}`;
      try {
        const first = !localStorage.getItem(key);
        localStorage.setItem(key, "1");
        opening.PropsBool = { ...opening.PropsBool, first_open: first };
      } catch {
        // No storage, no answer. Saying "first" every time would be worse than saying nothing.
      }
      opening = undefined;
    },
  });

  function record(type: EventType, name: string, props?: Record<string, any>, text?: string, at = new Date()) {
    // A server render has no user session to attribute anything to.
    if (!alive || !hasDom()) return;

    const all: Record<string, any> = {
      ...(device && { ...device, session_id: visit().sessionId, ...visit().source, ...collectDynamicContext(), ...props, seq: seq++ }),
      ...(!device && props),
      sdk: SDK_NAME,
      sdk_version: SDK_VERSION,
    };

    const event = {
      EventId: uuid(),
      EventType: type,
      EventName: String(name),
      EventDate: at.toISOString(),
      Text: text == null ? undefined : String(text),
      ...splitProps(all),
    };
    delivery.add(event);
    return event;
  }

  /** Ends the current stretch on screen and returns how long it was. */
  function leaveScreen() {
    const v = visit();
    const ms = v.shownAt === null ? 0 : Math.round(performance.now() - v.shownAt);
    v.shownAt = null;
    v.activeMs += ms;
    return ms;
  }

  function onHide() {
    if (auto.session && visit().shownAt !== null) record("platform", "app_hidden", { active_ms: leaveScreen(), total_active_ms: visit().activeMs });
    delivery.hide(false);
  }

  function onShow() {
    if (!onScreen()) return;
    if (visit().closed) {
      // Restored whole after it was closed: a new opening, not more of the old one.
      newVisit(opts.botId, uuid());
      openApp(new Date(), { first_open: false });
      opening = undefined;
    }
    visit().shownAt ??= performance.now();
    delivery.show();
  }

  function onClose() {
    const v = visit();
    if (auto.session && !v.closed) {
      v.closed = true;
      record("platform", "app_closed", { active_ms: leaveScreen(), total_active_ms: v.activeMs });
    }
    delivery.hide(true);
  }

  function openApp(at: Date, props?: Record<string, any>) {
    if (!auto.session || visit().opened) return;
    visit().opened = true;
    opening = record("platform", "app_opened", props, undefined, at);
  }

  function listen(target: EventTarget, event: string, fn: () => void) {
    target.addEventListener(event, fn);
    cleanups.push(() => target.removeEventListener(event, fn));
  }

  const client: StartableClient = {
    botId: opts.botId,

    // "custom" and "page" were not $event.type values — the server coerced both to "platform" and
    // attached an event_type_unknown warning to every single event. Send what it stores.
    track(name, props, options) {
      record(coerceEventType(options?.type), name, props, options?.text);
    },
    page(name, props) {
      record("platform", name, props);
    },
    interaction(name, props) {
      record("interaction", name, props);
    },
    payment({ amount, currency, ...props }) {
      // A price in the wrong unit would be added to the others without anybody noticing.
      const usable = Number.isSafeInteger(amount) && amount >= 0;
      if (!usable) console.warn(`[metriox] payment(): amount must be a whole number of the smallest unit, got ${amount}. Recorded without it.`);
      record("interaction", "app_payment", { ...props, ...(usable && { amount }), currency: String(currency || "").toUpperCase() });
    },
    flush: () => delivery.flush(),

    start() {
      if (started) return;
      alive = started = true;

      // On a server render there is nothing to listen to: the caller can hold the client and call track()
      // on it, and the instance created in the browser is the one that records.
      if (!hasDom()) return;

      visit(); // from here on the time on screen and the address are known
      openApp(createdAt);
      cleanups.push(watchPage(client, auto, visit));
      cleanups.push(
        whenTelegramLoads(() => {
          readDevice();
          if (auto.tg) cleanups.push(watchTelegram(client, visit));
          delivery.retryNow();
        }),
      );

      // A Mini App closed from the Telegram UI can be torn down without ever reporting hidden, and iOS
      // WebViews are the usual offender, so pagehide is watched as well.
      listen(document, "visibilitychange", () => (onScreen() ? onShow() : onHide()));
      listen(window, "pagehide", onClose);
      listen(window, "pageshow", onShow);
      listen(window, "online", () => delivery.retryNow());
      delivery.start();
    },

    shutdown() {
      for (const fn of cleanups.splice(0)) safe(fn);
      delivery.stop();
      alive = started = false;
    },
  };

  return client;
}

/** The config without the options that are undefined or null, which would otherwise replace their defaults. */
function defined(config: Config): Config {
  return Object.fromEntries(Object.entries(config).filter(([, v]) => v != null)) as unknown as Config;
}

export function init(config: Config): MetrioxClient {
  const client = createClient(config);
  client.start();
  return client;
}

// expose global for legacy consumers
(globalThis as any).MetrioxTG = {
  init,
  tagTelegramLinks,
  serializeInlineKeyboard,
  serializeMessageEntities,
  telegramEventId,
  tgEventKeys,
  EVENT_TYPES,
};
