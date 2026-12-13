import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBindings, type Binding } from "../src/sessions.ts";
import { TabLeases } from "../src/tabs.ts";

/** A browser with `tabs` open and agent-browser bindings in `bindings`, on a clock of its own; records the tabs closed. */
function setup(tabs: string[], bindings: Binding[] = [], file?: string) {
  const closed: string[] = [];
  const disposed: string[] = [];
  let nextCtx = 1;
  const state = {
    tabs: tabs as string[] | undefined,
    bindings,
    held: new Set<string>(),
    contexts: [] as string[] | undefined,
    now: 0,
    /** Chrome's list of tabs for one test's own timing; otherwise `tabs`. */
    list: undefined as (() => Promise<string[] | undefined>) | undefined,
    close: async (id: string) => {
      closed.push(id);
      state.tabs = state.tabs?.filter((t) => t !== id);
    },
    createContext: async () => {
      const id = `CTX${nextCtx++}`;
      state.contexts?.push(id);
      return id;
    },
    disposeContext: async (id: string) => {
      disposed.push(id);
      if (state.contexts) state.contexts = state.contexts.filter((c) => c !== id);
    },
  };
  const open = () =>
    new TabLeases({
      file,
      bindings: async () => state.bindings,
      tabs: async () => (state.list ? state.list() : state.tabs),
      close: (id) => state.close(id),
      contexts: async () => state.contexts,
      createContext: () => state.createContext(),
      disposeContext: (id) => state.disposeContext(id),
      held: (id) => state.held.has(id),
      ttl: 1000,
      now: () => state.now,
    });
  return { leases: open(), open, closed, disposed, state };
}

