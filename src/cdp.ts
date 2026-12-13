// Minimal one-shot browser-level CDP client for control operations (clear-site and ephemeral browser contexts).
// Message bodies are never logged or placed into error messages.

export type BrowserSend = (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<any>;

export class BrowserUnreachableError extends Error {
  constructor(message = "Chrome is not reachable") {
    super(message);
  }
}

/**
 * Opens a short-lived DevTools WebSocket to Chrome's browser endpoint (`/json/version`), runs `fn`, and closes the
 * socket afterwards. Throws `BrowserUnreachableError` when Chrome cannot be reached before any command runs.
 */
export async function withBrowserCdp<T>(upstream: string, fn: (send: BrowserSend) => Promise<T>, timeout = 5000): Promise<T> {
  let wsPath: string;
  try {
    const res = await fetch(`http://${upstream}/json/version`, { signal: AbortSignal.timeout(timeout) });
    if (!res.ok) throw new BrowserUnreachableError();
    const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl?: unknown };
    if (typeof webSocketDebuggerUrl !== "string") throw new BrowserUnreachableError();
    wsPath = new URL(webSocketDebuggerUrl).pathname;
  } catch (error) {
    if (error instanceof BrowserUnreachableError) throw error;
    throw new BrowserUnreachableError();
  }

  const ws = new WebSocket(`ws://${upstream}${wsPath}`);
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  let nextId = 1;
  let closed = false;

  const failAll = (error: Error) => {
    if (closed) return;
    closed = true;
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  };

  ws.onmessage = (event) => {
    let msg: any;
    try {
      msg = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString());
    } catch {
      return;
    }
    if (typeof msg?.id !== "number") return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(`CDP error ${msg.error.code}`));
    else p.resolve(msg.result ?? {});
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.close();
        reject(new BrowserUnreachableError());
      }, timeout);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new BrowserUnreachableError());
      };
      ws.onclose = () => {
        clearTimeout(timer);
        reject(new BrowserUnreachableError());
      };
    });
  } catch (error) {
    failAll(error instanceof Error ? error : new BrowserUnreachableError());
    throw error instanceof BrowserUnreachableError ? error : new BrowserUnreachableError();
  }

  ws.onclose = () => failAll(new Error("CDP connection closed"));

  const send: BrowserSend = (method, params, sessionId) => {
    if (closed) return Promise.reject(new Error("CDP connection closed"));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, timeout);
      const settle = <V>(f: (value: V) => void) => (value: V) => {
        clearTimeout(timer);
        f(value);
      };
      pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      ws.send(JSON.stringify({ id, method, ...(params ? { params } : {}), ...(sessionId ? { sessionId } : {}) }));
    });
  };

  try {
    return await fn(send);
  } finally {
    failAll(new Error("CDP connection closed"));
    ws.close();
  }
}
