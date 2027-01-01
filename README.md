<!-- @format -->

# Metriox SDK for JS

## Options

| Option        | Type                               | Required | Default | Description                                      |
| ------------- | ---------------------------------- | -------: | ------: | ------------------------------------------------ |
| `botId`       | `string` (Guid)                    |       ✅ |       — | Your bot id                                      |
| `auth`        | `() => ({initData}) \| {initData}` |       ❌ | Telegram's own | Where `initData` comes from. May return a promise |
| `auto`        | `boolean \| object`                |       ❌ | `false` | Enable automatic tracking                        |
| `context`     | `boolean`                          |       ❌ |  `true` | Attach the WebApp/browser context to every event |
| `flushMs`     | `number`                           |       ❌ |  `5000` | Flush interval in ms                             |
| `maxBatch`    | `number`                           |       ❌ |    `20` | Max events per request                           |
| `maxQueue`    | `number`                           |       ❌ |   `500` | Max events waiting to be sent                    |
| `retryCount`  | `number`                           |       ❌ |     `2` | Fetch retry attempts                             |
| `retryBaseMs` | `number`                           |       ❌ |   `400` | Base retry delay (exponential backoff)           |
| `endpoint`    | `string`                           |       ❌ |  hosted | Full ingest URL (self-hosting, staging, local)   |
| `telegram`    | `{platform, version, colorScheme}` |       ❌ |       — | Client details when `window.Telegram` is absent  |
| `debug`       | `boolean`                          |       ❌ | `false` | Log what was sent or refused, and why            |
| `projectId`   | `string` (Guid)                    |       ❌ |       — | Deprecated and ignored — see below               |

`projectId` no longer does anything and is no longer required. The ingest resolves the owning project from `botId` itself and deliberately refuses to trust a caller-supplied project id, so passing one only ever looked like it mattered. The field is still accepted so existing code keeps compiling.

### Telegram WebApp

```
<script src="https://cdn.jsdelivr.net/npm/metriox-javascript/dist/metriox-tg-webapp.min.js"></script>
<script>
  const mx = window.MetrioxTG.init({
    botId: "<YOUR_BOT_ID>",
    auto: true
  });

  mx.track("user_start", { appVersion: "prod/1.2.1", userCredits: 1999, boosterActive: true });

  // A custom event may name its category; without one it is recorded as "platform"
  mx.track("plan_selected", { plan: "pro" }, { type: "interaction" });

  // Money goes in the currency's smallest unit: 299 roubles
  mx.payment({ amount: 29900, currency: "RUB", plan: "pro" });

  // Force send immediately
  mx.flush();
</script>
```

### Event categories

`track()` takes a canonical `$event.type` through `options.type`. The vocabulary is the server's, exported as `EVENT_TYPES`:

`message`, `interaction`, `payment`, `membership`, `business`, `poll`, `reaction`, `boost`, `platform`

Anything else — an omitted value included — is recorded as `platform`, which is exactly what the server does with a category it does not know. Up to 0.1.x this SDK sent `custom` and `page`, neither of which was ever a category, so every event arrived carrying an `event_type_unknown` warning.

### What is collected automatically

With `context: true` (the default) every event carries the launch and device context: `session_id`, `seq`, `tg_platform`, `tg_client_version`, `tg_color_scheme`, `tg_viewport_h`, `tg_is_expanded`, `tg_is_fullscreen`, `tg_is_active`, `path`, `referrer`, `language`, `timezone`, `screen_w`/`screen_h`, `viewport_w`/`viewport_h`, `dpr_x100`.

Nothing from `initData` is re-sent: the user, chat type, chat instance and start param are derived server-side from the signed string, so the SDK spends no bytes on them.

The source of the launch is added as well, when the address of the page names it: `mx_source` and the `utm_*` tags. Put `?mx_source=menu` into the address behind a bot's menu button and every event of that launch says so.

`auto: true` additionally records the following. Enable a subset with an object, e.g. `auto: { page: true, tg: true }`.

| Key       | Events                                                | What they say                                                                        |
| --------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `session` | `app_opened`, `app_hidden`, `app_closed`              | `first_open`; `active_ms` and `total_active_ms`, the time the app was on screen      |
| `page`    | `page_view`                                           | The screen the app opened on                                                         |
| `nav`     | `navigation`                                          | Every change of screen in a single-page app, hash routers included                   |
| `clicks`  | `click`                                               | `label`, the words on the button or link; `mx`, the value of `data-mx`; `tag`, `id`  |
| `forms`   | `form_submit`                                         | `formId`, `method`, `action`. Never the contents                                     |
| `errors`  | `error_unhandled`, `promise_rejection`                | The message and the place                                                            |
| `tg`      | `tg_main_button_clicked`, `tg_invoice_closed` and others | Telegram's buttons, popups, permissions, invoices, sharing, home screen, theme, size |

