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

  test("rejects invalid inputs, single-label TLDs, and public suffixes", () => {
    for (const bad of ["", "   ", "*.x.com", "x.com/path", "foo bar", "ftp://x.com", "x.com?a=1", "user@x.com", "...", "com", "io", "org", "co.uk", "github.io", "com.cn", "https://com/", "https://co.uk/"]) {
      expect(normalizeSiteTarget(bad)).toBeUndefined();
    }
    expect(normalizeSiteTarget("bbc.co.uk")).toEqual({ domain: "bbc.co.uk" });
    expect(normalizeSiteTarget("sub.github.io")).toEqual({ domain: "sub.github.io" });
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
    defaultCtx: DEFAULT_CTX as string | undefined,
    failAttachOnTemp: false,
    targets: [] as { targetId: string; type: string; url: string; browserContextId?: string }[],
    cookies: [] as { name: string; domain: string; path: string; partitionKey?: { topLevelSite: string } }[],
    closed: [] as string[],
    createdTemp: [] as string[],
    clearedOrigins: [] as { origin: string; storageTypes: string; sessionId?: string }[],
    clearedStorageKeys: [] as { storageKey: string; storageTypes: string; sessionId?: string }[],
    deletedCookies: [] as { name: string; domain: string; path?: string; partitionKey?: { topLevelSite: string }; sessionId?: string }[],
  };

  const reset = () => {
    state = {
      defaultCtx: DEFAULT_CTX,
      failAttachOnTemp: false,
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
      clearedStorageKeys: [],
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
          return reply({ browserContextIds: [EPH_CTX], ...(state.defaultCtx ? { defaultBrowserContextId: state.defaultCtx } : {}) });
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
          if (state.failAttachOnTemp && String(msg.params.targetId).startsWith("T_TEMP_")) {
            ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: "attach failed" } }));
            return;
          }
          return reply({ sessionId: `S_${nextSession++}` });
        }
        if (msg.method === "Target.detachFromTarget") {
          return reply({});
        }
        if (msg.method === "Page.getFrameTree") {
          return reply({
            frameTree: {
              frame: { id: "F_MAIN", securityOrigin: "https://auth.x.com" },
              childFrames: [{ frame: { id: "F_ARKOSE", securityOrigin: "https://client-api.arkoselabs.com" } }],
            },
          });
        }
        if (msg.method === "Storage.getStorageKeyForFrame") {
          if (msg.params.frameId === "F_ARKOSE") return reply({ storageKey: "https://client-api.arkoselabs.com/^0https://x.com" });
          return reply({ storageKey: "https://auth.x.com/" });
        }
        if (msg.method === "Storage.getCookies") {
          return reply({ cookies: state.cookies });
        }
        if (msg.method === "Storage.clearDataForOrigin") {
          state.clearedOrigins.push({ origin: msg.params.origin, storageTypes: msg.params.storageTypes, sessionId: msg.sessionId });
          return reply({});
        }
        if (msg.method === "Storage.clearDataForStorageKey") {
          state.clearedStorageKeys.push({ storageKey: msg.params.storageKey, storageTypes: msg.params.storageTypes, sessionId: msg.sessionId });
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

  test("closes matching default-profile tabs only with closeTabs: true, clears origins + partitioned storage keys, and deletes matching cookies", async () => {
    reset();
    // Default closeTabs is false: keeps T_X open while clearing storage, partitioned keys, and cookies.
    const kept = await clearSite(upstream, { domains: ["x.com"] });
    expect(kept.tabsClosed).toBe(0);
    expect(kept.cookiesDeleted).toBe(3);
    expect(state.closed).toEqual([state.createdTemp[0]]);

    reset();
    const res = await clearSite(upstream, { domains: ["x.com"], closeTabs: true });
    expect(res).toMatchObject({
      ok: true,
      domains: ["x.com"],
      tabsClosed: 1,
      originsCleared: 6,
      cookiesDeleted: 3,
    });
    expect(res.storageKeysCleared).toBeGreaterThanOrEqual(2);
    // Closed only default-profile matching tab (plus the dedicated temp helper); kept keep.test and ephemeral x.com tab.
    expect(state.closed).toEqual(["T_X", state.createdTemp[0]]);
    expect(state.targets.map((t) => t.targetId)).toContain("T_EPH");
    expect(state.targets.map((t) => t.targetId)).toContain("T_KEEP");
    // Exact expected cleared origins (no self-proving filter).
    expect(state.clearedOrigins.every((c) => typeof c.sessionId === "string" && c.storageTypes === "all")).toBe(true);
    expect(state.clearedOrigins.map((c) => c.origin).sort()).toEqual([
      "http://api.x.com",
      "http://x.com",
      "https://api.x.com",
      "https://auth.x.com",
      "https://www.x.com",
      "https://x.com",
    ]);
    // Partitioned storage key from embedded Arkose iframe was collected and cleared.
    expect(state.clearedStorageKeys.map((k) => k.storageKey)).toContain("https://client-api.arkoselabs.com/^0https://x.com");
    expect(state.deletedCookies.every((c) => typeof c.sessionId === "string")).toBe(true);
    expect(state.deletedCookies.map((c) => c.name).sort()).toEqual(["gt", "part", "sub"]);
    expect(state.cookies.map((c) => c.name)).toEqual(["keep"]);
  });

  test("refuses with 409 when a matching tab is held in BOTH closeTabs: true and closeTabs: false modes", async () => {
    reset();
    await expect(clearSite(upstream, { domains: ["x.com"], closeTabs: true }, { held: (id) => id === "T_X" })).rejects.toMatchObject({
      status: 409,
    });
    await expect(clearSite(upstream, { domains: ["x.com"], closeTabs: false }, { held: (id) => id === "T_X" })).rejects.toMatchObject({
      status: 409,
    });
    expect(state.closed).toEqual([]);
    expect(state.deletedCookies).toEqual([]);
  });

  test("cleans up dedicated temporary helper target even when attachToTarget throws, and refuses when defaultBrowserContextId is missing", async () => {
    reset();
    state.failAttachOnTemp = true;
    await expect(clearSite(upstream, { domains: ["x.com"] })).rejects.toThrow();
    expect(state.createdTemp).toHaveLength(1);
    expect(state.closed).toContain(state.createdTemp[0]);

    reset();
    state.defaultCtx = undefined;
    await expect(clearSite(upstream, { domains: ["x.com"] })).rejects.toMatchObject({ status: 500 });
  });

  test("rejects invalid domains, single-label TLDs, and public suffixes with 400 and unreachable Chrome with 502", async () => {
    await expect(clearSite(upstream, { domains: [] })).rejects.toBeInstanceOf(ClearSiteError);
    for (const bad of ["*.x.com", "com", "co.uk", "github.io"]) {
      await expect(clearSite(upstream, { domains: [bad] })).rejects.toMatchObject({ status: 400 });
    }
    await expect(clearSite("127.0.0.1:1", { domains: ["x.com"] }, { timeout: 500 })).rejects.toMatchObject({ status: 502 });
  });
});
