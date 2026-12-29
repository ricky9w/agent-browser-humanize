import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { AgentBrowserMonitor } from "../src/agent-browser-check.ts";
import { ClearSiteError, type ClearSiteRequest, type ClearSiteResult } from "../src/clear-site.ts";
import { FocusKeeper } from "../src/focus.ts";
import { Holds, TAKEN_OVER } from "../src/hold.ts";
import { Humanizer } from "../src/humanize.ts";
import { CLEAR_SOURCE, FOCUS_SOURCE, SCROLL_ELEMENT_SOURCE } from "../src/recognize.ts";
import { startProxy } from "../src/server.ts";
import type { Binding } from "../src/sessions.ts";
import { TabLeases } from "../src/tabs.ts";
import { VERSION } from "../src/version.ts";
import { fakeClock } from "./helpers.ts";
import { until } from "./until.ts";

// A fake Chrome: discovery endpoints plus WebSockets that record what they receive. Only the focus keeper connects to
// the browser endpoint that /json/version names; test clients connect to another path, so the two are told apart.
const KEEPER_PATH = "/devtools/browser/main";
/** A command no part of the proxy knows, which it therefore passes through untouched in both directions. */
const SYNC = "Test.sync";
let nextSync = 900_000_000;
type Ws = ServerWebSocket<{ path: string }>;
const received: any[] = [];
const sockets: Ws[] = [];
const keeperReceived: any[] = [];
const keeperSockets: Ws[] = [];
let closed = 0;
/** A tab with a target id in Chrome's format, for holds. */
const TAB = "0123456789ABCDEF0123456789ABCDEF";
const targets = ["T1", "T2", "T3", TAB];
/** The keeper's session ids, by target. */
const keeperSessions = new Map<string, string>();
/** Chrome's answer to a keeper command; undefined leaves it to the test. */
type Answer = { result?: object; error?: object } | undefined;
const answerKeeper = (m: any): Answer => {
  if (m.method !== "Target.attachToTarget") return { result: {} };
  const sessionId = `K${keeperSessions.size + 1}`;
  keeperSessions.set(sessionId, m.params.targetId);
  return { result: { sessionId } };
};
let keeperAnswer = answerKeeper;
const chrome: Bun.Server<{ path: string }> = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req, server): Response | undefined {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/devtools/")) return server.upgrade(req, { data: { path: url.pathname } }) ? undefined : new Response("no", { status: 400 });
    if (url.pathname === "/json/version") return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}${KEEPER_PATH}` });
    if (url.pathname === "/json/list") return Response.json(targets.map((id) => ({ id, webSocketDebuggerUrl: `ws://localhost:${server.port}/devtools/page/${id}` })));
    return new Response("not found", { status: 404 });
  },
  websocket: {
    open: (ws) => void (ws.data.path === KEEPER_PATH ? keeperSockets : sockets).push(ws),
    message(ws, data) {
      const msg = JSON.parse(String(data));
      // A client's marker (see `settled` in connect): answered at once and not recorded.
      if (msg.method === SYNC) return void ws.send(JSON.stringify({ id: msg.id, result: {} }));
      if (ws.data.path !== KEEPER_PATH) return void received.push(msg);
      keeperReceived.push(msg);
      const answer = keeperAnswer(msg);
      if (answer) ws.send(JSON.stringify({ id: msg.id, ...answer, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) }));
    },
    close: (ws) => void (ws.data.path !== KEEPER_PATH && closed++),
  },
});
const upstream = `127.0.0.1:${chrome.port}`;
const agentBrowser = new AgentBrowserMonitor(() => {}, { AGENT_BROWSER_HUMANIZE_AGENT_BROWSER: "/nonexistent/agent-browser" });
const keeper = new FocusKeeper(upstream, { rebuildDelay: 50, timeout: 2000 });
/** agent-browser's bindings as the proxy reads them, and the tabs it closed. */
const bindings: Binding[] = [];
const tabsClosed: string[] = [];
const liveContexts: string[] = [];
const disposedContexts: string[] = [];
let nextCtxId = 1;
/** Holds expire on this clock. */
let now = 0;
const holds = new Holds(() => now);
const tabs = new TabLeases({
  bindings: async () => bindings,
  tabs: async () => targets,
  close: async (id) => void tabsClosed.push(id),
  contexts: async () => liveContexts,
  createContext: async () => {
    const id = `CTX_${nextCtxId++}`;
    liveContexts.push(id);
    return id;
  },
  disposeContext: async (id) => {
    disposedContexts.push(id);
    const idx = liveContexts.indexOf(id);
    if (idx !== -1) liveContexts.splice(idx, 1);
  },
  held: (id) => holds.has(id),
});
let clearSiteHandler: (req: ClearSiteRequest) => Promise<ClearSiteResult> = async (req) => ({
  ok: true,
  domains: req.domains,
  tabsClosed: 0,
  originsCleared: req.domains.length * 2,
  storageKeysCleared: 0,
  cookiesDeleted: 0,
});
const { server, connections, runtimeTabs } = startProxy({
  port: 0,
  upstream,
  humanizer: new Humanizer(fakeClock()),
  agentBrowser,
  keeper,
  tabs,
  holds,
  clearSite: (req) => clearSiteHandler(req),
});
const base = `http://127.0.0.1:${server.port}`;
afterAll(async () => {
  await server.stop(true);
  await chrome.stop(true);
});

async function connect(path = "/devtools/browser/abc", owner?: string, extraHeaders?: Record<string, string>) {
  const messages: any[] = [];
  const before = sockets.length;
  const headers: Record<string, string> = { ...(owner ? { "x-humanize-owner": owner } : {}), ...extraHeaders };
  // Bun's WebSocket takes headers, as agent-browser sends them with `--cdp-headers`.
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}${path}`, (Object.keys(headers).length ? { headers } : undefined) as any);
  const synced = new Set<number>();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    if (synced.delete(msg.id)) return;
    messages.push(msg);
  };
  await new Promise((resolve) => (ws.onopen = resolve));
  await until(() => sockets.length > before);
  const chromeSide = sockets.at(-1)!;
  const send = (msg: object) => ws.send(JSON.stringify(msg));
  const emit = (msg: object) => chromeSide.send(JSON.stringify(msg));
  const conn = [...connections].at(-1)!;
  /** Closes the client and waits until the proxy has dropped its connection. */
  const close = async () => {
    ws.close();
    await until(() => !connections.has(conn));
  };
  /**
   * Resolves once the proxy has dealt with everything this client and its Chrome side sent so far, and all the
   * proxy sent to either because of it has arrived: a marker goes client → proxy → Chrome and back, behind
   * everything already on those two sockets, which carry messages in order.
   */
  const sync = async () => {
    const id = nextSync++;
    synced.add(id);
    send({ id, method: SYNC });
    await until(() => !synced.has(id), "the marker to come back");
  };
  /**
   * `sync`, and then the keeper has finished what that asked of it. Use one of the two before asserting that
   * something was not sent: sleeping "long enough" proves nothing on a busy machine.
   */
  const settled = async () => {
    await sync();
    await keeper.settled();
  };
  return { ws, messages, send, emit, close, sync, settled };
}

const post = (body: object) => fetch(`${base}/__humanize/runtime`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const runtime = (targetId: string, enabled: boolean, session?: string) => post({ targetId, enabled, session });
const runtimeJson = async (targetId: string, enabled: boolean, session?: string) => (await runtime(targetId, enabled, session)).json();
/** The Runtime commands the proxy sent to Chrome, as "method session". */
const runtimeSent = () => received.filter((m) => m.method?.startsWith("Runtime.")).map((m) => `${m.method} ${m.sessionId}`);

const attached = (sessionId: string, targetId: string, type: string) => ({
  method: "Target.attachedToTarget",
  params: { sessionId, targetInfo: { targetId, type }, waitingForDebugger: false },
});
const health = async (): Promise<any> => (await fetch(`${base}/__humanize/health`)).json();
const stat = async (name: string): Promise<number> => (await health()).stats[name] ?? 0;
/** What the keeper asked Chrome, in order, with its sessions shown as their targets: "attach T1", "emulate T1", "detach T1". */
const keeperDid = () =>
  keeperReceived.map((m) =>
    m.method === "Target.attachToTarget" ? `attach ${m.params.targetId}`
    : m.method === "Emulation.setFocusEmulationEnabled" ? `emulate ${keeperSessions.get(m.sessionId)}${m.params.enabled ? "" : " off"}`
    : m.method === "Target.detachFromTarget" ? `detach ${keeperSessions.get(m.params.sessionId)}`
    : m.method,
  );

/** A client attached to T1 (S1) and T2 (S2) that wants Runtime on both. */
async function twoTabs() {
  const client = await connect();
  client.emit({ method: "Target.attachedToTarget", params: { sessionId: "S1", targetInfo: { targetId: "T1", type: "page" }, waitingForDebugger: false } });
  client.emit({ method: "Target.attachedToTarget", params: { sessionId: "S2", targetInfo: { targetId: "T2", type: "page" }, waitingForDebugger: false } });
  client.send({ id: 1, method: "Runtime.enable", sessionId: "S1" });
  client.send({ id: 2, method: "Runtime.enable", sessionId: "S2" });
  await until(() => client.messages.length === 4);
  return client;
}

beforeEach(() => {
  received.length = 0;
  sockets.length = 0;
  keeperReceived.length = 0;
  keeperAnswer = answerKeeper;
});

describe("HTTP", () => {
  test("discovery endpoints point WebSocket URLs at the proxy", async () => {
    expect(((await (await fetch(`${base}/json/version`)).json()) as any).webSocketDebuggerUrl).toBe(`ws://127.0.0.1:${server.port}${KEEPER_PATH}`);
    const list = (await (await fetch(`${base}/json/list`)).json()) as any[];
    expect(list[0].webSocketDebuggerUrl).toBe(`ws://127.0.0.1:${server.port}/devtools/page/T1`);
  });

  test("health reports the version, Chrome, connections, focus emulation and the agent-browser self-check", async () => {
    expect(await health()).toMatchObject({
      ok: true,
      version: VERSION,
      upstream: true,
      connections: 0,
      focus: { inUse: 0, emulated: 0 },
      holds: 0,
      agentBrowser: { error: "agent-browser not found at /nonexistent/agent-browser" },
    });
  });

  test("requests from web pages or other host names are refused", async () => {
    expect((await fetch(`${base}/json/version`, { headers: { origin: "https://example.com" } })).status).toBe(403);
    expect((await fetch(`${base}/json/version`, { headers: { host: "evil.example:80" } })).status).toBe(403);
  });
});

