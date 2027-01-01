/** @format */

import { describe, it, expect, beforeEach } from "vitest";
import { parseStartPayload, tagTelegramLinks } from "./links";

beforeEach(() => history.replaceState(null, "", "/?utm_source=google&utm_campaign=summer_sale"));

const TAGS = "source-google_campaign-summer-sale";

function tagged(href: string, options?: Parameters<typeof tagTelegramLinks>[0]) {
  document.body.innerHTML = "<a></a>";
  const a = document.querySelector("a")!;
  a.setAttribute("href", href);
  tagTelegramLinks(options);
  return a.getAttribute("href");
}

describe("tagTelegramLinks", () => {
  it.each([
    ["https://t.me/my_bot", `https://t.me/my_bot?start=${TAGS}`],
    ["https://t.me/my_bot?start=", `https://t.me/my_bot?start=${TAGS}`],
    ["//t.me/my_bot", `//t.me/my_bot?start=${TAGS}`],
    ["https://telegram.me/MyBot#top", `https://telegram.me/MyBot?start=${TAGS}#top`],
    ["https://t.me/my_bot/shop", `https://t.me/my_bot/shop?startapp=${TAGS}`],
    ["https://t.me/my_bot?startapp", `https://t.me/my_bot?startapp=${TAGS}`],
    ["https://t.me/my_bot?startapp&mode=compact", `https://t.me/my_bot?mode=compact&startapp=${TAGS}`],
    ["tg://resolve?domain=my_bot", `tg://resolve?domain=my_bot&start=${TAGS}`],
    ["tg://resolve?domain=my_bot&appname=shop", `tg://resolve?domain=my_bot&appname=shop&startapp=${TAGS}`],
  ])("%s", (href, expected) => expect(tagged(href)).toBe(expected));

  it.each([
    "https://t.me/my_bot?start=ref42",
    "https://t.me/my_bot/shop?startapp=x",
    "https://t.me/my_bot?startgroup=true",
    "https://t.me/some_channel",
    "https://t.me/some_channel/15",
    "https://t.me/my_bot/15",
    "https://t.me/+AbCdEf",
    "https://t.me/share/url?url=x",
    "https://example.com/my_bot",
    "https://nott.me/my_bot",
    "tg://addstickers?set=my_bot",
    "mailto:a@b.c",
    "#",
  ])("leaves %s alone", (href) => expect(tagged(href)).toBe(href));

  it("tags a bot whose name does not say so when it is named", () => {
    expect(tagged("https://t.me/shop", { bots: ["@Shop"] })).toBe(`https://t.me/shop?start=${TAGS}`);
  });

  it("changes nothing the second time, and nothing without tags", () => {
    tagged("https://t.me/my_bot");
    expect(tagTelegramLinks()).toBe(0);
    history.replaceState(null, "", "/");
    expect(tagged("https://t.me/my_bot")).toBe("https://t.me/my_bot");
  });

  it("leaves out a whole tag rather than cut it, and stays within Telegram's 64 characters", () => {
    history.replaceState(null, "", `/?utm_source=google&utm_campaign=${"x".repeat(60)}&utm_term=${encodeURIComponent("купить")}&utm_content=b1`);
    expect(tagged("https://t.me/my_bot")).toBe("https://t.me/my_bot?start=source-google_content-b1");
  });
});

describe("parseStartPayload", () => {
  // The same rules as the server's TelegramStartPayload, including what it refuses.
  it.each([
    ["source-tgads_campaign-june", { "tg.start_raw": "source-tgads_campaign-june", "tg.start_source": "tgads", "tg.start_campaign": "june" }],
    ["SOURCE-a_source-b", { "tg.start_raw": "SOURCE-a_source-b", "tg.start_source": "a" }],
    ["campaign-summer-sale", { "tg.start_raw": "campaign-summer-sale", "tg.start_campaign": "summer-sale" }],
    ["xK-9_Qa7bZ", { "tg.start_raw": "xK-9_Qa7bZ" }],
    ["source-_-x", { "tg.start_raw": "source-_-x" }],
    ["a=b", { "tg.start_raw": "" }],
    ["x".repeat(65), { "tg.start_raw": "" }],
    ["", { "tg.start_raw": "" }],
  ])("%s", (raw, expected) => expect(parseStartPayload(raw)).toEqual(expected));
});