describe("TabLeases", () => {
  test("closes an owner's tabs when its lease runs out, and no one else's", async () => {
    const { leases, closed, state } = setup(["T0", "T1", "T2", "T3"]);
    leases.add("T1", "a");
    leases.add("T2", "a");
    state.now = 600;
    leases.add("T3", "b");
    state.now = 999;
    await leases.check();
    expect(closed).toEqual([]);
    state.now = 1000;
    await leases.check();
    expect(closed.sort()).toEqual(["T1", "T2"]);
    expect(leases.size).toBe(1);
  });

  test("using any of an owner's tabs keeps all of them", async () => {
    const { leases, closed, state } = setup(["T1", "T2"]);
    leases.add("T1", "a");
    leases.add("T2", "a");
    state.now = 900;
    leases.used("T2");
    leases.used("T9"); // not an owned tab
    state.now = 1800;
    await leases.check();
    expect(closed).toEqual([]);
    state.now = 1900;
    await leases.check();
    expect(closed.sort()).toEqual(["T1", "T2"]);
  });

  test("a renewed lease keeps the tabs; an owner without tabs has none", async () => {
    const { leases, closed, state } = setup(["T1"]);
    leases.add("T1", "a");
    state.now = 900;
    expect(leases.renew("a")).toBe(1);
    expect(leases.renew("nobody")).toBe(0);
    state.now = 1800;
    await leases.check();
    expect(closed).toEqual([]);
  });

  test("a released owner's tabs are closed at once", async () => {
    const { leases, closed } = setup(["T1", "T2"]);
    leases.add("T1", "a");
    leases.add("T2", "b");
    expect(leases.release("a")).toBe(1);
    await leases.check();
    expect(closed).toEqual(["T1"]);
    expect(leases.release("a")).toBe(0);
  });

  test("a lease that ends while a check is running is not lost in it", async () => {
    const { leases, closed, state } = setup(["T1", "T2"]);
    leases.add("T2", "b");
    leases.add("T1", "a");
    // The check is past b, closing a's tab, when b's lease ends.
    let closing!: () => void;
    const reached = new Promise<void>((resolve) => (closing = resolve));
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const close = state.close;
    state.close = async (id) => {
      closing();
      await held;
      return close(id);
    };
    state.bindings = [{ session: "s", targetId: "T1", pinned: false } as Binding];
    const check = leases.check();
    await reached;
    state.close = close;
    expect(leases.release("b")).toBe(1);
    finish();
    await check;
    expect(closed).toEqual(["T1", "T2"]);
  });

  test("a tab opened while a check waits for Chrome's list is not forgotten", async () => {
    const { leases, closed, state } = setup(["T1"]);
    leases.add("T1", "a");
    // Chrome's answer was made before T2 existed.
    let asked!: () => void;
    const waiting = new Promise<void>((resolve) => (asked = resolve));
    let answer!: (tabs: string[]) => void;
    state.list = () => (asked(), new Promise((resolve) => (answer = resolve)));
    const check = leases.check();
    await waiting;
    leases.add("T2", "b");
    state.list = undefined;
    state.tabs = ["T1", "T2"];
    answer(["T1"]);
    await check;
    expect(leases.release("b")).toBe(1);
    await leases.check();
    expect(closed).toEqual(["T2"]);
  });

  test("a tab a page opened belongs to the owner of the tab that opened it", async () => {
    const { leases, closed, state } = setup(["T1", "T2", "T3"]);
    leases.add("T1", "a");
    leases.adopt("T2", "T1");
    leases.adopt("T3", "T0"); // opened by a tab no one owns
    state.now = 1000;
    await leases.check();
    expect(closed.sort()).toEqual(["T1", "T2"]);
  });

  test("the tabs of a session that ended with close are closed before the lease runs out", async () => {
    const { leases, closed, state } = setup(["T1", "T2"], [{ targetId: "T2", pinned: true }]);
    leases.add("T1", "a"); // the session's first tab, left when it switched to a new one
    leases.add("T2", "a"); // the tab its binding names
    await leases.check();
    expect(closed).toEqual([]);
    state.bindings = [{ targetId: "T2", pinned: false }];
    await leases.check();
    expect(closed.sort()).toEqual(["T1", "T2"]);
  });

  test("a person holding a tab keeps its owner's tabs, for a lease after they let go", async () => {
    const { leases, closed, state } = setup(["T1", "T2"], [{ targetId: "T1", pinned: false }]);
    leases.add("T1", "a");
    leases.add("T2", "a");
    state.held.add("T2");
    state.now = 5000;
    await leases.check();
    expect(closed).toEqual([]);
    state.held.clear();
    state.bindings = [];
    await leases.check();
    expect(closed).toEqual([]);
    state.now = 6000;
    await leases.check();
    expect(closed.sort()).toEqual(["T1", "T2"]);
  });

  test("does nothing while Chrome does not answer, and forgets tabs Chrome no longer has", async () => {
    const { leases, closed, state } = setup(["T1", "T2"]);
    leases.add("T1", "a");
    leases.add("T2", "a");
    state.tabs = undefined;
    state.now = 1000;
    await leases.check();
    expect(closed).toEqual([]);
    expect(leases.size).toBe(2);
    state.tabs = ["T9"]; // Chrome started again
    await leases.check();
    expect(closed).toEqual([]);
    expect(leases.size).toBe(0);
  });

  test("a tab that could not be closed is tried again", async () => {
    let attempts = 0;
    const leases = new TabLeases({
      tabs: async () => ["T1"],
      close: async () => {
        attempts++;
        throw new Error("busy");
      },
      ttl: 1000,
      now: () => 5000,
    });
    leases.add("T1", "a");
    leases.release("a");
    await leases.check();
    await leases.check();
    expect(attempts).toBeGreaterThanOrEqual(2);
  });

  test("the record outlives the proxy", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abh-tabs-"));
    try {
      const first = setup(["T1", "T2"], [], join(dir, "state", "tabs.json"));
      first.leases.add("T1", "a");
      first.leases.add("T2", "b");
      first.state.now = 500;
      first.leases.used("T2");
      await first.leases.check();
      // A new proxy on the same file and the same browser.
      const next = first.open();
      expect(next.size).toBe(2);
      first.state.now = 1200;
      await next.check();
      expect(first.closed).toEqual(["T1"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ephemeral contexts are created once per owner, deduplicated, recreated if Chrome drops them, and persisted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abh-ctx-"));
    try {
      const { leases, open, state } = setup(["T1"], [], join(dir, "tabs.json"));
      const [c1, c2] = await Promise.all([leases.ensureContext("eph"), leases.ensureContext("eph")]);
      expect(c1).toBe("CTX1");
      expect(c2).toBe("CTX1");
      expect(leases.contextSize).toBe(1);
      expect(leases.contextOf("eph")).toBe("CTX1");
      // Reload from disk: still remembers CTX1.
      const next = open();
      expect(next.contextSize).toBe(1);
      expect(await next.ensureContext("eph")).toBe("CTX1");
      // Chrome restarted and lost CTX1: ensureContext recreates it.
      state.contexts = [];
      expect(await next.ensureContext("eph")).toBe("CTX2");
      expect(next.contextOf("eph")).toBe("CTX2");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ephemeral contexts are disposed on lease expiry, close, or release (even with 0 tabs), but kept while held", async () => {
    const { leases, disposed, state } = setup(["T1", "T2"], [{ targetId: "T1", pinned: true }]);
    const c1 = await leases.ensureContext("a");
    leases.add("T1", "a");
    const c2 = await leases.ensureContext("b");
    leases.add("T2", "b");

    // Held tab prevents disposal even after close + expiry.
    state.held.add("T1");
    state.bindings = [{ targetId: "T1", pinned: false }];
    state.now = 2000;
    await leases.check();
    expect(disposed).toEqual([c2]);
    expect(leases.contextOf("a")).toBe(c1);
    expect(leases.contextOf("b")).toBeUndefined();

    // Once unheld, pinned:false disposes a's context.
    state.held.clear();
    await leases.check();
    expect(disposed).toEqual([c2, c1]);
    expect(leases.contextSize).toBe(0);

    // Context with 0 tabs is still disposed by release(owner).
    const c3 = await leases.ensureContext("c");
    expect(leases.release("c")).toBe(0);
    await leases.check();
    expect(disposed).toEqual([c2, c1, c3]);
    expect(leases.contextSize).toBe(0);
  });

  test("failed context disposal is retried on the next check", async () => {
    const { leases, state } = setup(["T1"]);
    let attempts = 0;
    state.disposeContext = async () => {
      attempts++;
      throw new Error("busy");
    };
    await leases.ensureContext("a");
    leases.add("T1", "a");
    leases.release("a");
    await leases.check();
    await leases.check();
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(leases.contextSize).toBe(1);
  });

  test("does not dispose a context containing a foreign/unowned tab, and does not orphan owner tabs outside a disposed context", async () => {
    const contextMap = new Map<string, string[]>();
    const closed: string[] = [];
    const disposed: string[] = [];
    let now = 0;
    const leases = new TabLeases({
      tabs: async () => ["T_IN", "T_FOREIGN", "T_OUT", "T_CTX2"],
      close: async (id) => void closed.push(id),
      contexts: async () => [...contextMap.keys()],
      contextTargets: async (ctx) => contextMap.get(ctx) ?? [],
      createContext: async () => {
        const id = `CTX${contextMap.size + 1}`;
        contextMap.set(id, []);
        return id;
      },
      disposeContext: async (id) => {
        disposed.push(id);
        contextMap.delete(id);
      },
      ttl: 1000,
      now: () => now,
    });

    // Owner "a" has CTX1 with T_IN AND an unowned T_FOREIGN inside CTX1: must NOT dispose CTX1, only close T_IN.
    const c1 = await leases.ensureContext("a");
    leases.add("T_IN", "a");
    contextMap.set(c1, ["T_IN", "T_FOREIGN"]);
    // Owner "b" has CTX2 with T_CTX2 AND an outside-context T_OUT: must dispose CTX2 AND close T_OUT (no orphan).
    const c2 = await leases.ensureContext("b");
    leases.add("T_CTX2", "b");
    leases.add("T_OUT", "b");
    contextMap.set(c2, ["T_CTX2"]);

    now = 2000;
    await leases.check();
    expect(disposed).toEqual([c2]);
    expect(closed).toContain("T_IN");
    expect(closed).toContain("T_OUT");
    expect(closed).not.toContain("T_FOREIGN");
    expect(leases.contextOf("a")).toBe(c1);
    expect(leases.contextOf("b")).toBeUndefined();
  });
});

describe("readBindings", () => {
  test("reads the bindings of every namespace and skips files that are not bindings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abh-bindings-"));
    try {
      await mkdir(join(dir, "namespaces", "proj", "run"), { recursive: true });
      await writeFile(join(dir, "a.target"), JSON.stringify({ targetId: "T1", url: "https://example.com/", pinned: true }));
      await writeFile(join(dir, "b.target"), JSON.stringify({ targetId: "T2", url: "about:blank", pinned: false }));
      await writeFile(join(dir, "broken.target"), "{");
      await writeFile(join(dir, "c.sock"), "");
      await writeFile(join(dir, "namespaces", "proj", "run", "a.target"), JSON.stringify({ targetId: "T3", pinned: true }));
      const bindings = await readBindings({ AGENT_BROWSER_SOCKET_DIR: dir });
      expect(bindings.sort((a, b) => a.targetId.localeCompare(b.targetId))).toEqual([
        { targetId: "T1", pinned: true },
        { targetId: "T2", pinned: false },
        { targetId: "T3", pinned: true },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("no session directory means no bindings", async () => {
    expect(await readBindings({ AGENT_BROWSER_SOCKET_DIR: "/nonexistent/agent-browser" })).toEqual([]);
  });
});
