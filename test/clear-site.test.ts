import { afterAll, describe, expect, test } from "bun:test";
import { ClearSiteError, clearSite, hostMatches, normalizeSiteTarget } from "../src/clear-site.ts";

describe("normalizeSiteTarget & hostMatches", () => {
  test("normalizes bare domains, leading dots, and explicit origins", () => {
    expect(normalizeSiteTarget("X.COM")).toEqual({ domain: "x.com" });
    expect(normalizeSiteTarget(".x.com")).toEqual({ domain: "x.com" });
    expect(normalizeSiteTarget("  sub.reddit.com  ")).toEqual({ domain: "sub.reddit.com" });
    expect(normalizeSiteTarget("https://x.com/home?foo=1")).toEqual({ domain: "x.com", explicitOrigin: "https://x.com" });
    expect(normalizeSiteTarget("http://127.0.0.1:8080/probe")).toEqual({ domain: "127.0.0.1", explicitOrigin: "http://127.0.0.1:8080" });
    expect(normalizeSiteTarget("127.0.0.1:9000")).toEqual({ domain: "127.0.0.1", explicitOrigin: "http://127.0.0.1:9000" });
    expect(normalizeSiteTarget("localhost")).toEqual({ domain: "localhost" });
  });

  test("rejects invalid inputs", () => {
    for (const bad of ["", "   ", "*.x.com", "x.com/path", "foo bar", "ftp://x.com", "x.com?a=1", "user@x.com", "..."]) {
      expect(normalizeSiteTarget(bad)).toBeUndefined();
    }
  });

  test("matches exact domain and subdomains without false positives", () => {
    expect(hostMatches("x.com", "x.com")).toBe(true);
    expect(hostMatches(".x.com", "x.com")).toBe(true);
    expect(hostMatches("api.x.com", "x.com")).toBe(true);
    expect(hostMatches("notx.com", "x.com")).toBe(false);
    expect(hostMatches("x.com.evil.test", "x.com")).toBe(false);
  });
});

