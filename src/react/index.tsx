/** @format */

import React, { createContext, useContext, useEffect, useLayoutEffect, useRef, useMemo } from "react";
import { watchClicks, watchForms } from "../auto.js";
import { createClient, type Config, type MetrioxClient, type StartableClient } from "../index.js";

const MetrioxContext = createContext<MetrioxClient | null>(null);
const EventContext = createContext<Record<string, any> | null>(null);

export type EventProps = Record<string, any> | ((inherited: Record<string, any>) => Record<string, any>);

export interface MetrioxProviderProps {
  client?: MetrioxClient;
  config?: Config;
  children?: React.ReactNode;
  // default event properties applied to all events (can be object or function)
  eventProperties?: EventProps;
  // opt-in recording of clicks and form submits inside the provider; "tagged" limits clicks to data-mx
  auto?: boolean | "tagged";
}

/**
 * The client a provider makes for itself out of `config`.
 *
 * Rendering only builds it: React may render a component and throw the result away, and a client that
 * started there would keep listening with nobody to stop it. It starts when the provider is on the page.
 * What children record before that waits in its queue.
 */
function useOwnClient(config: Config | undefined): StartableClient | null {
  const latest = useRef(config);
  latest.current = config;

  // People write `config={{ ... }}` in place, so it is a new object every time. Only these two make it
  // another client; `auth` is always taken from the latest render.
  const client = useMemo(() => {
    const first = latest.current;
    if (!first) return null;
    const auth = () => {
      const a = (latest.current || first).auth;
      return typeof a === "function" ? a() : a!;
    };
    return createClient({ ...first, auth: first.auth && auth });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config?.botId, config?.endpoint]);

  const stopping = useRef<{ client: StartableClient; timer: any } | null>(null);

  useBrowserLayoutEffect(() => {
    if (!client) return;
    // StrictMode unmounts and mounts again at once. The same client coming back was never really gone.
    if (stopping.current?.client === client) clearTimeout(stopping.current.timer);
    client.start();
    return () => {
      stopping.current = { client, timer: setTimeout(() => client.shutdown(), 0) };
    };
  }, [client]);

  return client;
}

/** Before any child's effect, so that what children record comes after the app was opened. */
const useBrowserLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function MetrioxProvider({ client: given, config, children, eventProperties, auto = false }: MetrioxProviderProps) {
  const own = useOwnClient(given ? undefined : config);
  const client = given || own;
  const containerRef = useRef<HTMLElement | null>(null);

  // compute top-level event properties
  const topProps = useMemo(() => (typeof eventProperties === "function" ? eventProperties({}) : (eventProperties ?? {})), [eventProperties]);

  // Auto instrumentation: the same clicks and submits as the client's own `auto`, inside this subtree only
  useEffect(() => {
    const root = containerRef.current;
    if (!auto || !client || !root) return;
    const stop = [watchClicks(client, root, auto), watchForms(client, root)];
    return () => stop.forEach((fn) => fn());
  }, [auto, client]);

  const providerContent = (
    <MetrioxContext.Provider value={client}>
      <EventContext.Provider value={topProps}>{children}</EventContext.Provider>
    </MetrioxContext.Provider>
  );

  // If auto is enabled we must render an element to scope listeners; otherwise render children directly
  if (auto) {
    return <div ref={(el) => (containerRef.current = el)}>{providerContent}</div>;
  }

  return providerContent;
}

export function useMetriox() {
  const client = useContext(MetrioxContext);
  if (!client) throw new Error("useMetriox must be used within a MetrioxProvider");
  return client;
}

// convenience hook for logging events with merged props
export function useLogEvent() {
  const client = useMetriox();
  const inherited = useContext(EventContext) ?? {};

  function evaluate(ep: EventProps | undefined) {
    if (!ep) return {};
    return typeof ep === "function" ? ep(inherited) : ep;
  }

  function logEvent(eventType: string, props?: Record<string, any>) {
    const ev = Object.assign({}, inherited, evaluate(props));
    client.track(eventType, ev);
  }

  function instrument<T extends any[]>(eventType: string, fn?: (...args: T) => any) {
    return function wrapped(...args: T) {
      try {
        logEvent(eventType);
      } catch {}
      if (typeof fn === "function") return fn(...args);
    };
  }

  return { logEvent, instrument };
}

export function usePageView(name = "page_view", props: Record<string, any> = {}) {
  const client = useContext(MetrioxContext);
  const seen = useRef<string | null>(null);
  const view = JSON.stringify([name, props]);
  useEffect(() => {
    // StrictMode runs every effect twice.
    if (!client || seen.current === view) return;
    seen.current = view;
    client.page(name, props);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, view]);
}

export function withMetriox<P extends object>(Component: React.ComponentType<P & { metriox: MetrioxClient }>) {
  return function Wrapped(props: P) {
    const client = useMetriox();
    return React.createElement(Component, Object.assign({}, props, { metriox: client }));
  };
}

// Metriox component provides scoped event properties and render-prop helpers
export interface MetrioxProps {
  eventProperties?: EventProps;
  debounceInterval?: number; // reserved for future use
  children?: React.ReactNode | ((helpers: { logEvent: (t: string, p?: Record<string, any>) => void; instrument: any }) => React.ReactNode);
}

export function Metriox({ eventProperties, children }: MetrioxProps) {
  const inherited = useContext(EventContext) ?? {};
  const client = useContext(MetrioxContext);
  const evaluated = typeof eventProperties === "function" ? eventProperties(inherited) : (eventProperties ?? {});

  const merged = Object.assign({}, inherited, evaluated);

  const helpers = {
    logEvent(eventType: string, props?: Record<string, any>) {
      if (!client) return;
      client.track(eventType, Object.assign({}, merged, props ?? {}));
    },
    instrument(eventType: string, fn?: (...args: any[]) => any) {
      return function wrapped(...args: any[]) {
        try {
          helpers.logEvent(eventType);
        } catch {}
        if (typeof fn === "function") return fn(...args);
      };
    },
  };

  if (typeof children === "function") return <EventContext.Provider value={merged}>{children(helpers)}</EventContext.Provider>;
  return <EventContext.Provider value={merged}>{children}</EventContext.Provider>;
}

export function LogOnMount({ eventType, eventProperties }: { eventType: string; eventProperties?: Record<string, any> }) {
  const { logEvent } = useLogEvent();
  const logged = useRef(false);
  useEffect(() => {
    // StrictMode runs every effect twice.
    if (logged.current) return;
    logged.current = true;
    logEvent(eventType, eventProperties);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

export function LogOnChange<T>({ value, eventType, eventProperties }: { value: T; eventType: string; eventProperties?: Record<string, any> }) {
  const { logEvent } = useLogEvent();
  const prevRef = useRef<T | undefined>(undefined);

  useEffect(() => {
    if (prevRef.current === undefined) {
      prevRef.current = value;
      return;
    }
    if (prevRef.current !== value) {
      logEvent(eventType, eventProperties);
    }
    prevRef.current = value;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  return null;
}

export default {
  MetrioxProvider,
  useMetriox,
  useLogEvent,
  Metriox,
  LogOnMount,
  LogOnChange,
};