**Clicks.** `clicks: true` records every button and link, `clicks: "tagged"` only elements with `data-mx`, `false` none. The label is at most 100 characters. Text a person typed is never read. A button that shows somebody's name or other private words can be left out with `data-mx-ignore` on it or on anything around it:

```html
<button data-mx="buy_now">Buy</button>
<div data-mx-ignore><button>Chat with Ann</button></div>
```

**Sessions.** A session is one opening of the app, from load to close, and all its events share `session_id`. Hiding the app and coming back is the same session. Each `app_hidden` and the one `app_closed` carry the time on screen since the previous one, so the sum of `active_ms` is the time spent. `first_open` is what this device remembers about this person and this bot: after the storage is cleared, or on another device, it is `true` again, and where there is no storage it is absent.

**Telegram.** Scanned and pasted text, a location and the biometric token are never sent, only that the event happened. Without `window.Telegram` there are no such events.

### Payments

`mx.payment({ amount, currency })` records `app_payment`. `amount` is a whole number of the smallest unit: 29900 for 299 roubles, 5 for 5 Telegram Stars (`XTR`). Sum the `amount` property to chart it, and filter by `currency`.

This is not proof of payment. It comes from a browser, and a browser can be made to send anything. Reports of confirmed payments read `successful_payment`, which comes from the bot, and do not count `app_payment`.

Fractions work in any property: `{ price: 299.5 }` can be summed. Keep money whole all the same, because Metriox stores a fraction with about seven digits.

### Frameworks

`init()` is safe to call during a server render: it detects the absence of a DOM, skips every listener, and hands back a client whose methods are inert. Nothing needs a `typeof window` guard at the call site. The browser instance created during hydration is the one that records.

What still matters is *where* you call it, because a Mini App only has `initData` in the browser.

`auth` can be left out wherever Telegram's own `telegram-web-app.js` is loaded, now or later. With another library, pass what it knows:

```js
import { retrieveLaunchParams, retrieveRawInitData } from "@telegram-apps/sdk";

const { tgWebAppPlatform, tgWebAppVersion } = retrieveLaunchParams();
init({ botId: "<BOT_ID>", auth: () => ({ initData: retrieveRawInitData() }), telegram: { platform: tgWebAppPlatform, version: tgWebAppVersion } });
```

**Plain JS** — the IIFE bundle exposes `window.MetrioxTG`; see the snippet above.

**React / Next.js** — the provider handles it; on the server it renders without creating a client.

```jsx
import { MetrioxProvider } from "metriox-javascript/react";

<MetrioxProvider config={{ botId: "<BOT_ID>" }} />;
```

In the App Router, put it in a `"use client"` component. The provider keeps one client however often it renders, also under `StrictMode`. Its own `auto` prop (`true` or `"tagged"`) records clicks and form submits inside the provider only; together with `config.auto` a click still counts once.

**Vue / Nuxt**

```js
import { onMounted } from "vue";
import { init } from "metriox-javascript";

onMounted(() => {
  const mx = init({ botId: "<BOT_ID>", auto: true });
});
```

**Svelte / SvelteKit**

```js
import { onMount } from "svelte";
import { init } from "metriox-javascript";

onMount(() => {
  const mx = init({ botId: "<BOT_ID>", auto: true });
  return () => mx.shutdown();
});
```

**Angular**

```ts
import { Component, OnInit, OnDestroy } from "@angular/core";
import { init, type MetrioxClient } from "metriox-javascript";

@Component({ selector: "app-root", template: "" })
export class AppComponent implements OnInit, OnDestroy {
  private mx?: MetrioxClient;

  ngOnInit() {
    this.mx = init({ botId: "<BOT_ID>", auto: true });
  }

  ngOnDestroy() {
    this.mx?.shutdown();
  }
}
```

### Delivery

Events wait in a queue of `maxQueue` and leave every `flushMs`, or as soon as there are `maxBatch` of them. When the app is hidden or closed, and on `shutdown()`, everything left is sent at once.

What could not be sent is kept in `localStorage` for up to three days and goes out at the next launch, with its own id and time. It is kept apart for each bot and each Telegram user, so one account's events are never sent as another's. `initData` is never stored. An event whose request was already on its way when the app closed is not sent again, because it would be counted twice; if the connection drops in that very moment, it is lost.

Without `initData` nothing can be sent. The events wait until there is some, and the console says so once. Telegram signs `initData` at launch and never renews it, so after the time the server accepts it events wait for the next launch.

A batch is retried on network failure, `408`, `429` and any `5xx`. Any other `4xx` is a verdict the batch cannot pass, so it is dropped rather than re-queued — retrying it forever would hold back every event behind it.

A request is also bounded by size, not just by `maxBatch`: browsers allow 64KB in all `keepalive` requests of a page together, and `keepalive` is what lets the flush on app close finish at all. So a batch may be smaller than `maxBatch` when properties are large, and what does not fit as the app closes waits for the next launch.