describe("clearSite", () => {
  const DEFAULT_CTX = "DEFAULT_CTX";
  const EPH_CTX = "EPH_CTX";
  let state = {
    targets: [] as { targetId: string; type: string; url: string; browserContextId?: string }[],
    cookies: [] as { name: string; domain: string; path: string; partitionKey?: { topLevelSite: string } }[],
    closed: [] as string[],
    createdTemp: [] as string[],
    clearedOrigins: [] as { origin: string; storageTypes: string; sessionId?: string }[],
    deletedCookies: [] as { name: string; domain: string; path?: string; partitionKey?: { topLevelSite: string }; sessionId?: string }[],
  };

  const reset = () => {
    state = {
      targets: [
        { targetId: "T_BLANK", type: "page", url: "about:blank", browserContextId: DEFAULT_CTX },
        { targetId: "T_X", type: "page", url: "https://auth.x.com/login", browserContextId: DEFAULT_CTX },
        { targetId: "T_KEEP", type: "page", url: "https://keep.test/", browserContextId: DEFAULT_CTX },
        { targetId: "T_EPH", type: "page", url: "https://x.com/ephemeral", browserContextId: EPH_CTX },
      ],
      cookies: [
        { name: "gt", domain: ".x.com", path: "/" },
        { name: "sub", domain: "api.x.com", path: "/v2" },
        { name: "part", domain: "cdn.thirdparty.test", path: "/", partitionKey: { topLevelSite: "https://x.com" } },
        { name: "keep", domain: ".keep.test", path: "/" },
      ],
      closed: [],
      createdTemp: [],
      clearedOrigins: [],
      deletedCookies: [],
    };
  };

  let nextSession = 1;
  let nextTemp = 1;
  const fakeChrome = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname === "/json/version") {
        return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/test` });
      }
      if (url.pathname === "/devtools/browser/test") {
        return server.upgrade(req) ? undefined : new Response("no", { status: 400 });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      message(ws, data) {
        const msg = JSON.parse(String(data));
        const reply = (result: object) => {
          ws.send(JSON.stringify({ id: msg.id, result, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) }));
        };
        if (msg.method === "Target.getBrowserContexts") {
          return reply({ browserContextIds: [EPH_CTX], defaultBrowserContextId: DEFAULT_CTX });
        }
        if (msg.method === "Target.getTargets") {
          return reply({ targetInfos: state.targets });
        }
        if (msg.method === "Target.closeTarget") {
          state.closed.push(msg.params.targetId);
          state.targets = state.targets.filter((t) => t.targetId !== msg.params.targetId);
          return reply({ success: true });
        }
        if (msg.method === "Target.createTarget") {
          const targetId = `T_TEMP_${nextTemp++}`;
          state.createdTemp.push(targetId);
          state.targets.push({ targetId, type: "page", url: msg.params.url, browserContextId: DEFAULT_CTX });
          return reply({ targetId });
        }
        if (msg.method === "Target.attachToTarget") {
          return reply({ sessionId: `S_${nextSession++}` });
        }
        if (msg.method === "Target.detachFromTarget") {
          return reply({});
        }
        if (msg.method === "Storage.getCookies") {
          return reply({ cookies: state.cookies });
        }
        if (msg.method === "Storage.clearDataForOrigin") {
          state.clearedOrigins.push({ origin: msg.params.origin, storageTypes: msg.params.storageTypes, sessionId: msg.sessionId });
          return reply({});
        }
        if (msg.method === "Network.deleteCookies") {
          state.deletedCookies.push({ ...msg.params, sessionId: msg.sessionId });
          state.cookies = state.cookies.filter((c) => !(c.name === msg.params.name && c.domain === msg.params.domain));
          return reply({});
        }
        reply({});
      },
    },
  });
  const upstream = `127.0.0.1:${fakeChrome.port}`;
  afterAll(() => fakeChrome.stop(true));

  test("closes matching default-profile tabs, clears origins on a page session, and deletes matching cookies", async () => {
    reset();
    const res = await clearSite(upstream, { domains: ["x.com"] });
    expect(res).toEqual({
      ok: true,
      domains: ["x.com"],
      tabsClosed: 1,
      originsCleared: 6, // auth.x.com (from tab), https/http x.com, https/http api.x.com, https://www.x.com
      cookiesDeleted: 3, // gt, sub, part (partitionKey topLevelSite https://x.com)
    });
    // Closed only default-profile matching tab; kept keep.test and ephemeral x.com tab.
    expect(state.closed).toEqual(["T_X"]);
    expect(state.targets.map((t) => t.targetId)).toContain("T_EPH");
    expect(state.targets.map((t) => t.targetId)).toContain("T_KEEP");
    // Every Storage.clearDataForOrigin and Network.deleteCookies ran on a page session.
    expect(state.clearedOrigins.every((c) => typeof c.sessionId === "string" && c.storageTypes === "all")).toBe(true);
    expect(state.clearedOrigins.map((c) => c.origin).sort()).toEqual([
      "http://api.x.com",
      "http://cdn.thirdparty.test",
      "http://x.com",
      "https://api.x.com",
      "https://auth.x.com",
      "https://cdn.thirdparty.test",
      "https://www.x.com",
      "https://x.com",
    ].filter((o) => state.clearedOrigins.some((c) => c.origin === o)).sort());
    expect(state.clearedOrigins.map((c) => c.origin)).toContain("https://auth.x.com");
    expect(state.clearedOrigins.map((c) => c.origin)).toContain("https://www.x.com");
    expect(state.clearedOrigins.map((c) => c.origin)).toContain("https://api.x.com");
    expect(state.deletedCookies.every((c) => typeof c.sessionId === "string")).toBe(true);
    expect(state.deletedCookies.map((c) => c.name).sort()).toEqual(["gt", "part", "sub"]);
    expect(state.cookies.map((c) => c.name)).toEqual(["keep"]);
  });

  test("refuses with 409 when a matching tab is held and closeTabs is true, but succeeds with closeTabs: false", async () => {
    reset();
    await expect(clearSite(upstream, { domains: ["x.com"] }, { held: (id) => id === "T_X" })).rejects.toMatchObject({
      status: 409,
    });
    expect(state.closed).toEqual([]);
    expect(state.deletedCookies).toEqual([]);

    const kept = await clearSite(upstream, { domains: ["x.com"], closeTabs: false }, { held: (id) => id === "T_X" });
    expect(kept.tabsClosed).toBe(0);
    expect(kept.cookiesDeleted).toBe(3);
    expect(state.closed).toEqual([]);
  });

  test("creates and disposes a temporary about:blank helper target when all default tabs were closed", async () => {
    reset();
    state.targets = [{ targetId: "T_X", type: "page", url: "https://x.com/", browserContextId: DEFAULT_CTX }];
    const res = await clearSite(upstream, { domains: ["x.com"] });
    expect(res.tabsClosed).toBe(1);
    expect(state.createdTemp).toHaveLength(1);
    // Temp target was closed in finally.
    expect(state.closed).toEqual(["T_X", state.createdTemp[0]]);
  });

  test("rejects invalid domains with 400 and unreachable Chrome with 502", async () => {
    await expect(clearSite(upstream, { domains: [] })).rejects.toBeInstanceOf(ClearSiteError);
    await expect(clearSite(upstream, { domains: ["*.x.com"] })).rejects.toMatchObject({ status: 400 });
    await expect(clearSite("127.0.0.1:1", { domains: ["x.com"] }, { timeout: 500 })).rejects.toMatchObject({ status: 502 });
  });
});
