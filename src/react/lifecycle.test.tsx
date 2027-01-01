/** @format */

import React, { StrictMode } from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, cleanup, fireEvent } from "@testing-library/react";
import { LogOnMount, MetrioxProvider, useMetriox, usePageView } from "./index";
import { init, type MetrioxClient } from "../index";
import { closePage, fakeIngest, initDataOf, newPageLoad, settle } from "../testing";

const BOT = "11111111-1111-1111-1111-111111111111";
const realFetch = globalThis.fetch;
let ingest: ReturnType<typeof fakeIngest>;

const config = (auto: any = true) => ({ botId: BOT, auth: () => ({ initData: initDataOf(1) }), auto });
const count = (name: string) => ingest.names().filter((n) => n === name).length;

beforeEach(() => {
  localStorage.clear();
  newPageLoad();
  history.replaceState(null, "", "/");
  ingest = fakeIngest();
});

afterEach(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 5));
  (globalThis as any).fetch = realFetch;
  vi.restoreAllMocks();
});

async function leave() {
  closePage();
  await settle();
}

describe("MetrioxProvider with config", () => {
  it("keeps one client however often it renders", async () => {
    const seen = new Set<MetrioxClient>();
    const Child = () => {
      seen.add(useMetriox());
      return <button>Buy</button>;
    };
    // A new config object and a new auth closure every time, which is how people write it.
    const App = ({ n }: { n: number }) => (
      <MetrioxProvider config={config()}>
        <Child />
        {n}
      </MetrioxProvider>
    );

    const { rerender, getByText } = render(<App n={0} />);
    for (let n = 1; n < 10; n++) rerender(<App n={n} />);
    fireEvent.click(getByText("Buy"));
    history.pushState(null, "", "/cart");
    await leave();

    expect(seen.size).toBe(1);
    expect(count("page_view")).toBe(1);
    expect(count("navigation")).toBe(1);
  });

  it("uses the auth of the latest render", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let client!: MetrioxClient;
    const Child = () => ((client = useMetriox()), null);
    const App = ({ initData }: { initData: string }) => (
      <MetrioxProvider config={{ botId: BOT, auth: () => ({ initData }) }}>
        <Child />
      </MetrioxProvider>
    );
    const { rerender } = render(<App initData="" />);
    client.track("x");
    rerender(<App initData={initDataOf(1)} />);
    await client.flush();
    expect(ingest.names()).toEqual(["x"]);
  });

  it("records once under StrictMode, and still records afterwards", async () => {
    let client!: MetrioxClient;
    const Child = () => {
      client = useMetriox();
      usePageView("screen", { id: 1 });
      return null;
    };
    render(
      <StrictMode>
        <MetrioxProvider config={config()}>
          <Child />
          <LogOnMount eventType="mounted" />
        </MetrioxProvider>
      </StrictMode>,
    );
    await new Promise((r) => setTimeout(r, 5));
    client.track("later");
    await leave();

    for (const name of ["page_view", "screen", "mounted", "later"]) expect([name, count(name)]).toEqual([name, 1]);
  });

  it("records again after the provider was unmounted and mounted anew", async () => {
    const Child = ({ name }: { name: string }) => {
      const c = useMetriox();
      React.useEffect(() => c.track(name), [c, name]);
      return null;
    };
    const first = render(
      <MetrioxProvider config={config()}>
        <Child name="one" />
      </MetrioxProvider>,
    );
    first.unmount();
    await new Promise((r) => setTimeout(r, 5));
    render(
      <MetrioxProvider config={config()}>
        <Child name="two" />
      </MetrioxProvider>,
    );
    history.pushState(null, "", "/next");
    await leave();

    expect(count("one")).toBe(1);
    expect(count("two")).toBe(1);
    expect(count("navigation")).toBe(1);
  });

  it("counts a click once when the provider and a global client both watch", async () => {
    const global = init(config({ clicks: true }));
    const { getByText } = render(
      <MetrioxProvider config={config()} auto>
        <button>Buy</button>
      </MetrioxProvider>,
    );
    fireEvent.click(getByText("Buy"));
    await leave();
    expect(count("click")).toBe(1);
    global.shutdown();
  });
});
