// HTTP and WebSocket front of the proxy: discovery endpoints, the control API, and one Connection per client socket.
import { join } from "node:path";
import type { AgentBrowserMonitor } from "./agent-browser-check.ts";
import { withBrowserCdp } from "./cdp.ts";
import { ClearSiteError, clearSite, type ClearSiteRequest, type ClearSiteResult } from "./clear-site.ts";
import { Connection, type Socket } from "./connection.ts";
import { FocusKeeper } from "./focus.ts";
import { Holds, TARGET_ID } from "./hold.ts";
import type { Humanizer } from "./humanize.ts";
import type { Point } from "./motion.ts";
import type { RecognizerName } from "./recognize.ts";
import { snapshot } from "./stats.ts";
import { readBindings, sessionDir } from "./sessions.ts";
import { LEASE_MS, TabLeases } from "./tabs.ts";
import { VERSION } from "./version.ts";

export interface ProxyOptions {
  /** Port to listen on (127.0.0.1); 0 picks a free one. */
  port: number;
  /** Chrome's DevTools endpoint, host:port. */
  upstream: string;
  humanizer: Humanizer;
  /** The agent-browser self-check, re-run in the background when a client connects. */
  agentBrowser?: AgentBrowserMonitor;
  /** The owner of focus emulation; one on `upstream` by default. */
  keeper?: FocusKeeper;
  /** Owns the tabs clients create; one on `upstream`, kept beside agent-browser's session files, by default. */
  tabs?: TabLeases;
  /** The tabs a person has taken over. */
  holds?: Holds;
  /** When true, missing form recognizers in the inspected agent-browser binary fail fast on Input.insertText instead of warning only. */
  strict?: boolean;
  /** When true (default), recognized agent-browser DOM/read calls run in a per-session isolated world instead of the main world. */
  isolatedWorlds?: boolean;
  /** Clears per-site storage and cookies in Chrome's default profile. */
  clearSite?: (req: ClearSiteRequest) => Promise<ClearSiteResult>;
  log?: (line: string) => void;
}

const MAX_MESSAGE = 512 * 1024 * 1024;
/** agent-browser session names: letters, digits, `_` and `-`, at most 128 characters. */
export const SESSION_NAME = /^[\p{L}\p{N}_-]{1,128}$/u;

/** Upstream WebSocket that queues messages until it is open. */
function openUpstream(url: string, onMessage: (text: string) => void, onClose: () => void): Socket {
  const ws = new WebSocket(url);
  let queue: string[] | undefined = [];
  ws.onopen = () => {
    for (const text of queue!) ws.send(text);
    queue = undefined;
  };
  ws.onmessage = (event) => onMessage(typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString());
  ws.onclose = onClose;
  return {
    send: (text) => (queue ? queue.push(text) : ws.readyState === WebSocket.OPEN && ws.send(text)),
    close: () => ws.close(),
  };
}

/** Default, shortest and longest hold, in seconds. */
const HOLD_TTL = { default: 15, min: 1, max: 60 };

/** The header a client names its owner in; a client without one is an owner of its own for as long as it is connected. */
export const OWNER_HEADER = "x-humanize-owner";
/** When truthy (`1` or `true`), the client's Target.createTarget calls open inside an isolated ephemeral BrowserContext. */
export const EPHEMERAL_HEADER = "x-humanize-ephemeral";

