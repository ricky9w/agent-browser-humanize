// Per-site state clearing: closes matching default-profile tabs (unless held or kept), clears origin storage
// (localStorage, IndexedDB, CacheStorage, ServiceWorkers, etc.) and deletes matching cookies (including subdomains
// and partitioned cookies) without restarting Chrome or touching other sites. Never logs cookie names or values.
import { BrowserUnreachableError, withBrowserCdp } from "./cdp.ts";
import { count } from "./stats.ts";

export interface ClearSiteRequest {
  domains: string[];
  closeTabs?: boolean;
}

export interface ClearSiteResult {
  ok: true;
  domains: string[];
  tabsClosed: number;
  originsCleared: number;
  storageKeysCleared: number;
  cookiesDeleted: number;
}

export class ClearSiteError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface ClearSiteOptions {
  held?: (targetId: string) => boolean;
  log?: (line: string) => void;
  timeout?: number;
}

const MAX_DOMAINS = 64;
const DEFAULT_TIMEOUT_MS = 15_000;
const CLOSE_WAIT_MS = 2_000;
const CLOSE_POLL_MS = 50;
const DNS_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
/** Common multi-label public suffixes that must never be accepted as a single-site target. */
const PUBLIC_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk",
  "com.au", "net.au", "org.au",
  "co.jp", "ne.jp", "or.jp",
  "com.cn", "net.cn", "org.cn", "gov.cn",
  "com.hk", "com.tw", "com.sg", "co.kr", "com.br", "co.in", "co.nz", "co.za",
  "github.io", "pages.dev", "workers.dev", "vercel.app", "netlify.app",
  "herokuapp.com", "appspot.com", "amazonaws.com", "cloudfront.net", "azurewebsites.net",
]);

function isValidSiteHost(host: string): boolean {
  if (isIpOrLocalhost(host)) return true;
  if (!host.includes(".")) return false;
  return !PUBLIC_SUFFIXES.has(host);
}

