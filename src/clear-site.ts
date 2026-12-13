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
const DNS_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/** Normalizes a bare domain (e.g. `x.com`, `.x.com`, `127.0.0.1:8080`) or explicit origin/URL (`https://x.com`). */
export function normalizeSiteTarget(raw: string): { domain: string; explicitOrigin?: string } | undefined {
  const s = raw.trim();
  if (!s || /[\s*\x00-\x1f\x7f]/.test(s)) return undefined;
  if (/^https?:\/\//i.test(s)) {
    try {
      const url = new URL(s);
      const host = url.hostname.toLowerCase();
      if (!host || (!DNS_HOST.test(host) && !host.startsWith("["))) return undefined;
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
    if (!host || (!DNS_HOST.test(host) && !host.startsWith("["))) return undefined;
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
  const closeTabs = req.closeTabs ?? true;

  try {
    return await withBrowserCdp(
      upstream,
      async (send) => {
        const [ctxRes, targetsRes] = await Promise.all([
          send("Target.getBrowserContexts").catch(() => ({})),
          send("Target.getTargets"),
        ]);
        const defaultCtx = typeof ctxRes?.defaultBrowserContextId === "string" ? ctxRes.defaultBrowserContextId : undefined;
        const targetInfos: TargetInfo[] = Array.isArray(targetsRes?.targetInfos) ? targetsRes.targetInfos : [];
        const defaultPages = targetInfos.filter(
          (t) => t.type === "page" && (!defaultCtx || !t.browserContextId || t.browserContextId === defaultCtx),
        );

        const origins = new Set<string>();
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

        if (closeTabs && matchingTabs.some((t) => options.held?.(t.targetId))) {
          throw new ClearSiteError(409, "a matching tab is held by a user");
        }

        const closedIds = new Set<string>();
        if (closeTabs) {
          for (const t of matchingTabs) {
            await send("Target.closeTarget", { targetId: t.targetId });
            closedIds.add(t.targetId);
          }
        }

        const cookieRes = await send("Storage.getCookies", defaultCtx ? { browserContextId: defaultCtx } : undefined);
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

        // Chrome requires a page target session for Storage.clearDataForOrigin and Network.deleteCookies.
        let helperTargetId = defaultPages.find((t) => !closedIds.has(t.targetId))?.targetId;
        let tempTargetId: string | undefined;
        if (!helperTargetId) {
          const created = await send("Target.createTarget", { url: "about:blank", background: true });
          helperTargetId = created.targetId;
          tempTargetId = helperTargetId;
        }
        const { sessionId } = await send("Target.attachToTarget", { targetId: helperTargetId, flatten: true });
        try {
          for (const origin of origins) {
            await send("Storage.clearDataForOrigin", { origin, storageTypes: "all" }, sessionId);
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
          if (tempTargetId) await send("Target.closeTarget", { targetId: tempTargetId }).catch(() => undefined);
        }

        const tabsClosed = closedIds.size;
        const cookiesDeleted = matchingCookies.length;
        count("site.cleared");
        if (tabsClosed) count("site.tabs.closed", tabsClosed);
        if (cookiesDeleted) count("site.cookies.deleted", cookiesDeleted);
        options.log?.(
          `clear-site: ${domains.length} domain(s), ${tabsClosed} tab(s) closed, ${origins.size} origin(s), ${cookiesDeleted} cookie(s) deleted`,
        );
        return { ok: true, domains, tabsClosed, originsCleared: origins.size, cookiesDeleted };
      },
      options.timeout,
    );
  } catch (error) {
    if (error instanceof ClearSiteError) throw error;
    if (error instanceof BrowserUnreachableError) throw new ClearSiteError(502, "Chrome is not reachable");
    throw error;
  }
}