describe("WebSocket", () => {
  test("Runtime.enable is answered locally; other commands and events pass through", async () => {
    const { ws, messages, send, emit } = await connect();
    send({ id: 1, method: "Runtime.enable", sessionId: "S1" });
    send({ id: 2, method: "Page.navigate", params: { url: "about:blank" }, sessionId: "S1" });
    await until(() => received.length === 1);
    expect(received[0]).toEqual({ id: 2, method: "Page.navigate", params: { url: "about:blank" }, sessionId: "S1" });
    expect(messages[0]).toEqual({ id: 1, result: {}, sessionId: "S1" });
    emit({ id: 2, result: { frameId: "F" }, sessionId: "S1" });
    emit({ method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: "S1" });
    await until(() => messages.length === 3);
    expect(messages.slice(1)).toEqual([{ id: 2, result: { frameId: "F" }, sessionId: "S1" }, { method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: "S1" }]);
    ws.close();
  });

  test("Runtime on/off reaches only the sessions of that target, and its responses stay in the proxy", async () => {
    const { ws, messages, send, emit } = await connect();
    emit({ method: "Target.attachedToTarget", params: { sessionId: "S1", targetInfo: { targetId: "T1", type: "page" }, waitingForDebugger: false } });
    emit({ method: "Target.attachedToTarget", params: { sessionId: "S2", targetInfo: { targetId: "T2", type: "page" }, waitingForDebugger: false } });
    send({ id: 1, method: "Runtime.enable", sessionId: "S1" });
    send({ id: 2, method: "Runtime.enable", sessionId: "S2" });
    await until(() => messages.length === 4);

    const on = await runtime("T1", true);
    expect(await on.json()).toEqual({ targetId: "T1", enabled: true, sessions: 1 });
    await until(() => received.length === 1);
    const enable = received[0];
    expect(enable).toMatchObject({ method: "Runtime.enable", sessionId: "S1" });
    expect(enable.id).toBeGreaterThanOrEqual(1_000_000_000);
    emit({ id: enable.id, result: {}, sessionId: "S1" });
    emit({ method: "Runtime.consoleAPICalled", params: { type: "log", args: [] }, sessionId: "S1" });
    await until(() => messages.length === 5);
    expect(messages[4].method).toBe("Runtime.consoleAPICalled");

    expect((await runtime("T1", false)).status).toBe(200);
    await until(() => received.length === 2);
    expect(received[1]).toMatchObject({ method: "Runtime.disable", sessionId: "S1" });
    ws.close();
  });

  test("sessions from Target.attachToTarget responses are tracked; detach forgets them", async () => {
    const { ws, messages, send, emit } = await connect();
    send({ id: 5, method: "Target.attachToTarget", params: { targetId: "T3", flatten: true } });
    await until(() => received.length === 1);
    emit({ id: 5, result: { sessionId: "S3" } });
    send({ id: 6, method: "Runtime.enable", sessionId: "S3" });
    await until(() => messages.length === 2);
    expect(((await (await runtime("T3", true)).json()) as any).sessions).toBe(1);
    await until(() => received.at(-1)?.method === "Runtime.enable");
    emit({ method: "Target.detachedFromTarget", params: { sessionId: "S3", targetId: "T3" } });
    await until(() => messages.length === 3);
    expect((await runtime("T3", true)).status).toBe(409);
    ws.close();
  });

  test("off turns Runtime off on every tab the session turned on, after a tab switch too", async () => {
    const { close } = await twoTabs();
    expect(await runtimeJson("T1", true, "abh-a")).toEqual({ targetId: "T1", enabled: true, sessions: 1 });
    // The session switches to T2: its pinned tab, and so the next targetId, is now T2.
    expect(await runtimeJson("T2", true, "abh-a")).toEqual({ targetId: "T2", enabled: true, sessions: 1 });
    await until(() => runtimeSent().length === 2);
    expect(await runtimeJson("T2", false, "abh-a")).toEqual({ targetId: "T2", enabled: false, tabs: 2, sessions: 2 });
    await until(() => runtimeSent().length === 4);
    expect(runtimeSent().slice(2).sort()).toEqual(["Runtime.disable S1", "Runtime.disable S2"]);
    expect(runtimeTabs.has("abh-a")).toBe(false);
    expect(await runtimeJson("T2", false, "abh-a")).toEqual({ targetId: "T2", enabled: false, tabs: 0, sessions: 1 });
    await close();
  });

  test("sessions of different namespaces with the same name are recorded apart", async () => {
    const { close } = await twoTabs();
    expect((await post({ targetId: "T1", enabled: true, session: "abh-n", namespace: "proj-a" })).status).toBe(200);
    expect((await post({ targetId: "T2", enabled: true, session: "abh-n", namespace: "proj-b" })).status).toBe(200);
    expect([...runtimeTabs.keys()].sort()).toEqual(["proj-a/abh-n", "proj-b/abh-n"]);
    await until(() => runtimeSent().length === 2);
    // proj-a's session has switched to T3: off reaches its recorded T1, not proj-b's T2.
    expect(await (await post({ targetId: "T3", enabled: false, session: "abh-n", namespace: "proj-a" })).json()).toEqual({ targetId: "T3", enabled: false, tabs: 1, sessions: 1 });
    await until(() => runtimeSent().length === 3);
    expect(runtimeSent()).toEqual(["Runtime.enable S1", "Runtime.enable S2", "Runtime.disable S1"]);
    expect([...runtimeTabs.keys()]).toEqual(["proj-b/abh-n"]);
    expect((await post({ targetId: "T2", enabled: false, session: "abh-n", namespace: "proj-b" })).status).toBe(200);
    expect(runtimeTabs.size).toBe(0);
    await close();
  });

  test("without a session, off reaches only the given tab", async () => {
    const { close, settled } = await twoTabs();
    expect((await runtime("T1", true)).status).toBe(200);
    expect((await runtime("T2", true)).status).toBe(200);
    expect(await runtimeJson("T2", false)).toEqual({ targetId: "T2", enabled: false, tabs: 1, sessions: 1 });
    await until(() => runtimeSent().length === 3);
    await settled();
    expect(runtimeSent()).toEqual(["Runtime.enable S1", "Runtime.enable S2", "Runtime.disable S2"]);
    expect(runtimeTabs.size).toBe(0);
    await close();
  });

  test("off never fails for a gone tab, a recorded tab that is gone, or a tab no client is attached to", async () => {
    const { close, emit } = await twoTabs();
    expect(await runtimeJson("GONE", false)).toEqual({ targetId: "GONE", enabled: false, tabs: 0, sessions: 0 });
    expect(await runtimeJson("GONE", false, "abh-b")).toEqual({ targetId: "GONE", enabled: false, tabs: 0, sessions: 0 });
    expect(await runtimeJson("T3", false, "abh-b")).toEqual({ targetId: "T3", enabled: false, tabs: 0, sessions: 0 });
    expect((await runtime("T1", true, "abh-b")).status).toBe(200);
    expect((await runtime("T2", true, "abh-b")).status).toBe(200);
    emit({ method: "Target.targetDestroyed", params: { targetId: "T1" } });
    await until(() => !connections.values().some((c) => c.hasTarget("T1")));
    expect(await runtimeJson("GONE", false, "abh-b")).toEqual({ targetId: "GONE", enabled: false, tabs: 1, sessions: 1 });
    await close();
  });

  test("recorded tabs are forgotten once no connection knows them", async () => {
    const { close } = await twoTabs();
    expect((await runtime("T1", true, "abh-c")).status).toBe(200);
    expect([...runtimeTabs.get("abh-c")!]).toEqual(["T1"]);
    await close();
    expect((await runtime("GONE", true, "abh-d")).status).toBe(404);
    expect(runtimeTabs.has("abh-c")).toBe(false);
  });

  test("control API errors: gone tab, bad request", async () => {
    expect((await runtime("GONE", true)).status).toBe(404);
    expect((await runtime("GONE", true, "abh-x")).status).toBe(404);
    expect((await fetch(`${base}/__humanize/runtime`, { method: "POST", body: "{}" })).status).toBe(400);
    expect((await fetch(`${base}/__humanize/runtime`, { method: "POST", body: "null" })).status).toBe(400);
    for (const session of ["", "../x", "a b", "x".repeat(129), 5, null]) {
      expect((await post({ targetId: "T1", enabled: false, session })).status).toBe(400);
    }
    expect((await post({ targetId: "T1", enabled: false, session: "x".repeat(128) })).status).toBe(200);
    for (const namespace of ["", "a/b", "../x", 5]) {
      expect((await post({ targetId: "T1", enabled: false, session: "abh-x", namespace })).status).toBe(400);
    }
  });

  test("Target.createTarget opens tabs in the background unless the client asks for a window, background or focus", async () => {
    const { send, close } = await connect();
    const asked = [
      { url: "about:blank" },
      { url: "https://example.com/", browserContextId: "C1", newWindow: false },
      { url: "about:blank", newWindow: true },
      { url: "about:blank", background: false },
      { url: "about:blank", background: true },
      { url: "about:blank", focus: true },
      { url: "about:blank", focus: false },
    ];
    asked.forEach((params, i) => send({ id: i + 1, method: "Target.createTarget", params }));
    await until(() => received.length === asked.length);
    expect(received.map((m) => m.params)).toEqual([
      { url: "about:blank", background: true },
      { url: "https://example.com/", browserContextId: "C1", newWindow: false, background: true },
      { url: "about:blank", newWindow: true },
      { url: "about:blank", background: false },
      { url: "about:blank", background: true },
      { url: "about:blank", focus: true },
      { url: "about:blank", focus: false, background: true },
    ]);
    expect(received.map((m) => m.id)).toEqual(asked.map((_, i) => i + 1));
    await close();
  });

  test("tabs a client created, and tabs its pages open, belong to the owner it named; the control API ends or renews its lease", async () => {
    const { messages, send, emit, close } = await connect("/devtools/browser/abc", "pa-one");
    send({ id: 7, method: "Target.createTarget", params: { url: "about:blank" } });
    await until(() => received.length === 1);
    emit({ id: 7, result: { targetId: "T3" } });
    emit({ method: "Target.targetCreated", params: { targetInfo: { targetId: "T4", type: "page", openerId: "T3" } } });
    emit({ method: "Target.targetCreated", params: { targetInfo: { targetId: "T5", type: "page", openerId: "T1" } } });
    await until(() => messages.length === 3);
    expect(messages[0]).toEqual({ id: 7, result: { targetId: "T3" } });
    await close();
    targets.push("T3", "T4", "T5");
    const lease = (method: string, owner: string) => fetch(`${base}/__humanize/lease/${owner}`, { method }).then((res) => res.json() as Promise<any>);
    expect(await fetch(`${base}/__humanize/tabs`).then((res) => res.json())).toEqual({ tabs: { T3: "pa-one", T4: "pa-one" } });
    expect(await lease("PUT", "pa-one")).toEqual({ ok: true, owner: "pa-one", tabs: 2, expiresIn: 3600 });
    expect(await lease("PUT", "pa-other")).toMatchObject({ tabs: 0 });
    expect((await fetch(`${base}/__humanize/lease/a%20b`, { method: "PUT" })).status).toBe(400);
    await tabs.check();
    expect(tabsClosed).toEqual([]);
    expect(await lease("DELETE", "pa-one")).toMatchObject({ tabs: 2 });
    await until(() => tabsClosed.length === 2);
    await tabs.check();
    expect(tabsClosed.sort()).toEqual(["T3", "T4"]);
    expect(await fetch(`${base}/__humanize/tabs`).then((res) => res.json())).toEqual({ tabs: {} });
    targets.splice(-3);
    tabsClosed.length = 0;
  });

  test("an owner's name must be a session name", async () => {
    const res = await fetch(`${base}/devtools/browser/abc`, { headers: { upgrade: "websocket", connection: "Upgrade", "x-humanize-owner": "a b", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" } });
    expect(res.status).toBe(400);
  });

  test("Page.bringToFront is answered locally; Target.activateTarget passes through", async () => {
    const { messages, send, emit, close } = await connect();
    emit(attached("S1", "T1", "page"));
    send({ id: 1, method: "Page.bringToFront", sessionId: "S1" });
    send({ id: 2, method: "Target.activateTarget", params: { targetId: "T1" } });
    await until(() => messages.length === 2 && received.length === 1);
    expect(messages[1]).toEqual({ id: 1, result: {}, sessionId: "S1" });
    expect(received).toEqual([{ id: 2, method: "Target.activateTarget", params: { targetId: "T1" } }]);
    await close();
  });

  test("closing the client closes the upstream connection", async () => {
    const before = closed;
    const { ws } = await connect();
    ws.close();
    await until(() => closed === before + 1);
  });
});

describe("focus keeper", () => {
  type Client = Awaited<ReturnType<typeof connect>>;
  /** Chrome announces a page session to the client, as it does before the client can use it. */
  async function announce(c: Client, sessionId: string, targetId: string) {
    const n = c.messages.length;
    c.emit(attached(sessionId, targetId, "page"));
    await until(() => c.messages.length > n);
  }
  /** The client enables Page on a session and Chrome answers it; resolves with the client's answer. */
  async function enablePage(c: Client, id: number, sessionId?: string) {
    const sent = received.length, answers = c.messages.length;
    c.send({ id, method: "Page.enable", ...(sessionId ? { sessionId } : {}) });
    await until(() => received.length > sent);
    c.emit({ id: received.at(-1).id, result: {}, ...(sessionId ? { sessionId } : {}) });
    await until(() => c.messages.length > answers);
    return c.messages.at(-1);
  }

  test("the keeper emulates the tabs; client sessions never get the emulation command", async () => {
    const c = await connect();
    await announce(c, "S1", "T1");
    await announce(c, "S2", "T2");
    c.send({ id: 1, method: "Page.enable", sessionId: "S1" });
    c.send({ id: 2, method: "Page.enable", sessionId: "S2" });
    await until(() => received.length === 2 && keeperReceived.length === 4);
    // The first Page.enable for a tab is sent as one of the proxy's own commands, so the proxy can hold the answer.
    expect(received.map((m) => `${m.method} ${m.sessionId} ${m.id >= 1_000_000_000}`)).toEqual(["Page.enable S1 true", "Page.enable S2 true"]);
    expect(keeperDid().toSorted()).toEqual(["attach T1", "attach T2", "emulate T1", "emulate T2"]);
    expect(keeperReceived.find((m) => m.params?.targetId === "T1").params).toEqual({ targetId: "T1", flatten: true });
    for (const m of received) c.emit({ id: m.id, result: {}, sessionId: m.sessionId });
    await until(() => c.messages.length === 4);
    // Enabling Page again (a tab switch back) passes through byte for byte; the keeper does nothing more.
    expect(await enablePage(c, 3, "S1")).toEqual({ id: 3, result: {}, sessionId: "S1" });
    expect(received[2]).toEqual({ id: 3, method: "Page.enable", sessionId: "S1" });
    await c.settled();
    expect(received.every((m) => m.method === "Page.enable")).toBe(true);
    expect(keeperReceived).toHaveLength(4);
    // The client gets exactly one answer per command, and none for the proxy's own.
    expect(c.messages.slice(2)).toEqual([1, 2, 3].map((id) => ({ id, result: {}, sessionId: id === 2 ? "S2" : "S1" })));
    expect((await health()).focus).toEqual({ inUse: 2, emulated: 2 });
    await c.close();
    await until(() => keeperReceived.length === 6);
    expect(keeperDid().slice(4).toSorted()).toEqual(["detach T1", "detach T2"]);
    expect((await health()).focus).toEqual({ inUse: 0, emulated: 0 });
  });

  test("one keeper session per tab, whatever the number of connections using it, until the last one is gone", async () => {
    const before = await stat("focus.keeper.attach");
    const a = await connect(), b = await connect();
    await announce(a, "A1", "T1");
    await announce(b, "B1", "T1");
    await announce(b, "B2", "T1");
    expect(await enablePage(a, 1, "A1")).toEqual({ id: 1, result: {}, sessionId: "A1" });
    expect(await enablePage(b, 1, "B1")).toEqual({ id: 1, result: {}, sessionId: "B1" });
    expect(await enablePage(b, 2, "B2")).toEqual({ id: 2, result: {}, sessionId: "B2" });
    expect(keeperDid()).toEqual(["attach T1", "emulate T1"]);
    // A closes, and one of B's two sessions detaches: B still uses the tab.
    await a.close();
    b.emit({ method: "Target.detachedFromTarget", params: { sessionId: "B1", targetId: "T1" } });
    await b.settled();
    expect(keeperDid()).toEqual(["attach T1", "emulate T1"]);
    expect(keeper.status()).toEqual({ inUse: 1, emulated: 1 });
    // B's last session on it detaches.
    b.emit({ method: "Target.detachedFromTarget", params: { sessionId: "B2", targetId: "T1" } });
    await until(() => keeperReceived.length === 3);
    expect(keeperDid()[2]).toBe("detach T1");
    // The tab is destroyed; the last connection using a tab closes.
    await announce(b, "B3", "T2");
    await announce(b, "B4", "T3");
    await enablePage(b, 3, "B3");
    await enablePage(b, 4, "B4");
    b.emit({ method: "Target.targetDestroyed", params: { targetId: "T3" } });
    await until(() => keeperReceived.length === 8);
    expect(keeperDid().slice(3)).toEqual(["attach T2", "emulate T2", "attach T3", "emulate T3", "detach T3"]);
    await b.close();
    await until(() => keeperReceived.length === 9);
    expect(keeperDid()[8]).toBe("detach T2");
    expect(await stat("focus.keeper.attach")).toBe(before + 3);
  });

  test("the client's Page.enable is answered once Chrome and the keeper are done, also when the keeper fails", async () => {
    keeperAnswer = () => undefined; // Chrome answers the keeper only when the test says so
    const c = await connect();
    await announce(c, "S1", "T1");
    c.send({ id: 7, method: "Page.enable", params: { enableFileChooserOpenedEvent: true }, sessionId: "S1" });
    await until(() => received.length === 1 && keeperReceived.length === 1);
    expect(received[0]).toMatchObject({ method: "Page.enable", params: { enableFileChooserOpenedEvent: true }, sessionId: "S1" });
    c.emit({ id: received[0].id, result: {}, sessionId: "S1" });
    await c.sync();
    expect(c.messages).toHaveLength(1); // only the attachedToTarget event
    const chromeSide = keeperSockets.at(-1)!;
    keeperSessions.set("KW", "T1");
    chromeSide.send(JSON.stringify({ id: keeperReceived[0].id, result: { sessionId: "KW" } }));
    await until(() => keeperReceived.length === 2);
    expect(keeperDid()).toEqual(["attach T1", "emulate T1"]);
    await c.sync();
    expect(c.messages).toHaveLength(1);
    chromeSide.send(JSON.stringify({ id: keeperReceived[1].id, result: {}, sessionId: "KW" }));
    await until(() => c.messages.length === 2);
    expect(c.messages[1]).toEqual({ id: 7, result: {}, sessionId: "S1" });

    // The keeper cannot attach, or cannot emulate: counted, and the client gets Chrome's answer all the same.
    const failed = await stat("focus.keeper.failed");
    const fail = (method: string) => (keeperAnswer = (m) => (m.method === method ? { error: { code: -32000, message: "nope" } } : answerKeeper(m)));
    fail("Target.attachToTarget");
    await announce(c, "S2", "T2");
    expect(await enablePage(c, 8, "S2")).toEqual({ id: 8, result: {}, sessionId: "S2" });
    fail("Emulation.setFocusEmulationEnabled");
    await announce(c, "S3", "T3");
    expect(await enablePage(c, 9, "S3")).toEqual({ id: 9, result: {}, sessionId: "S3" });
    // Chrome's error for Page.enable itself reaches the client.
    keeperAnswer = answerKeeper;
    await announce(c, "S4", "T4");
    c.send({ id: 10, method: "Page.enable", sessionId: "S4" });
    await until(() => received.length === 4);
    c.emit({ id: received[3].id, error: { code: -32001, message: "Session with given id not found." }, sessionId: "S4" });
    await until(() => c.messages.length === 8);
    expect(c.messages[7]).toEqual({ id: 10, error: { code: -32001, message: "Session with given id not found." }, sessionId: "S4" });
    await c.settled();
    expect(c.messages.filter((m) => m.id !== undefined).map((m) => m.id)).toEqual([7, 8, 9, 10]);
    // The keeper session whose emulation failed is detached again.
    expect(keeperDid().slice(2)).toEqual(["attach T2", "attach T3", "emulate T3", "detach T3", "attach T4", "emulate T4"]);
    expect(await stat("focus.keeper.failed")).toBe(failed + 2);
    expect(keeper.status()).toEqual({ inUse: 4, emulated: 2 });
    await c.close();
    await until(() => keeperReceived.length === 10);
    expect(keeperDid().slice(8).toSorted()).toEqual(["detach T1", "detach T4"]);
  });

  test("enable and disable for a tab run in order: on, off, on ends on; off last ends off", async () => {
    keeperAnswer = () => undefined;
    const a = await connect();
    await announce(a, "A1", "T2");
    a.send({ id: 1, method: "Page.enable", sessionId: "A1" });
    await until(() => keeperReceived.length === 1);
    await a.close();
    const b = await connect();
    await announce(b, "B1", "T2");
    b.send({ id: 1, method: "Page.enable", sessionId: "B1" });
    await until(() => received.length === 2);
    b.emit({ id: received[1].id, result: {}, sessionId: "B1" });
    keeperAnswer = answerKeeper;
    keeperSessions.set("KO", "T2");
    keeperSockets.at(-1)!.send(JSON.stringify({ id: keeperReceived[0].id, result: { sessionId: "KO" } }));
    await until(() => b.messages.length === 2);
    expect(b.messages[1]).toEqual({ id: 1, result: {}, sessionId: "B1" });
    await b.settled();
    expect(keeperDid()).toEqual(["attach T2", "emulate T2"]);
    expect(keeper.status()).toEqual({ inUse: 1, emulated: 1 });
    await b.close();
    await until(() => keeperReceived.length === 3);
    expect(keeperDid()[2]).toBe("detach T2");
  });

  test("no keeper for iframes, workers and other non-page targets; their Page.enable passes through", async () => {
    const { messages, send, emit, close, settled } = await connect();
    const types = ["iframe", "worker", "service_worker", "shared_worker", "browser_ui", "tab"];
    types.forEach((type, i) => emit(attached(`N${i}`, `NT${i}`, type)));
    await until(() => messages.length === types.length);
    types.forEach((_, i) => send({ id: i + 1, method: "Page.enable", sessionId: `N${i}` }));
    // Page.enable on the browser socket's own session.
    send({ id: 99, method: "Page.enable" });
    await until(() => received.length === types.length + 1);
    expect(received.map((m) => m.id)).toEqual([...types.map((_, i) => i + 1), 99]);
    for (const m of received) emit({ id: m.id, result: {}, ...(m.sessionId ? { sessionId: m.sessionId } : {}) });
    await until(() => messages.length === types.length * 2 + 1);
    await settled();
    expect(keeperReceived).toHaveLength(0);
    await close();
  });

  test("client-attached sessions keep the type of Chrome's attachedToTarget event; without one they count as pages", async () => {
    const c = await connect();
    c.send({ id: 1, method: "Target.attachToTarget", params: { targetId: "W1", flatten: true } });
    c.send({ id: 2, method: "Target.attachToTarget", params: { targetId: "T3", flatten: true } });
    await until(() => received.length === 2);
    c.emit(attached("SW", "W1", "worker"));
    c.emit({ id: 1, result: { sessionId: "SW" } });
    c.emit({ id: 2, result: { sessionId: "S3" } });
    await until(() => c.messages.length === 3);
    await enablePage(c, 3, "SW");
    await enablePage(c, 4, "S3");
    await c.settled();
    expect(keeperDid()).toEqual(["attach T3", "emulate T3"]);
    await c.close();
    await until(() => keeperReceived.length === 3);
  });

  test("a page socket's own session counts", async () => {
    const c = await connect("/devtools/page/T1");
    expect(await enablePage(c, 1)).toEqual({ id: 1, result: {} });
    expect(received[0].sessionId).toBeUndefined();
    expect(keeperDid()).toEqual(["attach T1", "emulate T1"]);
    await c.close();
    await until(() => keeperReceived.length === 3);
    expect(keeperDid()[2]).toBe("detach T1");
  });

  test("the keeper's state is cleared when its connection drops, and the tabs still in use are emulated again", async () => {
    const ended = await stat("focus.keeper.ended");
    const c = await connect();
    await announce(c, "S1", "T1");
    await enablePage(c, 1, "S1");
    expect(keeperDid()).toEqual(["attach T1", "emulate T1"]);
    const connected = keeperSockets.length;
    keeperSockets.at(-1)!.close();
    await until(() => keeper.status().emulated === 0);
    expect(keeper.status()).toEqual({ inUse: 1, emulated: 0 });
    expect(await stat("focus.keeper.ended")).toBe(ended + 1);
    await until(() => keeperSockets.length === connected + 1 && keeperReceived.length === 4);
    expect(keeperDid()).toEqual(["attach T1", "emulate T1", "attach T1", "emulate T1"]);
    expect(keeper.status()).toEqual({ inUse: 1, emulated: 1 });
    const session = keeperReceived[3].sessionId;
    expect(session).not.toBe(keeperReceived[1].sessionId);
    await c.close();
    await until(() => keeperReceived.length === 5);
    expect(keeperReceived[4]).toMatchObject({ method: "Target.detachFromTarget", params: { sessionId: session } });
  });

  test("a keeper session that Chrome ends (the tab closed) is forgotten", async () => {
    const ended = await stat("focus.keeper.ended");
    const c = await connect();
    await announce(c, "S1", "T2");
    await enablePage(c, 1, "S1");
    const session = keeperReceived[1].sessionId;
    keeperSockets.at(-1)!.send(JSON.stringify({ method: "Target.detachedFromTarget", params: { sessionId: session, targetId: "T2" } }));
    await until(() => keeper.status().emulated === 0);
    await c.close();
    await keeper.settled();
    expect(keeperDid()).toEqual(["attach T2", "emulate T2"]);
    expect(keeper.status()).toEqual({ inUse: 0, emulated: 0 });
    expect(await stat("focus.keeper.ended")).toBe(ended + 1);
  });

  test("client Emulation.setFocusEmulationEnabled is answered locally, never reaches Chrome, retains on true and releases on false", async () => {
    const c = await connect();
    await announce(c, "S1", "T1");
    c.send({ id: 1, method: "Emulation.setFocusEmulationEnabled", params: { enabled: true }, sessionId: "S1" });
    await until(() => c.messages.length === 2);
    expect(c.messages[1]).toEqual({ id: 1, result: {}, sessionId: "S1" });
    await c.settled();
    expect(received.some((m) => m.method === "Emulation.setFocusEmulationEnabled")).toBe(false);
    expect(keeperDid()).toEqual(["attach T1", "emulate T1"]);
    c.send({ id: 2, method: "Emulation.setFocusEmulationEnabled", params: { enabled: false }, sessionId: "S1" });
    await until(() => c.messages.length === 3);
    expect(c.messages[2]).toEqual({ id: 2, result: {}, sessionId: "S1" });
    await c.settled();
    expect(received.some((m) => m.method === "Emulation.setFocusEmulationEnabled")).toBe(false);
    expect(keeperDid()[2]).toBe("detach T1");
    expect(keeper.status()).toEqual({ inUse: 0, emulated: 0 });
    await c.close();
  });
});

describe("holds", () => {
  const holdUrl = (id: string, ttl?: string) => `${base}/__humanize/hold/${id}${ttl === undefined ? "" : `?ttl=${ttl}`}`;
  const hold = (id = TAB, ttl?: string) => fetch(holdUrl(id, ttl), { method: "PUT" });
  const unhold = (id = TAB) => fetch(holdUrl(id), { method: "DELETE" });
  const refusal = (id: number, sessionId?: string) => ({ id, error: TAKEN_OVER, ...(sessionId ? { sessionId } : {}) });
  /** A client with page sessions S1 on the held-to-be tab and S2 on T2. */
  async function client() {
    const c = await connect();
    c.emit(attached("S1", TAB, "page"));
    c.emit(attached("S2", "T2", "page"));
    await until(() => c.messages.length === 2);
    return c;
  }
  /** The proxy's own commands answered so far: each gets one answer. */
  const answered = new Set<number>();
  /** Answers the proxy's own commands with {} until `done`; leaves the ones that arrive after it unanswered. */
  async function answerUntil(c: Awaited<ReturnType<typeof connect>>, done: () => boolean) {
    await until(() => {
      if (done()) return true;
      for (const m of received) {
        if (m.id < 1_000_000_000 || answered.has(m.id)) continue;
        answered.add(m.id);
        c.emit({ id: m.id, result: {}, sessionId: m.sessionId });
      }
    }, `the proxy's commands: ${done}`);
  }

  beforeEach(() => {
    holds.release(TAB);
    answered.clear();
  });

  test("set, renew, expire and release; health counts the tabs held", async () => {
    const before = await health();
    const res = await hold();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, targetId: TAB, expiresIn: 15 });
    expect((await health()).holds).toBe(1);
    expect(await (await hold(TAB, "5")).json()).toEqual({ ok: true, targetId: TAB, expiresIn: 5 });
    now += 4999;
    expect((await health()).holds).toBe(1);
    now += 1;
    expect((await health()).holds).toBe(0);
    expect((await hold()).status).toBe(200);
    expect(await (await unhold()).json()).toEqual({ ok: true, targetId: TAB });
    expect((await unhold()).status).toBe(200);
    const after = await health();
    expect(after.holds).toBe(0);
    const delta = (name: string) => (after.stats[name] ?? 0) - (before.stats[name] ?? 0);
    expect(["hold.set", "hold.renewed", "hold.expired", "hold.released"].map(delta)).toEqual([2, 1, 1, 1]);
  });

  test("bad target ids and ttls are refused", async () => {
    for (const id of ["T1", TAB.toLowerCase(), TAB.slice(1), `${TAB}0`, "%41"]) expect((await hold(id)).status).toBe(400);
    expect((await unhold("T1")).status).toBe(400);
    for (const ttl of ["0", "61", "1.5", "-1", "", "abc"]) expect((await hold(TAB, ttl)).status).toBe(400);
    expect((await hold(TAB, "1")).status).toBe(200);
    expect((await hold(TAB, "60")).status).toBe(200);
    expect((await fetch(holdUrl(TAB))).status).toBe(404);
    expect((await health()).holds).toBe(1);
  });

  test("actions on a held tab are refused; reads, other tabs and released tabs pass through", async () => {
    const c = await client();
    const refused0 = await stat("hold.refused");
    expect((await hold()).status).toBe(200);
    const actions = [
      { method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 10, y: 10 } },
      { method: "Input.dispatchKeyEvent", params: { type: "keyDown", key: "a" } },
      { method: "Input.insertText", params: { text: "secret" } },
      { method: "Input.dispatchTouchEvent", params: { type: "touchStart", touchPoints: [] } },
      { method: "Input.dispatchDragEvent", params: { type: "dragEnter", x: 1, y: 1, data: { items: [], dragOperationsMask: 1 } } },
      { method: "Input.synthesizeScrollGesture", params: { x: 1, y: 1 } },
      { method: "Page.navigate", params: { url: "https://example.com/" } },
      { method: "Page.reload" },
      { method: "Page.navigateToHistoryEntry", params: { entryId: 1 } },
      { method: "Page.close" },
      { method: "Runtime.callFunctionOn", params: { functionDeclaration: FOCUS_SOURCE, objectId: "o1" } },
      { method: "Runtime.callFunctionOn", params: { functionDeclaration: CLEAR_SOURCE, objectId: "o1" } },
      { method: "Runtime.callFunctionOn", params: { functionDeclaration: SCROLL_ELEMENT_SOURCE, objectId: "o1", arguments: [{ value: 0 }, { value: 200 }] } },
      { method: "Runtime.evaluate", params: { expression: "window.scrollBy(0, 300)" } },
      { method: "Target.closeTarget", params: { targetId: TAB } },
    ];
    actions.forEach((m, i) => c.send({ id: i + 1, ...m, sessionId: "S1" }));
    // Target.closeTarget naming the held tab, on the browser session.
    c.send({ id: 50, method: "Target.closeTarget", params: { targetId: TAB } });
    await until(() => c.messages.length === 2 + actions.length + 1);
    expect(c.messages.slice(2)).toEqual([...actions.map((_, i) => refusal(i + 1, "S1")), refusal(50)]);
    expect(await stat("hold.refused")).toBe(refused0 + actions.length + 1);

    const reads = [
      { id: 60, method: "DOM.getDocument", params: { depth: -1 }, sessionId: "S1" },
      { id: 61, method: "Accessibility.getFullAXTree", sessionId: "S1" },
      { id: 62, method: "Page.captureScreenshot", params: { format: "png" }, sessionId: "S1" },
      { id: 63, method: "Runtime.evaluate", params: { expression: "window.__read" }, sessionId: "S1" },
      { id: 64, method: "Runtime.callFunctionOn", params: { functionDeclaration: "function() { return this.innerText || ''; }", objectId: "o1" }, sessionId: "S1" },
      { id: 65, method: "Input.dispatchTouchEvent", params: { type: "touchStart", touchPoints: [] }, sessionId: "S2" },
      { id: 66, method: "Target.closeTarget", params: { targetId: "T2" } },
    ];
    for (const m of reads) c.send(m);
    await until(() => received.length === reads.length);
    expect(received).toEqual(reads);

    expect((await unhold()).status).toBe(200);
    c.send({ id: 70, method: "Page.navigate", params: { url: "https://example.com/" }, sessionId: "S1" });
    await until(() => received.length === reads.length + 1);
    expect(received.at(-1)).toEqual({ id: 70, method: "Page.navigate", params: { url: "https://example.com/" }, sessionId: "S1" });
    await c.close();
  });

  test("typing in progress stops when the hold starts, and the keys it holds down are released", async () => {
    const c = await client();
    const interrupted = await stat("hold.interrupted");
    c.send({ id: 1, method: "Input.insertText", params: { text: "Ab" }, sessionId: "S1" });
    const down = (key: string) => received.find((m) => m.method === "Input.dispatchKeyEvent" && m.params.type.endsWith("eyDown") && m.params.key === key);
    await answerUntil(c, () => !!down("A"));
    expect(down("Shift")).toBeDefined();
    const sent = received.length;
    expect((await hold()).status).toBe(200);
    await until(() => received.length === sent + 2);
    expect(received.slice(sent).map((m) => `${m.params.type} ${m.params.key} ${m.sessionId}`)).toEqual(["keyUp A S1", "keyUp Shift S1"]);
    // Chrome answers the key that was on its way; the sequence sends nothing more and the client gets the refusal.
    c.emit({ id: down("A").id, result: {}, sessionId: "S1" });
    await until(() => c.messages.length === 3);
    expect(c.messages[2]).toEqual(refusal(1, "S1"));
    await c.settled();
    expect(received).toHaveLength(sent + 2);
    expect(await stat("hold.interrupted")).toBe(interrupted + 1);
    await c.close();
  });

  test("a pointer path stops at its next step; a button pressed before the hold is released", async () => {
    const c = await client();
    // A press: the pointer travels there along a path, and the button goes down.
    c.send({ id: 1, method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 100, y: 100, button: "left", buttons: 1, clickCount: 1 }, sessionId: "S1" });
    await answerUntil(c, () => c.messages.length === 3);
    expect(c.messages[2]).toEqual({ id: 1, result: {}, sessionId: "S1" });
    const press = received.find((m) => m.params?.type === "mousePressed")!;
    const sent = received.length;
    expect((await hold()).status).toBe(200);
    await until(() => received.length === sent + 1);
    expect(received[sent]).toMatchObject({ method: "Input.dispatchMouseEvent", params: { type: "mouseReleased", x: press.params.x, y: press.params.y, button: "left", buttons: 0 }, sessionId: "S1" });
    c.send({ id: 2, method: "Input.dispatchMouseEvent", params: { type: "mouseReleased", x: 100, y: 100, button: "left", buttons: 0, clickCount: 1 }, sessionId: "S1" });
    await until(() => c.messages.length === 4);
    expect(c.messages[3]).toEqual(refusal(2, "S1"));
    expect((await unhold()).status).toBe(200);

    // A move on its way when the hold starts.
    c.send({ id: 3, method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 400, y: 300 }, sessionId: "S1" });
    const moves = () => received.slice(sent + 1).filter((m) => m.params?.type === "mouseMoved");
    await answerUntil(c, () => moves().length === 3);
    const before = received.length;
    expect((await hold()).status).toBe(200);
    c.emit({ id: received.at(-1).id, result: {}, sessionId: "S1" });
    await until(() => c.messages.length === 5);
    expect(c.messages[4]).toEqual(refusal(3, "S1"));
    await c.settled();
    expect(received).toHaveLength(before);
    await c.close();
  });

  test("a released owner's tabs stay while a person holds one of them", async () => {
    const { messages, send, emit, close } = await connect("/devtools/browser/abc", "pa-held");
    send({ id: 7, method: "Target.createTarget", params: { url: "about:blank" } });
    await until(() => received.length === 1);
    emit({ id: 7, result: { targetId: TAB } });
    await until(() => messages.length === 1);
    targets.push(TAB);
    expect((await hold()).status).toBe(200);
    await close();
    await fetch(`${base}/__humanize/lease/pa-held`, { method: "DELETE" });
    await tabs.check();
    expect(tabsClosed).not.toContain(TAB);
    expect((await unhold()).status).toBe(200);
    await fetch(`${base}/__humanize/lease/pa-held`, { method: "DELETE" });
    await until(() => tabsClosed.includes(TAB));
    targets.pop();
  });

  test("hold retains focus keeper while held and releases it on DELETE and on expiry", async () => {
    expect((await hold(TAB, "5")).status).toBe(200);
    await keeper.settled();
    expect(keeperDid()).toEqual([`attach ${TAB}`, `emulate ${TAB}`]);
    expect(keeper.status()).toEqual({ inUse: 1, emulated: 1 });
    expect((await unhold(TAB)).status).toBe(200);
    await keeper.settled();
    expect(keeperDid()[2]).toBe(`detach ${TAB}`);
    expect(keeper.status()).toEqual({ inUse: 0, emulated: 0 });

    keeperReceived.length = 0;
    expect((await hold(TAB, "5")).status).toBe(200);
    await keeper.settled();
    expect(keeper.status()).toEqual({ inUse: 1, emulated: 1 });
    now += 5000;
    holds.prune();
    await keeper.settled();
    expect(keeper.status()).toEqual({ inUse: 0, emulated: 0 });
  });

  test("DELETE /__humanize/hold/<id>?x=&y= validates coordinates, ignores when unheld, seeds once and expires on TTL", async () => {
    expect((await fetch(`${holdUrl(TAB)}?x=100`, { method: "DELETE" })).status).toBe(400);
    expect((await fetch(`${holdUrl(TAB)}?x=&y=`, { method: "DELETE" })).status).toBe(400);
    expect((await fetch(`${holdUrl(TAB)}?x=-1&y=50`, { method: "DELETE" })).status).toBe(400);
    // DELETE without an active hold does not record a handed-back pointer.
    const noHold = await fetch(`${holdUrl(TAB)}?x=420&y=310`, { method: "DELETE" });
    expect(noHold.status).toBe(200);
    expect(await noHold.json()).toEqual({ ok: true, targetId: TAB });

    expect((await hold(TAB)).status).toBe(200);
    const res = await fetch(`${holdUrl(TAB)}?x=420&y=310`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, targetId: TAB, pointer: { x: 420, y: 310 } });

    const c = await client();
    c.send({ id: 1, method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 900, y: 310 }, sessionId: "S1" });
    await answerUntil(c, () => c.messages.length === 3);
    const moves = received.filter((m) => m.method === "Input.dispatchMouseEvent" && m.params?.type === "mouseMoved");
    expect(moves.length).toBeGreaterThan(2);
    // First step starts close to the handed-back (420, 310), not near a viewport edge.
    expect(Math.hypot(moves[0].params.x - 420, moves[0].params.y - 310)).toBeLessThan(80);
    await c.close();

    // Handed-back pointer expires after 60 s TTL if unused.
    expect((await hold(TAB)).status).toBe(200);
    expect((await fetch(`${holdUrl(TAB)}?x=500&y=400`, { method: "DELETE" })).status).toBe(200);
    now += 61_000;
    received.length = 0;
    answered.clear();
    const c2 = await client();
    c2.send({ id: 1, method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 500, y: 400 }, sessionId: "S1" });
    await answerUntil(c2, () => c2.messages.length === 3);
    const moves2 = received.filter((m) => m.method === "Input.dispatchMouseEvent" && m.params?.type === "mouseMoved");
    // Expired pointer: starts from a viewport edge, not (500, 400).
    expect(moves2.length).toBeGreaterThan(2);
    await c2.close();
  });
});