Events are POSTed to Metriox's hosted ingest unless `endpoint` says otherwise:

```js
init({ botId: "<BOT_ID>", endpoint: "https://ingest.example.com/tg/webapp" });
```

### On an ordinary website

The SDK needs Telegram's `initData`, so on a website outside Telegram it records nothing. `init()` is harmless there.

What a website can do is pass its advertising tags on to the bot. `tagTelegramLinks()` finds links to a bot on the page and puts the UTM tags from the page's address into them, in the format Metriox reads:

```html
<script src="https://cdn.jsdelivr.net/npm/metriox-javascript/dist/metriox-tg-webapp.min.js"></script>
<script>
  // The page was opened as /?utm_source=google&utm_campaign=june
  MetrioxTG.tagTelegramLinks();
  // https://t.me/my_bot       ->  https://t.me/my_bot?start=source-google_campaign-june
  // https://t.me/my_bot/shop  ->  https://t.me/my_bot/shop?startapp=source-google_campaign-june
</script>
```

Call it after the links are on the page, and again after adding more. A link that already has a `start` value is not changed. Only names that end in `bot` are taken for bots; name the others with `tagTelegramLinks({ bots: ["shop"] })`. Telegram allows 64 characters there, so a tag that does not fit is left out.

---

### Serializing an inline keyboard

`serializeInlineKeyboard(markup)` turns a Bot API `InlineKeyboardMarkup` into the compact JSON Metriox stores at `$tg.inline_keyboard`, so the per-user conversation view can show which buttons a message offered and resolve a pressed callback back to its button label. Callback buttons keep their data, url buttons keep their url; other button kinds are skipped.

```js
import { serializeInlineKeyboard } from "metriox-javascript";

serializeInlineKeyboard({
  inline_keyboard: [[{ text: "Buy", callback_data: "buy" }, { text: "Docs", url: "https://metriox.com" }]],
});
// => '[{"text":"Buy","callback_data":"buy"},{"text":"Docs","url":"https://metriox.com"}]'
```

Send the result as `tg.inline_keyboard` on a Telegram message event, alongside `tg.from_is_bot: true` so it renders as a bot → user message. This is usually done server-side, since the Bot API never reports a bot's own sends. It works from a WebApp too: WebApp events used to be classified as custom and skipped `$tg` promotion entirely, but the ingest now stamps them platform-origin like every other Telegram-derived event. Returns `null` when there is nothing to record.

---

### React integration

The package exports a React entry at `metriox-javascript/react`. This build marks `react` as a peer dependency — install React in your app.

#### Example app

A minimal example app is provided at `example/react` to demonstrate provider-level initialization, `eventProperties`, render-prop helpers, and opt-in `auto` instrumentation (captures clicks and submits inside provider subtree).

Quick start:

```bash
# build the library (so example imports local ESM)
npm run build

# start the example
cd example/react
npm install
npm run dev
# open http://localhost:5173
```

JavaScript usage:

```js
import React from "react";
import { MetrioxProvider, Metriox, LogOnMount, LogOnChange, useLogEvent } from "metriox-javascript/react";

function App() {
  return (
    <MetrioxProvider config={{ botId: "b", auth: () => ({ initData: "" }) }} eventProperties={{ app: "my-app" }}>
      <Main />
    </MetrioxProvider>
  );
}

function Main() {
  // Scoped properties for this subtree and a render-prop helper
  return <Metriox eventProperties={{ scope: ["home"] }}>{({ logEvent, instrument }) => <button onClick={instrument("click-home", () => console.log("clicked"))}>Click</button>}</Metriox>;
}

// Log on mount
function Mounted() {
  return <LogOnMount eventType="page_open" eventProperties={{ source: "mounted" }} />;
}

// Log when a value changes
function Changes({ x }) {
  return <LogOnChange value={x} eventType="value_changed" />;
}
```

TypeScript usage:

```ts
import React from 'react';
import type { Config } from 'metriox-javascript';
import { MetrioxProvider, Metriox, useLogEvent } from 'metriox-javascript/react';

const cfg: Config = { botId: 'b', auth: () => ({ initData: '' }) };

<MetrioxProvider config={cfg} eventProperties={{ app: 'my-app' }}>
  <Metriox eventProperties={(inherited) => ({ ...inherited, scope: ['page'] })}>
    {({ logEvent }) => {
      React.useEffect(() => {
        logEvent('page_view');
      }, []);
      return null;
    }}
  </Metriox>
</MetrioxProvider>;
```

---

### Publishing to npm

The repo includes helper scripts to prepare and publish to npm.

- Build + typecheck + tests before publish (automatically via `prepublishOnly`).
- Publish command:

```bash
npm run publish:npm
# Or (manual):
# npm run build
# npm publish --access public
```

Make sure you are logged in (`npm login`) and have permission to publish the package.

---
