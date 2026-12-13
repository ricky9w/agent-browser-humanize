import type { Cdp, Clock } from "../src/humanize.ts";
import type { Rect } from "../src/motion.ts";

/** Deterministic random numbers (mulberry32). */
export function seeded(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A clock whose sleep advances time instantly. */
export function fakeClock(seed = 1): Clock & { time: number; slept: number[] } {
  const clock = {
    time: 1000,
    slept: [] as number[],
    now: () => clock.time,
    sleep: async (ms: number) => {
      clock.slept.push(ms);
      clock.time += ms;
    },
    random: seeded(seed),
  };
  return clock;
}

export interface Element {
  id: number;
  rect: Rect;
  nodeName?: string;
  attributes?: string[];
  value?: string;
  readonly?: boolean;
  disabled?: boolean;
  focused?: boolean;
  focusable?: boolean;
  contentEditable?: boolean;
}

export interface Sent {
  method: string;
  params: Record<string, any>;
  at: number;
}

/** A fake page: hit tests and box models come from a list of elements (last one on top). */
export function fakePage(
  clock: Clock,
  elements: Element[],
  { width = 1200, height = 800, contentHeight = 3000, wheelScrollsPage = true, panel = undefined as Rect | undefined } = {},
) {
  const sent: Sent[] = [];
  const scroll = { x: 0, y: 0 };
  let focusedId: number | undefined = elements.find((e) => e.focused)?.id;
  const viewRect = (r: Rect): Rect => ({ left: r.left - scroll.x, top: r.top - scroll.y, right: r.right - scroll.x, bottom: r.bottom - scroll.y });
  const quad = (r: Rect) => [r.left, r.top, r.right, r.top, r.right, r.bottom, r.left, r.bottom];
  const cdp: Cdp = {
    async send(method, params = {}) {
      sent.push({ method, params: params as Record<string, any>, at: clock.now() });
      const p = params as Record<string, any>;
      switch (method) {
        case "DOM.getNodeForLocation": {
          if (!Number.isInteger(p.x) || !Number.isInteger(p.y)) throw new Error("Invalid parameters");
          const hit = elements.findLast((e) => {
            const r = viewRect(e.rect);
            return p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
          });
          if (!hit) throw new Error("No node found at given location");
          return { backendNodeId: hit.id, frameId: "F" };
        }
        case "DOM.getBoxModel": {
          const e = elements.find((e) => e.id === p.backendNodeId)!;
          const r = viewRect(e.rect);
          return { model: { content: quad(r), border: quad(r) } };
        }
        case "DOM.describeNode": {
          const e = elements.find((e) => `obj-${e.id}` === p.objectId || e.id === p.backendNodeId)!;
          return { node: { backendNodeId: e.id, nodeName: e.nodeName ?? "DIV", attributes: e.attributes ?? [] } };
        }
        case "DOM.focus": {
          const e = elements.find((e) => `obj-${e.id}` === p.objectId || e.id === p.backendNodeId);
          if (!e || e.disabled || e.focusable === false) throw new Error("Element is not focusable");
          focusedId = e.id;
          return {};
        }
        case "Accessibility.getPartialAXTree": {
          const e = elements.find((e) => `obj-${e.id}` === p.objectId || e.id === p.backendNodeId);
          if (!e || (e.value === undefined && e.readonly === undefined && e.contentEditable === undefined && e.disabled === undefined && e.focusable === undefined && e.focused === undefined)) return {};
          const editable = e.contentEditable ? "richtext" : "plaintext";
          return {
            nodes: [
              {
                role: { value: e.contentEditable ? "generic" : "textbox" },
                ...(e.value ? { value: { type: "string", value: e.value } } : {}),
                properties: [
                  { name: "editable", value: { type: "token", value: editable } },
                  { name: "readonly", value: { type: "boolean", value: !!e.readonly } },
                  { name: "disabled", value: { type: "boolean", value: !!e.disabled } },
                  { name: "focused", value: { type: "boolean", value: focusedId === e.id } },
                ],
              },
            ],
          };
        }
        case "Page.getLayoutMetrics":
          return {
            cssLayoutViewport: { pageX: scroll.x, pageY: scroll.y, clientWidth: width, clientHeight: height },
            cssContentSize: { x: 0, y: 0, width, height: contentHeight },
          };
        case "Input.dispatchMouseEvent": {
          if (p.type === "mousePressed") {
            const hit = elements.findLast((e) => {
              const r = viewRect(e.rect);
              return p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
            });
            if (hit && !hit.disabled && hit.focusable !== false && (hit.nodeName === "INPUT" || hit.nodeName === "TEXTAREA" || hit.contentEditable)) {
              focusedId = hit.id;
            }
          }
          const overPanel = panel && p.x >= panel.left && p.x <= panel.right && p.y >= panel.top && p.y <= panel.bottom;
          if (p.type === "mouseWheel" && wheelScrollsPage && !overPanel) scroll.y = Math.min(Math.max(scroll.y + p.deltaY, 0), contentHeight - height);
          return {};
        }
        default:
          return {};
      }
    },
  };
  return { cdp, sent, scroll, get focusedId() { return focusedId; }, set focusedId(id: number | undefined) { focusedId = id; } };
}

export const ofType = (sent: Sent[], method: string, type?: string) =>
  sent.filter((s) => s.method === method && (type === undefined || s.params.type === type));