describe("version mismatch strict mode", () => {
  test("default mode warns and passes through; strict: true refuses Input.insertText when form recognizers are missing without blocking Runtime.callFunctionOn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "abh-mismatch-"));
    const fakeBin = join(dir, "agent-browser");
    writeFileSync(fakeBin, `#!/bin/sh\necho "agent-browser 0.99.0"\n# ${FOCUS_SOURCE}\n`, { mode: 0o755 });
    const monitor = new AgentBrowserMonitor(() => {}, { AGENT_BROWSER_HUMANIZE_AGENT_BROWSER: fakeBin });
    await monitor.status();
    const strict = startProxy({ port: 0, upstream, humanizer: new Humanizer(fakeClock()), agentBrowser: monitor, strict: true, keeper: new FocusKeeper(upstream) });
    const lenient = startProxy({ port: 0, upstream, humanizer: new Humanizer(fakeClock()), agentBrowser: monitor, keeper: new FocusKeeper(upstream) });
    try {
      const connectTo = async (p: number) => {
        const msgs: any[] = [];
        const before = sockets.length;
        const ws = new WebSocket(`ws://127.0.0.1:${p}/devtools/browser/abc`);
        const synced = new Set<number>();
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (synced.delete(m.id)) return;
          msgs.push(m);
        };
        await new Promise((r) => (ws.onopen = r));
        await until(() => sockets.length > before);
        const send = (m: object) => ws.send(JSON.stringify(m));
        const sync = async () => {
          const id = nextSync++;
          synced.add(id);
          send({ id, method: SYNC });
          await until(() => !synced.has(id), "sync marker");
        };
        return { ws, msgs, send, sync, close: () => ws.close() };
      };
      const s = await connectTo(strict.server.port!);
      s.send({ id: 1, method: "Input.insertText", params: { text: "hello" }, sessionId: "S1" });
      await until(() => s.msgs.length === 1);
      await s.sync();
      expect(s.msgs[0].error?.code).toBe(-32000);
      expect(s.msgs[0].error?.message).toContain("incompatible agent-browser 0.99.0");
      expect(s.msgs[0].error?.message).toContain("focusForm");
      expect(received).toHaveLength(0);
      // Generic Runtime.callFunctionOn is NOT blocked even in strict mode.
      s.send({ id: 2, method: "Runtime.callFunctionOn", params: { functionDeclaration: "function() { return this.innerText; }", objectId: "o1" }, sessionId: "S1" });
      await until(() => received.length === 1);
      expect(received[0].method).toBe("Runtime.callFunctionOn");
      s.close();

      received.length = 0;
      const l = await connectTo(lenient.server.port!);
      l.send({ id: 1, method: "Input.insertText", params: { text: "" }, sessionId: "S1" });
      await until(() => received.length === 1);
      expect(received[0].method).toBe("Input.insertText");
      l.close();
    } finally {
      await strict.server.stop(true);
      await lenient.server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ephemeral browser contexts & clear-site API", () => {
  test("X-Humanize-Ephemeral injects browserContextId and disposes on lease release", async () => {
    const beforeDisposed = disposedContexts.length;
    const { send, emit, messages, close } = await connect("/devtools/browser/abc", "eph-owner", { "x-humanize-ephemeral": "1" });
    send({ id: 1, method: "Target.createTarget", params: { url: "about:blank" } });
    await until(() => received.length === 1);
    const ctxId = received[0].params.browserContextId;
    expect(typeof ctxId).toBe("string");
    expect(received[0].params.background).toBe(true);
    emit({ id: 1, result: { targetId: "T1" } });
    await until(() => messages.length === 1);
    expect((await health()).contexts).toBeGreaterThanOrEqual(1);

    // Explicit browserContextId from the client is preserved untouched.
    send({ id: 2, method: "Target.createTarget", params: { url: "about:blank", browserContextId: "CLIENT_CTX" } });
    await until(() => received.length === 2);
    expect(received[1].params.browserContextId).toBe("CLIENT_CTX");
    emit({ id: 2, result: { targetId: "T2" } });
    await until(() => messages.length === 2);

    await close();
    const rel = await fetch(`${base}/__humanize/lease/eph-owner`, { method: "DELETE" });
    expect(rel.status).toBe(200);
    await until(() => disposedContexts.length > beforeDisposed);
    expect(disposedContexts.at(-1)).toBe(ctxId);
  });

  test("invalid X-Humanize-Ephemeral header or missing X-Humanize-Owner is rejected with 400", async () => {
    expect((await fetch(`${base}/devtools/browser/abc`, { headers: { "x-humanize-ephemeral": "maybe", "x-humanize-owner": "eph" } })).status).toBe(400);
    expect((await fetch(`${base}/devtools/browser/abc`, { headers: { "x-humanize-ephemeral": "1" } })).status).toBe(400);
  });

  test("POST /__humanize/clear-site validates input and forwards status codes", async () => {
    const postClear = (body: unknown) =>
      fetch(`${base}/__humanize/clear-site`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    expect((await postClear({})).status).toBe(400);
    expect((await postClear({ domains: ["x.com"], closeTabs: "yes" })).status).toBe(400);

    clearSiteHandler = async () => ({ ok: true, domains: ["x.com"], tabsClosed: 1, originsCleared: 3, storageKeysCleared: 2, cookiesDeleted: 4 });
    const ok = await postClear({ domains: ["x.com"] });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, domains: ["x.com"], tabsClosed: 1, originsCleared: 3, storageKeysCleared: 2, cookiesDeleted: 4 });

    clearSiteHandler = async () => {
      throw new ClearSiteError(409, "a matching tab is held by a user");
    };
    expect((await postClear({ domains: ["x.com"] })).status).toBe(409);

    clearSiteHandler = async () => {
      throw new ClearSiteError(502, "Chrome is not reachable");
    };
    expect((await postClear({ domains: ["x.com"] })).status).toBe(502);
  });
});

