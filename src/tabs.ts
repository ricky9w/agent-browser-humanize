// Who owns each tab a client created through the proxy, and for how long it is kept.
//
// On a browser it did not start, agent-browser never closes a tab: `close` only disconnects, and a session that is
// forgotten, crashes or loses its host leaves its tabs for good. So the proxy owns their lifetime. Every tab created
// through it belongs to an owner, the one its client named when it connected, and lives as long as the owner's
// lease. Using any of the owner's tabs renews the lease, the control API renews it for an owner that is waiting, and
// a person holding one of the tabs keeps it alive. When the lease runs out, or the owner's agent-browser session
// ended with `close`, the owner's tabs are closed. The record is a file, so it outlives the proxy; a tab Chrome no
// longer has (it was closed, or Chrome restarted) is dropped from it. Tabs without an owner are never closed.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Binding } from "./sessions.ts";
import { count } from "./stats.ts";

/** How long an owner's tabs are kept after they were last used. */
export const LEASE_MS = 60 * 60_000;
const INTERVAL_MS = 60_000;

export interface TabLeasesOptions {
  /** Where the record is kept; without one it lives in memory only. */
  file?: string;
  /** Ids of the browser's tabs; undefined when Chrome does not answer. */
  tabs(): Promise<string[] | undefined>;
  close(targetId: string): Promise<void>;
  /** agent-browser's session bindings: `close` leaves the binding of the session's tab with `pinned: false`. */
  bindings?(): Promise<Binding[]>;
  /** Whether a person has taken over the tab. */
  held?(targetId: string): boolean;
  /** Live non-default browser context ids; undefined when Chrome does not answer. */
  contexts?(): Promise<string[] | undefined>;
  /** Live page target ids inside a specific browser context; undefined when Chrome does not answer. */
  contextTargets?(contextId: string): Promise<string[] | undefined>;
  /** Creates a new isolated (ephemeral) browser context and returns its id. */
  createContext?(): Promise<string>;
  /** Disposes an isolated browser context (also closing all its tabs). */
  disposeContext?(contextId: string): Promise<void>;
  ttl?: number;
  now?(): number;
  log?: (line: string) => void;
}

export class TabLeases {
  /** Tab to owner. */
  private owners = new Map<string, string>();
  /** Owner to the time its lease ends. */
  private leases = new Map<string, number>();
  /** Owner to its ephemeral Chrome browserContextId. */
  private contexts = new Map<string, string>();
  /** In-flight ensureContext calls, deduplicated per owner. */
  private creating = new Map<string, Promise<string>>();
  private running?: Promise<void>;
  /** A check was asked for since the running one read the state: it runs once more. */
  private again = false;
  /** Tabs recorded since the running check asked Chrome for its tabs, which its answer may not list yet. */
  private recent = new Set<string>();
  /** Contexts created since the running check asked Chrome for its contexts. */
  private recentContexts = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private now: () => number;
  private ttl: number;

  constructor(private options: TabLeasesOptions) {
    this.now = options.now ?? Date.now;
    this.ttl = options.ttl ?? LEASE_MS;
    if (!options.file) return;
    try {
      const saved = JSON.parse(readFileSync(options.file, "utf8")) as {
        tabs?: Record<string, string>;
        leases?: Record<string, number>;
        contexts?: Record<string, string>;
      };
      this.owners = new Map(Object.entries(saved.tabs ?? {}));
      this.leases = new Map(Object.entries(saved.leases ?? {}));
      this.contexts = new Map(Object.entries(saved.contexts ?? {}));
    } catch {
      // No record yet, or an unreadable one: nothing is owned.
    }
  }

  /** Checks the leases every minute from now on. */
  start() {
    this.timer ??= setInterval(() => void this.check(), INTERVAL_MS);
    this.timer.unref?.();
  }

  get size() {
    return this.owners.size;
  }

  /** Recorded tab-to-owner mapping; closed tabs stay until the next `check()`. */
  snapshot(): Record<string, string> {
    return Object.fromEntries(this.owners);
  }

  get contextSize() {
    return this.contexts.size;
  }

  contextOf(owner: string): string | undefined {
    return this.contexts.get(owner);
  }

  /** Returns `owner`'s ephemeral browserContextId, creating one in Chrome if absent or stale. */
  ensureContext(owner: string): Promise<string> {
    const inflight = this.creating.get(owner);
    if (inflight) return inflight;
    const run = (async () => {
      const existing = this.contexts.get(owner);
      if (existing) {
        if (!this.options.contexts) {
          this.leases.set(owner, this.now() + this.ttl);
          return existing;
        }
        const live = await this.options.contexts();
        if (!live) throw new Error("Chrome is not reachable");
        if (live.includes(existing)) {
          this.leases.set(owner, this.now() + this.ttl);
          return existing;
        }
        // Chrome restarted or dropped the context; recreate cleanly.
        this.contexts.delete(owner);
      }
      if (!this.options.createContext) throw new Error("ephemeral contexts are not configured");
      const id = await this.options.createContext();
      this.contexts.set(owner, id);
      this.recentContexts.add(id);
      this.leases.set(owner, this.now() + this.ttl);
      this.save();
      count("contexts.created");
      this.options.log?.(`created ephemeral context (${this.contexts.size} active)`);
      return id;
    })().finally(() => {
      this.creating.delete(owner);
    });
    this.creating.set(owner, run);
    return run;
  }

  private tabsOf(owner: string) {
    return [...this.owners].filter(([, o]) => o === owner).map(([tab]) => tab);
  }