/** The tabs clients create in the Chrome at `upstream`, closed through Chrome's endpoint. */
function chromeTabs(upstream: string, holds: Holds, log: (line: string) => void) {
  const timeout = () => AbortSignal.timeout(2000);
  return new TabLeases({
    file: join(sessionDir(), "humanize-tabs.json"),
    bindings: () => readBindings(),
    tabs: async () => {
      const res = await fetch(`http://${upstream}/json/list`, { signal: timeout() }).catch(() => undefined);
      return res?.ok ? ((await res.json()) as { id: string; type: string }[]).filter((t) => t.type === "page").map((t) => t.id) : undefined;
    },
    close: async (id) => {
      const res = await fetch(`http://${upstream}/json/close/${encodeURIComponent(id)}`, { method: "PUT", signal: timeout() });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
    contexts: () =>
      withBrowserCdp(upstream, async (send) => {
        const res = await send("Target.getBrowserContexts");
        return Array.isArray(res?.browserContextIds) ? (res.browserContextIds as string[]) : [];
      }).catch(() => undefined),
    contextTargets: (contextId) =>
      withBrowserCdp(upstream, async (send) => {
        const res = await send("Target.getTargets");
        const list = Array.isArray(res?.targetInfos) ? (res.targetInfos as { targetId: string; type: string; browserContextId?: string }[]) : [];
        return list.filter((t) => t.type === "page" && t.browserContextId === contextId).map((t) => t.targetId);
      }).catch(() => undefined),
    createContext: () =>
      withBrowserCdp(upstream, async (send) => {
        const { browserContextId } = await send("Target.createBrowserContext", { disposeOnDetach: false });
        if (typeof browserContextId !== "string") throw new Error("Chrome did not return a browserContextId");
        return browserContextId;
      }),
    disposeContext: (browserContextId) =>
      withBrowserCdp(upstream, async (send) => {
        await send("Target.disposeBrowserContext", { browserContextId });
      }),
    held: (id) => holds.has(id),
    log,
  });
}

/** Form recognizers whose absence makes `fill`/`type` fall back to page scripts before Input.insertText. */
const FORM_RECS = new Set<RecognizerName>(["focusForm", "clear"]);
/** Maximum time (ms) PUT /__humanize/hold waits for the focus keeper before answering. */
const HOLD_FOCUS_WAIT_MS = 300;
const POINTER_COORD_MAX = 16_384;
const COORD = /^\d+(?:\.\d+)?$/;
/** How long (ms) a handed-back pointer position remains valid for a reconnecting session if unused. */
const HANDED_BACK_TTL_MS = 60_000;

function parsePointer(url: URL): { point?: Point; error?: string } {
  const rx = url.searchParams.get("x"), ry = url.searchParams.get("y");
  if (rx === null && ry === null) return {};
  if (rx === null || ry === null) return { error: "expected both x and y query parameters" };
  if (!COORD.test(rx) || !COORD.test(ry)) {
    return { error: `x and y must be numbers from 0 to ${POINTER_COORD_MAX}` };
  }
  const x = Number(rx), y = Number(ry);
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > POINTER_COORD_MAX || y < 0 || y > POINTER_COORD_MAX) {
    return { error: `x and y must be numbers from 0 to ${POINTER_COORD_MAX}` };
  }
  return { point: { x: Math.round(x), y: Math.round(y) } };
}