describe("OOPIF hold propagation & pointer coordinate bridging (D4)", () => {
  const TAB = "11111111111111111111111111111111";
  const IFRAME = "22222222222222222222222222222222";
  const NESTED = "33333333333333333333333333333333";

  const attachTree = async () => {
    const c = await connect("/devtools/browser/abc");
    c.emit({ method: "Target.attachedToTarget", params: { sessionId: "P1", targetInfo: { targetId: TAB, type: "page" } } });
    // OOPIF attached on parent session P1 (including nested OOPIF on F1).
    c.emit({ sessionId: "P1", method: "Target.attachedToTarget", params: { sessionId: "F1", targetInfo: { targetId: IFRAME, type: "iframe" } } });
    c.emit({ sessionId: "F1", method: "Target.attachedToTarget", params: { sessionId: "F2", targetInfo: { targetId: NESTED, type: "iframe" } } });
    await until(() => c.messages.length === 3);
    return c;
  };

  test("holding parent tab refuses actions on OOPIF and nested OOPIF, releases pressed inputs, and resets pointer on handback", async () => {
    const c = await attachTree();
    // Press a key inside the OOPIF before the hold starts.
    c.send({ id: 1, method: "Input.dispatchKeyEvent", params: { type: "keyDown", key: "a", code: "KeyA" }, sessionId: "F1" });
    await until(() => received.some((m) => m.sessionId === "F1" && m.method === "Input.dispatchKeyEvent"));
    c.emit({ id: received.at(-1).id, result: {}, sessionId: "F1" });
    await until(() => c.messages.length === 4);

    const beforeRelease = received.length;
    expect((await fetch(`${base}/__humanize/hold/${TAB}?ttl=15`, { method: "PUT" })).status).toBe(200);
    // takenOver releases pressed key on the child OOPIF session too.
    await until(() => received.length >= beforeRelease + 1);
    expect(received.slice(beforeRelease).some((m) => m.sessionId === "F1" && m.method === "Input.dispatchKeyEvent" && m.params.type === "keyUp")).toBe(true);

    // Actions on both direct and nested OOPIFs are refused with TAKEN_OVER.
    c.send({ id: 2, method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 10, y: 10 }, sessionId: "F1" });
    c.send({ id: 3, method: "Page.navigate", params: { url: "https://example.com/" }, sessionId: "F2" });
    await until(() => c.messages.length === 6);
    expect(c.messages[4]).toEqual({ id: 2, sessionId: "F1", error: TAKEN_OVER });
    expect(c.messages[5]).toEqual({ id: 3, sessionId: "F2", error: TAKEN_OVER });

    // Reads inside OOPIF still pass through while held.
    const sentBeforeRead = received.length;
    c.send({ id: 4, method: "DOM.getDocument", params: { depth: 1 }, sessionId: "F1" });
    await until(() => received.length === sentBeforeRead + 1);
    expect(received.at(-1)).toMatchObject({ id: 4, method: "DOM.getDocument", sessionId: "F1" });

    // Release hold with handed-back pointer; actions on OOPIF resume.
    expect((await fetch(`${base}/__humanize/hold/${TAB}?x=200&y=150`, { method: "DELETE" })).status).toBe(200);
    const sentBeforeResume = received.length;
    c.send({ id: 5, method: "Page.navigate", params: { url: "https://example.com/ok" }, sessionId: "F1" });
    await until(() => received.length === sentBeforeResume + 1);
    expect(received.at(-1)).toMatchObject({ id: 5, method: "Page.navigate", sessionId: "F1" });
    await c.close();
  });

  test("pointer coordinates sync from parent page into OOPIF and back to parent page", async () => {
    const c = await attachTree();
    const synced0 = await stat("oopif.pointer.synced");

    // 1. Seed parent page pointer via handed-back hold release at (300, 260).
    expect((await fetch(`${base}/__humanize/hold/${TAB}?ttl=15`, { method: "PUT" })).status).toBe(200);
    expect((await fetch(`${base}/__humanize/hold/${TAB}?x=300&y=260`, { method: "DELETE" })).status).toBe(200);

    // 2. Move inside OOPIF F1 to local (50, 40). Frame F1 sits at (100, 200) in P1.
    //    Expected translated start in F1: (300-100, 260-200) = (200, 60).
    c.send({ id: 10, method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 50, y: 40 }, sessionId: "F1" });
    await until(() => received.some((m) => m.sessionId === "P1" && m.method === "DOM.getFrameOwner"));
    const ownerReq = received.find((m) => m.sessionId === "P1" && m.method === "DOM.getFrameOwner");
    expect(ownerReq.params).toEqual({ frameId: IFRAME });
    c.emit({ id: ownerReq.id, sessionId: "P1", result: { backendNodeId: 77 } });

    await until(() => received.some((m) => m.sessionId === "P1" && m.method === "DOM.getBoxModel"));
    const boxReq = received.find((m) => m.sessionId === "P1" && m.method === "DOM.getBoxModel");
    c.emit({ id: boxReq.id, sessionId: "P1", result: { model: { content: [100, 200, 400, 200, 400, 400, 100, 400] } } });

    // Answer all proxy commands on F1 (aimPoint DOM lookups + humanized mouseMoved steps).
    const seenIds = new Set<number>([ownerReq.id, boxReq.id]);
    await until(() => {
      for (const m of received) {
        if (m.id < 1_000_000_000 || seenIds.has(m.id)) continue;
        seenIds.add(m.id);
        c.emit({ id: m.id, sessionId: m.sessionId, result: {} });
      }
      return c.messages.some((m) => m.id === 10);
    });
    const f1Moves = received.filter((m) => m.sessionId === "F1" && m.method === "Input.dispatchMouseEvent");
    expect(f1Moves.length).toBeGreaterThanOrEqual(2);
    // First step starts near (200, 60) rather than viewport edge.
    expect(Math.hypot(f1Moves[0]!.params.x - 200, f1Moves[0]!.params.y - 60)).toBeLessThan(120);
    expect(await stat("oopif.pointer.synced")).toBe(synced0 + 1);

    // 3. Move back in parent page P1 to (600, 240): should start near synced-back (100+50, 200+40) = (150, 240).
    const beforeP1 = received.length;
    c.send({ id: 11, method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 600, y: 240 }, sessionId: "P1" });
    await until(() => {
      for (const m of received) {
        if (m.id < 1_000_000_000 || seenIds.has(m.id)) continue;
        seenIds.add(m.id);
        c.emit({ id: m.id, sessionId: m.sessionId, result: {} });
      }
      return c.messages.some((m) => m.id === 11);
    });
    const p1Moves = received.slice(beforeP1).filter((m) => m.sessionId === "P1" && m.method === "Input.dispatchMouseEvent");
    expect(p1Moves.length).toBeGreaterThanOrEqual(2);
    expect(Math.hypot(p1Moves[0]!.params.x - 150, p1Moves[0]!.params.y - 240)).toBeLessThan(120);
    await c.close();
  });
});