  private save() {
    const { file } = this.options;
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const data: Record<string, unknown> = {
        tabs: Object.fromEntries(this.owners),
        leases: Object.fromEntries(this.leases),
        ...(this.contexts.size ? { contexts: Object.fromEntries(this.contexts) } : {}),
      };
      writeFileSync(`${file}.tmp`, JSON.stringify(data));
      renameSync(`${file}.tmp`, file);
    } catch (error) {
      this.options.log?.(`could not write the tab record: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** `owner`'s client created `tab`. */
  add(tab: string, owner: string) {
    this.owners.set(tab, owner);
    this.recent.add(tab);
    this.leases.set(owner, this.now() + this.ttl);
    this.save();
  }

  /** A page opened `tab` itself (a popup, a link in a new tab): it belongs to the owner of the tab that opened it. */
  adopt(tab: string, opener: string) {
    const owner = this.owners.get(opener);
    if (owner && !this.owners.has(tab)) this.add(tab, owner);
  }

  /** A client used `tab`: its owner's tabs are kept for another lease. */
  used(tab: string) {
    const owner = this.owners.get(tab);
    if (owner) this.leases.set(owner, this.now() + this.ttl);
  }

  /** Keeps `owner`'s tabs (and ephemeral context, if any) for another lease; returns how many tabs it has. */
  renew(owner: string): number {
    const tabs = this.tabsOf(owner).length;
    if (tabs || this.contexts.has(owner)) this.leases.set(owner, this.now() + this.ttl);
    return tabs;
  }

  /** Ends `owner`'s lease now; returns how many tabs it had. They (and its context) are closed at once, unless held. */
  release(owner: string): number {
    const tabs = this.tabsOf(owner).length;
    if (tabs || this.contexts.has(owner)) {
      this.leases.set(owner, 0);
      void this.check();
    }
    return tabs;
  }

  /**
   * Drops tabs Chrome no longer has and closes the tabs of owners whose lease ended; one check at a time. A
   * check asked for while one runs is not lost in it: the running one may be past the state that changed,
   * so another follows, and the promise resolves after that one.
   */
  check(): Promise<void> {
    this.again = true;
    return (this.running ??= (async () => {
      while (this.again) {
        this.again = false;
        await this.sweep();
      }
    })().finally(() => (this.running = undefined)));
  }

  private async sweep() {
    if (!this.owners.size && !this.contexts.size) return;
    this.recent.clear();
    this.recentContexts.clear();
    const [live, bindings, liveContexts] = await Promise.all([
      this.options.tabs(),
      this.options.bindings?.() ?? [],
      this.contexts.size && this.options.contexts ? this.options.contexts() : Promise.resolve(undefined),
    ]);
    // Chrome does not answer: nothing is known about its tabs.
    if (!live) return;
    const open = new Set(live);
    for (const tab of this.owners.keys()) if (!open.has(tab) && !this.recent.has(tab)) this.owners.delete(tab);
    if (liveContexts) {
      const openContexts = new Set(liveContexts);
      for (const [owner, ctx] of this.contexts) {
        if (!openContexts.has(ctx) && !this.recentContexts.has(ctx)) this.contexts.delete(owner);
      }
    }
    const now = this.now();
    for (const owner of new Set([...this.owners.values(), ...this.contexts.keys()])) {
      const tabs = this.tabsOf(owner);
      const ctx = this.contexts.get(owner);
      if (tabs.some((tab) => this.options.held?.(tab))) {
        this.leases.set(owner, now + this.ttl);
        continue;
      }
      const named = bindings.filter((binding) => tabs.includes(binding.targetId));
      const closed = named.length > 0 && named.every((binding) => !binding.pinned);
      if (!closed && (this.leases.get(owner) ?? 0) > now) continue;
      if (ctx && this.options.disposeContext) {
        // Re-check lease and in-flight ensureContext so a concurrent reconnect is not torn down mid-creation.
        if (this.creating.has(owner) || (!closed && (this.leases.get(owner) ?? 0) > this.now())) continue;
        const ctxTabs = this.options.contextTargets ? await this.options.contextTargets(ctx) : tabs;
        if (!ctxTabs) continue;
        if (ctxTabs.some((tab) => this.options.held?.(tab))) {
          this.leases.set(owner, this.now() + this.ttl);
          continue;
        }
        // Only dispose the context when every page inside it belongs to this owner; otherwise leave the context
        // intact and fall through to close only this owner's own tabs.
        if (ctxTabs.every((tab) => this.owners.get(tab) === owner)) {
          const disposed = await this.options.disposeContext(ctx).then(() => true, () => false);
          if (disposed) {
            this.contexts.delete(owner);
            for (const tab of ctxTabs) this.owners.delete(tab);
            count("contexts.disposed");
            if (ctxTabs.length) count("tabs.closed", ctxTabs.length);
            this.options.log?.(
              `disposed ephemeral context (${ctxTabs.length} tab(s)): ${closed ? "their session ended with close" : "not used for the length of a lease"}`,
            );
          }
          // Fall through if this owner also owns tabs outside the disposed context so they are not orphaned.
        }
      }
      const remaining = this.tabsOf(owner);
      if (!remaining.length) continue;
      const done = await Promise.all(remaining.map((tab) => this.options.close(tab).then(() => true, () => false)));
      remaining.forEach((tab, i) => done[i] && this.owners.delete(tab));
      const n = done.filter(Boolean).length;
      count("tabs.closed", n);
      this.options.log?.(`closed ${n} tab(s): ${closed ? "their session ended with close" : "not used for the length of a lease"}`);
    }
    const owning = new Set(this.owners.values());
    for (const owner of this.leases.keys()) if (!owning.has(owner) && !this.contexts.has(owner)) this.leases.delete(owner);
    this.save();
  }
}