export function startProxy({
  port,
  upstream,
  humanizer,
  agentBrowser,
  strict = false,
  isolatedWorlds = true,
  log = () => {},
  keeper = new FocusKeeper(upstream, { log }),
  holds = new Holds(),
  tabs = chromeTabs(upstream, holds, log),
  clearSite: runClearSite = (req) => clearSite(upstream, req, { held: (id) => holds.has(id), log }),
}: ProxyOptions) {
  const connections = new Set<Connection>();
  /** Tabs currently retained with the focus keeper solely because of an active hold. */
  const heldFocus = new Set<string>();
  /** Last pointer position reported when a person handed back an actively held tab (single-use, TTL-bounded). */
  const handedBackPointers = new Map<string, { point: Point; at: number }>();
  const prunePointers = () => {
    const now = holds.clock();
    for (const [id, entry] of handedBackPointers) {
      if (now - entry.at >= HANDED_BACK_TTL_MS) handedBackPointers.delete(id);
    }
  };
  holds.onEnded((targetId) => {
    if (heldFocus.delete(targetId)) keeper.release(targetId);
  });
  const holdSweep = setInterval(() => {
    holds.prune();
    prunePointers();
  }, 5_000);
  holdSweep.unref?.();
  const mismatch =
    strict && agentBrowser
      ? (method: string): string | undefined => {
          if (method !== "Input.insertText") return undefined;
          const missing = agentBrowser.missing();
          if (missing.some((n) => FORM_RECS.has(n))) return agentBrowser.mismatchReason();
          return undefined;
        }
      : undefined;
  /**
   * Per agent-browser session (`namespace/session`, or the name alone without a namespace), the targets turned on
   * through the control API, so `off` reaches tabs it left.
   */
  const runtimeTabs = new Map<string, Set<string>>();
  const json = (body: object, status = 200) => Response.json(body, { status });
  /** Turns Runtime on or off for every session of a target; returns how many sessions it has. */
  const turn = (targetId: string, on: boolean) => [...connections].reduce((n, c) => n + c.setRuntime(targetId, on), 0);

  async function upstreamTargets(): Promise<string[] | undefined> {
    const res = await fetch(`http://${upstream}/json/list`, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
    return res?.ok ? ((await res.json()) as { id: string }[]).map((t) => t.id) : undefined;
  }

  /** Forgets recorded targets that no connection knows anymore. */
  function pruneRuntimeTabs() {
    for (const [name, ids] of runtimeTabs) {
      for (const id of ids) if (![...connections].some((c) => c.hasTarget(id))) ids.delete(id);
      if (!ids.size) runtimeTabs.delete(name);
    }
  }

  async function setRuntime(req: Request): Promise<Response> {
    const body: { targetId?: unknown; enabled?: unknown; session?: unknown; namespace?: unknown } = (await req.json().catch(() => undefined)) ?? {};
    const { targetId, enabled, session, namespace } = body;
    const name = (value: unknown) => value === undefined || (typeof value === "string" && SESSION_NAME.test(value));
    if (typeof targetId !== "string" || typeof enabled !== "boolean" || !name(session) || !name(namespace)) {
      return json({ error: "expected {targetId: string, enabled: boolean, session?: agent-browser session name, namespace?: agent-browser namespace}" }, 400);
    }
    // Sessions of different agent-browser namespaces may share a name.
    const key = typeof session === "string" ? (namespace ? `${namespace}/${session}` : session) : undefined;
    pruneRuntimeTabs();
    if (!enabled) {
      // Also every tab the session turned on before: it may have switched tabs since.
      const ids = new Set([targetId, ...((key && runtimeTabs.get(key)) || [])]);
      if (key) runtimeTabs.delete(key);
      let tabs = 0, sessions = 0;
      for (const id of ids) {
        if ([...connections].some((c) => c.runtimeSwitchedOn(id))) tabs++;
        sessions += turn(id, false);
      }
      log(`runtime off: ${tabs} tab(s), ${sessions} session(s)`);
      return json({ targetId, enabled, tabs, sessions });
    }
    const sessions = turn(targetId, true);
    if (!sessions) {
      const targets = await upstreamTargets();
      if (!targets) return json({ error: "Chrome is not reachable" }, 502);
      if (!targets.includes(targetId)) return json({ error: "the tab is gone" }, 404);
      return json({ error: "no agent-browser connection is attached to the tab" }, 409);
    }
    if (key) runtimeTabs.set(key, (runtimeTabs.get(key) ?? new Set()).add(targetId));
    log(`runtime on: ${sessions} session(s)`);
    return json({ targetId, enabled, sessions });
  }

  /** PUT holds a tab, or renews its hold, for `ttl` seconds; DELETE releases it (optionally handing back pointer x,y). */
  async function hold(req: Request, url: URL, targetId: string): Promise<Response> {
    if (!TARGET_ID.test(targetId)) return json({ error: "expected a Chrome target id (32 hexadecimal digits, upper case)" }, 400);
    if (req.method === "DELETE") {
      const { point, error } = parsePointer(url);
      if (error) return json({ error }, 400);
      const released = holds.release(targetId);
      if (released) {
        if (point) {
          handedBackPointers.set(targetId, { point, at: holds.clock() });
          for (const c of connections) c.handedBack(targetId, point);
        }
        log(`hold released (${holds.size} held)`);
      }
      return json({ ok: true, targetId, ...(released && point ? { pointer: point } : {}) });
    }
    const ttl = url.searchParams.get("ttl") ?? String(HOLD_TTL.default);
    if (!/^\d+$/.test(ttl) || Number(ttl) < HOLD_TTL.min || Number(ttl) > HOLD_TTL.max) {
      return json({ error: `ttl must be whole seconds from ${HOLD_TTL.min} to ${HOLD_TTL.max}` }, 400);
    }
    if (holds.set(targetId, Number(ttl) * 1000)) {
      handedBackPointers.delete(targetId);
      for (const c of connections) c.takenOver(targetId);
      heldFocus.add(targetId);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        keeper.retain(targetId),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, HOLD_FOCUS_WAIT_MS);
        }),
      ]).finally(() => clearTimeout(timer));
      log(`hold set (${holds.size} held)`);
    }
    return json({ ok: true, targetId, expiresIn: Number(ttl) });
  }

  /** PUT keeps an owner's tabs for another lease; DELETE closes them now. */
  function lease(req: Request, owner: string): Response {
    if (!SESSION_NAME.test(owner)) return json({ error: "expected an owner: letters, digits, _ and -, at most 128 characters" }, 400);
    if (req.method === "DELETE") return json({ ok: true, owner, tabs: tabs.release(owner) });
    return json({ ok: true, owner, tabs: tabs.renew(owner), expiresIn: LEASE_MS / 1000 });
  }

  /** POST clears storage and cookies for one or more domains/origins in Chrome's default profile. */
  async function handleClearSite(req: Request): Promise<Response> {
    const body: { domains?: unknown; closeTabs?: unknown } = (await req.json().catch(() => undefined)) ?? {};
    if (!Array.isArray(body.domains) || (body.closeTabs !== undefined && typeof body.closeTabs !== "boolean")) {
      return json({ error: "expected {domains: string[], closeTabs?: boolean}" }, 400);
    }
    try {
      return json(await runClearSite({ domains: body.domains as string[], closeTabs: body.closeTabs }));
    } catch (error) {
      if (error instanceof ClearSiteError) return json({ error: error.message }, error.status);
      return json({ error: error instanceof Error ? error.message : "clear-site failed" }, 500);
    }
  }

  tabs.start();
  void tabs.check();
  const server = Bun.serve<{ path: string; owner: string; ephemeral: boolean; conn?: Connection }>({
    hostname: "127.0.0.1",
    port,
    async fetch(req, server) {
      const url = new URL(req.url);
      const self = `127.0.0.1:${server.port}`;
      // Like Chrome: no web page may use the debugging endpoint (Origin), and no DNS rebinding (Host).
      if (req.headers.has("origin") || ![self, `localhost:${server.port}`].includes(req.headers.get("host") ?? "")) {
        return new Response("forbidden", { status: 403 });
      }
      if (url.pathname.startsWith("/devtools/")) {
        const named = req.headers.get(OWNER_HEADER);
        if (named !== null && !SESSION_NAME.test(named)) return new Response(`invalid ${OWNER_HEADER}`, { status: 400 });
        const ephRaw = req.headers.get(EPHEMERAL_HEADER);
        let ephemeral = false;
        if (ephRaw !== null) {
          if (/^(?:1|true)$/i.test(ephRaw.trim())) ephemeral = true;
          else if (/^(?:0|false)$/i.test(ephRaw.trim())) ephemeral = false;
          else return new Response(`invalid ${EPHEMERAL_HEADER}`, { status: 400 });
        }
        if (ephemeral && named === null) return new Response(`${EPHEMERAL_HEADER} requires ${OWNER_HEADER}`, { status: 400 });
        const owner = named ?? `connection-${crypto.randomUUID()}`;
        return server.upgrade(req, { data: { path: url.pathname + url.search, owner, ephemeral } }) ? undefined : new Response("upgrade failed", { status: 400 });
      }
      if (url.pathname === "/json" || url.pathname.startsWith("/json/")) {
        const res = await fetch(`http://${upstream}${url.pathname}${url.search}`, { method: req.method }).catch(() => undefined);
        if (!res) return new Response("Chrome is not reachable", { status: 502 });
        const upstreamPort = upstream.split(":").pop();
        const body = (await res.text()).replaceAll(upstream, self).replaceAll(`localhost:${upstreamPort}`, self);
        return new Response(body, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "application/json" } });
      }
      if (url.pathname === "/__humanize/health") {
        const [targets, ab] = await Promise.all([upstreamTargets(), agentBrowser?.status()]);
        return json({ ok: true, version: VERSION, upstream: targets !== undefined, connections: connections.size, focus: keeper.status(), holds: holds.size, tabs: tabs.size, contexts: tabs.contextSize, agentBrowser: ab, stats: snapshot() });
      }
      if (url.pathname === "/__humanize/tabs" && req.method === "GET") return json({ tabs: tabs.snapshot() });
      if (url.pathname === "/__humanize/runtime" && req.method === "POST") return setRuntime(req);
      if (url.pathname === "/__humanize/clear-site" && req.method === "POST") return handleClearSite(req);
      const held = /^\/__humanize\/hold\/([^/]+)$/.exec(url.pathname)?.[1];
      if (held !== undefined && (req.method === "PUT" || req.method === "DELETE")) return hold(req, url, held);
      const leased = /^\/__humanize\/lease\/([^/]+)$/.exec(url.pathname)?.[1];
      if (leased !== undefined && (req.method === "PUT" || req.method === "DELETE")) return lease(req, decodeURIComponent(leased));
      return new Response("not found", { status: 404 });
    },
    websocket: {
      maxPayloadLength: MAX_MESSAGE,
      backpressureLimit: MAX_MESSAGE,
      idleTimeout: 0,
      perMessageDeflate: false,
      open(ws) {
        const client: Socket = { send: (text) => void ws.send(text), close: () => ws.close() };
        // The upstream may answer or close before the connection below exists.
        // eslint-disable-next-line prefer-const
        let conn: Connection | undefined;
        const up = openUpstream(`ws://${upstream}${ws.data.path}`, (text) => conn?.fromUpstream(text), () => conn?.close());
        const { owner, ephemeral } = ws.data;
        const events = {
          created: (id: string) => tabs.add(id, owner),
          opened: (id: string, opener: string) => tabs.adopt(id, opener),
          used: (id: string) => tabs.used(id),
          ...(ephemeral ? { ephemeralContext: () => tabs.ensureContext(owner) } : {}),
        };
        const initialPointer = (id: string) => {
          const entry = handedBackPointers.get(id);
          if (!entry) return undefined;
          if (holds.clock() - entry.at >= HANDED_BACK_TTL_MS) {
            handedBackPointers.delete(id);
            return undefined;
          }
          return { ...entry.point };
        };
        const onPointerUsed = (id: string) => {
          handedBackPointers.delete(id);
        };
        conn = ws.data.conn = new Connection(ws.data.path, client, up, humanizer, keeper, events, (id) => holds.has(id), initialPointer, mismatch, onPointerUsed, isolatedWorlds);
        connections.add(conn);
        log(`client connected (${connections.size} open)`);
        void agentBrowser?.refresh();
      },
      message(ws, data) {
        ws.data.conn?.fromClient(typeof data === "string" ? data : data.toString());
      },
      close(ws) {
        const conn = ws.data.conn;
        if (!conn || !connections.delete(conn)) return;
        conn.close();
        // A session that ended with `close` writes its binding after it disconnects.
        setTimeout(() => void tabs.check(), 3000).unref?.();
        log(`client disconnected (${connections.size} open)`);
      },
    },
  });
  const origStop = server.stop.bind(server);
  server.stop = ((closeActiveConnections?: boolean) => {
    clearInterval(holdSweep);
    return origStop(closeActiveConnections);
  }) as typeof server.stop;
  return { server, connections, runtimeTabs, holds, tabs };
}