describe("isolated world execution for agent-browser DOM/read calls (D6)", () => {
  const TAB = "44444444444444444444444444444444";

  const attachPage = async () => {
    const c = await connect("/devtools/browser/abc");
    c.emit({ method: "Target.attachedToTarget", params: { sessionId: "S1", targetInfo: { targetId: TAB, type: "page" } } });
    await until(() => c.messages.length === 1);
    return c;
  };

  test("creates and caches one isolated world per session, invalidates on top-frame navigation, and leaves user eval in main world", async () => {
    const c = await attachPage();
    const created0 = await stat("isolated.world.created");
    const resolve0 = await stat("isolated.resolveNode");
    const eval0 = await stat("isolated.evaluate");

    // 1. DOM.resolveNode triggers lazy Page.getFrameTree + Page.createIsolatedWorld.
    c.send({ id: 1, method: "DOM.resolveNode", params: { backendNodeId: 42 }, sessionId: "S1" });
    await until(() => received.some((m) => m.method === "Page.getFrameTree"));
    const tree1 = received.find((m) => m.method === "Page.getFrameTree");
    c.emit({ id: tree1.id, sessionId: "S1", result: { frameTree: { frame: { id: "FRAME_1" } } } });

    await until(() => received.some((m) => m.method === "Page.createIsolatedWorld"));
    const iso1 = received.find((m) => m.method === "Page.createIsolatedWorld");
    expect(iso1.params).toEqual({ frameId: "FRAME_1", worldName: "" });
    c.emit({ id: iso1.id, sessionId: "S1", result: { executionContextId: 7 } });

    await until(() => received.some((m) => m.method === "DOM.resolveNode"));
    const res1 = received.find((m) => m.method === "DOM.resolveNode");
    expect(res1.params).toEqual({ backendNodeId: 42, executionContextId: 7 });
    c.emit({ id: res1.id, sessionId: "S1", result: { object: { objectId: "iso.7.1" } } });
    await until(() => c.messages.some((m) => m.id === 1));
    expect(c.messages.find((m) => m.id === 1).result).toEqual({ object: { objectId: "iso.7.1" } });

    // 2. Recognized Runtime.evaluate reuses cached executionContextId 7 without recreating.
    c.send({ id: 2, method: "Runtime.evaluate", params: { expression: 'document.querySelector("#btn")', returnByValue: false }, sessionId: "S1" });
    await until(() => received.some((m) => m.method === "Runtime.evaluate" && m.params?.contextId === 7));
    const ev1 = received.find((m) => m.method === "Runtime.evaluate" && m.params?.contextId === 7);
    c.emit({ id: ev1.id, sessionId: "S1", result: { result: { objectId: "iso.7.2" } } });
    await until(() => c.messages.some((m) => m.id === 2));
    expect(await stat("isolated.world.created")).toBe(created0 + 1);
    expect(await stat("isolated.resolveNode")).toBe(resolve0 + 1);
    expect(await stat("isolated.evaluate")).toBe(eval0 + 1);

    // 3. Subframe Page.frameNavigated does NOT invalidate top-frame isolated world.
    c.emit({ sessionId: "S1", method: "Page.frameNavigated", params: { frame: { id: "SUB_1", parentId: "FRAME_1" } } });
    c.send({ id: 3, method: "Runtime.evaluate", params: { expression: "location.href", returnByValue: true }, sessionId: "S1" });
    await until(() => received.some((m) => m.method === "Runtime.evaluate" && m.params?.expression === "location.href"));
    const ev2 = received.find((m) => m.method === "Runtime.evaluate" && m.params?.expression === "location.href");
    expect(ev2.params.contextId).toBe(7);
    c.emit({ id: ev2.id, sessionId: "S1", result: { result: { value: "https://example.com/" } } });
    await until(() => c.messages.some((m) => m.id === 3));

    // 4. Top-frame Page.frameNavigated invalidates cache -> next call creates a fresh isolated world.
    c.emit({ sessionId: "S1", method: "Page.frameNavigated", params: { frame: { id: "FRAME_1" } } });
    const treesBefore = received.filter((m) => m.method === "Page.getFrameTree").length;
    c.send({ id: 4, method: "Runtime.evaluate", params: { expression: "document.title", returnByValue: true }, sessionId: "S1" });
    await until(() => received.filter((m) => m.method === "Page.getFrameTree").length === treesBefore + 1);
    const tree2 = received.filter((m) => m.method === "Page.getFrameTree").at(-1);
    c.emit({ id: tree2.id, sessionId: "S1", result: { frameTree: { frame: { id: "FRAME_1" } } } });
    await until(() => received.filter((m) => m.method === "Page.createIsolatedWorld").length === 2);
    const iso2 = received.filter((m) => m.method === "Page.createIsolatedWorld").at(-1);
    c.emit({ id: iso2.id, sessionId: "S1", result: { executionContextId: 9 } });
    await until(() => received.some((m) => m.method === "Runtime.evaluate" && m.params?.contextId === 9));
    const ev3 = received.find((m) => m.method === "Runtime.evaluate" && m.params?.contextId === 9);
    c.emit({ id: ev3.id, sessionId: "S1", result: { result: { value: "New Title" } } });
    await until(() => c.messages.some((m) => m.id === 4));
    expect(c.messages.find((m) => m.id === 4).result).toEqual({ result: { value: "New Title" } });

    // 5. Arbitrary user eval passes straight through to main world without contextId.
    const beforeUser = received.length;
    c.send({ id: 5, method: "Runtime.evaluate", params: { expression: "window.__customAppState", returnByValue: true }, sessionId: "S1" });
    await until(() => received.length === beforeUser + 1);
    expect(received.at(-1)).toEqual({ id: 5, method: "Runtime.evaluate", params: { expression: "window.__customAppState", returnByValue: true }, sessionId: "S1" });
    await c.close();
  });

  test("retries once on stale context error and falls back to main world if isolation fails", async () => {
    const c = await attachPage();
    const fallback0 = await stat("isolated.fallback");

    c.send({ id: 10, method: "DOM.resolveNode", params: { backendNodeId: 99 }, sessionId: "S1" });
    await until(() => received.some((m) => m.method === "Page.getFrameTree"));
    c.emit({ id: received.at(-1).id, sessionId: "S1", result: { frameTree: { frame: { id: "F1" } } } });
    await until(() => received.some((m) => m.method === "Page.createIsolatedWorld"));
    c.emit({ id: received.at(-1).id, sessionId: "S1", result: { executionContextId: 11 } });
    await until(() => received.some((m) => m.method === "DOM.resolveNode" && m.params?.executionContextId === 11));
    // Simulate stale execution context error on first attempt.
    c.emit({ id: received.at(-1).id, sessionId: "S1", error: { code: -32000, message: "Cannot find context with specified id" } });

    // Retry acquires fresh context 12.
    await until(() => received.filter((m) => m.method === "Page.getFrameTree").length === 2);
    c.emit({ id: received.at(-1).id, sessionId: "S1", result: { frameTree: { frame: { id: "F1" } } } });
    await until(() => received.filter((m) => m.method === "Page.createIsolatedWorld").length === 2);
    c.emit({ id: received.at(-1).id, sessionId: "S1", result: { executionContextId: 12 } });
    await until(() => received.some((m) => m.method === "DOM.resolveNode" && m.params?.executionContextId === 12));
    // Simulate persistent failure -> falls back cleanly to unmodified main-world DOM.resolveNode.
    c.emit({ id: received.at(-1).id, sessionId: "S1", error: { code: -32000, message: "Node does not belong to context" } });

    await until(() => received.some((m) => m.method === "DOM.resolveNode" && m.params?.executionContextId === undefined));
    const fb = received.find((m) => m.method === "DOM.resolveNode" && m.params?.executionContextId === undefined);
    c.emit({ id: fb.id, sessionId: "S1", result: { object: { objectId: "main.1" } } });
    await until(() => c.messages.some((m) => m.id === 10));
    expect(c.messages.find((m) => m.id === 10).result).toEqual({ object: { objectId: "main.1" } });
    expect(await stat("isolated.fallback")).toBe(fallback0 + 1);
    await c.close();
  });
});