/** Normalizes a bare domain (e.g. `x.com`, `.x.com`, `127.0.0.1:8080`) or explicit origin/URL (`https://x.com`). */
export function normalizeSiteTarget(raw: string): { domain: string; explicitOrigin?: string } | undefined {
  const s = raw.trim();
  if (!s || /[\s*\x00-\x1f\x7f]/.test(s)) return undefined;
  if (/^https?:\/\//i.test(s)) {
    try {
      const url = new URL(s);
      const host = url.hostname.toLowerCase();
      if (!host || (!DNS_HOST.test(host) && !host.startsWith("[")) || !isValidSiteHost(host)) return undefined;
      return { domain: host, explicitOrigin: url.origin };
    } catch {
      return undefined;
    }
  }
  const cleaned = s.replace(/^\.+/, "").toLowerCase();
  if (!cleaned || /[/?#@]/.test(cleaned)) return undefined;
  try {
    const url = new URL(`http://${cleaned}`);
    const host = url.hostname.toLowerCase();
    if (!host || (!DNS_HOST.test(host) && !host.startsWith("[")) || !isValidSiteHost(host)) return undefined;
    if (url.port) return { domain: host, explicitOrigin: url.origin };
    return { domain: host };
  } catch {
    return undefined;
  }
}

/** Whether `candidateHost` (optionally with a leading dot) is `domain` or a subdomain of `domain`. */
export function hostMatches(candidateHost: string, domain: string): boolean {
  const h = candidateHost.replace(/^\.+/, "").toLowerCase();
  return h === domain || h.endsWith(`.${domain}`);
}

export function isIpOrLocalhost(host: string): boolean {
  return host === "localhost" || /^\d+(?:\.\d+){3}$/.test(host) || host.includes(":");
}

interface TargetInfo {
  targetId: string;
  type: string;
  url?: string;
  browserContextId?: string;
}

interface Cookie {
  name: string;
  domain: string;
  path?: string;
  partitionKey?: { topLevelSite?: string; hasCrossSiteAncestor?: boolean };
}

export async function clearSite(upstream: string, req: ClearSiteRequest, options: ClearSiteOptions = {}): Promise<ClearSiteResult> {
  if (!Array.isArray(req.domains) || req.domains.length === 0 || req.domains.length > MAX_DOMAINS) {
    throw new ClearSiteError(400, `expected domains: non-empty array of at most ${MAX_DOMAINS} domains or origins`);
  }
  if (req.closeTabs !== undefined && typeof req.closeTabs !== "boolean") {
    throw new ClearSiteError(400, "closeTabs must be a boolean");
  }
  const normalized: { domain: string; explicitOrigin?: string }[] = [];
  const domains: string[] = [];
  const seenDomains = new Set<string>();
  for (const item of req.domains) {
    if (typeof item !== "string") throw new ClearSiteError(400, "each entry in domains must be a string");
    const parsed = normalizeSiteTarget(item);
    if (!parsed) throw new ClearSiteError(400, `invalid domain or origin: ${item}`);
    normalized.push(parsed);
    if (!seenDomains.has(parsed.domain)) {
      seenDomains.add(parsed.domain);
      domains.push(parsed.domain);
    }
  }
  const closeTabs = req.closeTabs ?? false;

  const collectFrames = (tree: any, out: { id: string; securityOrigin?: string }[]) => {
    if (!tree || typeof tree !== "object") return;
    if (typeof tree.frame?.id === "string") {
      out.push({ id: tree.frame.id, securityOrigin: typeof tree.frame.securityOrigin === "string" ? tree.frame.securityOrigin : undefined });
    }
    if (Array.isArray(tree.childFrames)) {
      for (const child of tree.childFrames) collectFrames(child, out);
    }
  };

  try {
    return await withBrowserCdp(
      upstream,
      async (send) => {
        const [ctxRes, targetsRes] = await Promise.all([
          send("Target.getBrowserContexts").catch(() => ({})),
          send("Target.getTargets"),
        ]);
        const defaultCtx = typeof ctxRes?.defaultBrowserContextId === "string" ? ctxRes.defaultBrowserContextId : undefined;
        if (!defaultCtx) {
          throw new ClearSiteError(500, "Chrome did not report defaultBrowserContextId");
        }
        const targetInfos: TargetInfo[] = Array.isArray(targetsRes?.targetInfos) ? targetsRes.targetInfos : [];
        const defaultPages = targetInfos.filter(
          (t) => t.type === "page" && (!t.browserContextId || t.browserContextId === defaultCtx),
        );

        const origins = new Set<string>();
        const storageKeys = new Set<string>();
        const matchingTabs: TargetInfo[] = [];
        for (const t of defaultPages) {
          if (!t.url || !/^https?:\/\//i.test(t.url)) continue;
          try {
            const u = new URL(t.url);
            if (domains.some((d) => hostMatches(u.hostname, d))) {
              origins.add(u.origin);
              matchingTabs.push(t);
            }
          } catch {
            // Skip unparseable URLs.
          }
        }

        // Refuse both closeTabs: true and closeTabs: false when a user is holding a matching tab.
        if (matchingTabs.some((t) => options.held?.(t.targetId))) {
          throw new ClearSiteError(409, "a matching tab is held by a user");
        }

        // Collect real frame origins and partitioned storage keys (e.g. embedded Arkose iframes) before closing tabs.
        for (const t of matchingTabs) {
          const attached = await send("Target.attachToTarget", { targetId: t.targetId, flatten: true }).catch(() => undefined);
          const tabSession = attached?.sessionId;
          if (typeof tabSession !== "string") continue;
          try {
            const treeRes = await send("Page.getFrameTree", undefined, tabSession).catch(() => undefined);
            const frames: { id: string; securityOrigin?: string }[] = [];
            collectFrames(treeRes?.frameTree, frames);
            for (const f of frames) {
              if (f.securityOrigin && /^https?:\/\//i.test(f.securityOrigin)) {
                try {
                  const u = new URL(f.securityOrigin);
                  if (domains.some((d) => hostMatches(u.hostname, d))) origins.add(u.origin);
                } catch {
                  // Ignore unparseable securityOrigin.
                }
              }
              const keyRes = await send("Storage.getStorageKeyForFrame", { frameId: f.id }, tabSession).catch(() => undefined);
              if (typeof keyRes?.storageKey === "string" && keyRes.storageKey) storageKeys.add(keyRes.storageKey);
            }
          } finally {
            await send("Target.detachFromTarget", { sessionId: tabSession }).catch(() => undefined);
          }
        }

        const closedIds = new Set<string>();
        if (closeTabs && matchingTabs.length) {
          for (const t of matchingTabs) {
            await send("Target.closeTarget", { targetId: t.targetId });
            closedIds.add(t.targetId);
          }
          // Wait for closed tabs to disappear so unload/pagehide handlers finish before clearing storage.
          const deadline = Date.now() + CLOSE_WAIT_MS;
          while (Date.now() < deadline) {
            const nowTargets = await send("Target.getTargets").catch(() => undefined);
            const liveIds = new Set<string>(
              (Array.isArray(nowTargets?.targetInfos) ? nowTargets.targetInfos : []).map((t: TargetInfo) => t.targetId),
            );
            if ([...closedIds].every((id) => !liveIds.has(id))) break;
            await Bun.sleep(CLOSE_POLL_MS);
          }
        }

        const cookieRes = await send("Storage.getCookies", { browserContextId: defaultCtx });
        const allCookies: Cookie[] = Array.isArray(cookieRes?.cookies) ? cookieRes.cookies : [];
        const matchingCookies: Cookie[] = [];
        for (const c of allCookies) {
          if (typeof c.domain !== "string" || typeof c.name !== "string") continue;
          const hostMatched = domains.some((d) => hostMatches(c.domain, d));
          let partitionMatched = false;
          if (!hostMatched && typeof c.partitionKey?.topLevelSite === "string") {
            try {
              const topHost = new URL(c.partitionKey.topLevelSite).hostname;
              partitionMatched = domains.some((d) => hostMatches(topHost, d));
            } catch {
              // Ignore non-URL partitionKey.
            }
          }
          if (!hostMatched && !partitionMatched) continue;
          matchingCookies.push(c);
          if (hostMatched) {
            const cookieHost = c.domain.replace(/^\.+/, "").toLowerCase();
            if (cookieHost) {
              origins.add(`https://${cookieHost}`);
              origins.add(`http://${cookieHost}`);
            }
          }
        }

        for (const { domain, explicitOrigin } of normalized) {
          if (explicitOrigin) {
            origins.add(explicitOrigin);
          } else {
            origins.add(`https://${domain}`);
            origins.add(`http://${domain}`);
            if (!isIpOrLocalhost(domain) && !domain.startsWith("www.")) {
              origins.add(`https://www.${domain}`);
            }
          }
        }

        // Add pairwise partitioned storage keys (e.g. arkoselabs.com embedded under x.com) even when no tab was open.
        for (const origin of origins) {
          let originHost: string;
          try {
            originHost = new URL(origin).hostname.toLowerCase();
          } catch {
            continue;
          }
          for (const d of domains) {
            if (originHost === d) continue;
            storageKeys.add(`${origin}/^0https://${d}`);
            if (origin.startsWith("http://")) storageKeys.add(`${origin}/^0http://${d}`);
          }
        }

        // Always create a dedicated temporary about:blank helper target in the default profile so we never borrow
        // a discarded or user-owned tab, and always close it in finally (even if attach throws).
        const created = await send("Target.createTarget", { url: "about:blank", background: true });
        const tempTargetId: string = created.targetId;
        try {
          const { sessionId } = await send("Target.attachToTarget", { targetId: tempTargetId, flatten: true });
          try {
            for (const origin of origins) {
              await send("Storage.clearDataForOrigin", { origin, storageTypes: "all" }, sessionId);
            }
            for (const storageKey of storageKeys) {
              await send("Storage.clearDataForStorageKey", { storageKey, storageTypes: "all" }, sessionId).catch(() => undefined);
            }
            for (const c of matchingCookies) {
              await send(
                "Network.deleteCookies",
                {
                  name: c.name,
                  domain: c.domain,
                  ...(c.path !== undefined ? { path: c.path } : {}),
                  ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}),
                },
                sessionId,
              );
            }
          } finally {
            await send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
          }
        } finally {
          await send("Target.closeTarget", { targetId: tempTargetId }).catch(() => undefined);
        }

        const tabsClosed = closedIds.size;
        const cookiesDeleted = matchingCookies.length;
        count("site.cleared");
        if (tabsClosed) count("site.tabs.closed", tabsClosed);
        if (cookiesDeleted) count("site.cookies.deleted", cookiesDeleted);
        options.log?.(
          `clear-site: ${domains.length} domain(s), ${tabsClosed} tab(s) closed, ${origins.size} origin(s), ${storageKeys.size} storage key(s), ${cookiesDeleted} cookie(s) deleted`,
        );
        return { ok: true, domains, tabsClosed, originsCleared: origins.size, storageKeysCleared: storageKeys.size, cookiesDeleted };
      },
      options.timeout ?? DEFAULT_TIMEOUT_MS,
    );
  } catch (error) {
    if (error instanceof ClearSiteError) throw error;
    if (error instanceof BrowserUnreachableError) throw new ClearSiteError(502, "Chrome is not reachable");
    throw error;
  }
}
