#!/usr/bin/env bun
// Integration test against a real Chrome: drives agent-browser through the proxy (started here) on test/probe.html
// and checks that agent tabs stay in the background, focus emulation, two sessions at once, a session's tab after
// another session ended, dialogs, what the page receives, Runtime hiding, and the runtime command.
//
// By default it launches a Chrome of its own with a temporary profile and a free debugging port, and at the end quits
// it and deletes the profile. --upstream attaches to a running Chrome instead (advanced use): the test then opens tabs
// in that browser (one of its own, for a while a second one, a few for extra sessions and a control tab straight on
// Chrome) and closes them again. --external also runs a public bot detector (rebrowser).
// usage: bun test/integration.ts [--chrome <path>] [--headless] [--upstream <host:port>] [--session <name>] [--external]
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { macOSBrowser } from "../src/platform.ts";
import { until } from "./until.ts";

const { values: opt } = parseArgs({
  options: {
    chrome: { type: "string" },
    headless: { type: "boolean", default: false },
    upstream: { type: "string" },
    session: { type: "string", default: "abh-test-int" },
    external: { type: "boolean", default: false },
  },
});
const session = opt.session!;
const root = join(import.meta.dir, "..");
const work = mkdtempSync(join(tmpdir(), "abh-int-"));
// agent-browser keeps its session files and daemon sockets here, not in the user's ~/.agent-browser.
const sessions = join(work, "s");
mkdirSync(sessions);
// A throwaway agent-browser config: dialogs are left to the test (as recommended with the proxy), no plugins.
const config = join(work, "agent-browser.json");
writeFileSync(config, JSON.stringify({ noAutoDialog: true, noWebmcp: true }));
const agentBrowser = process.env.AGENT_BROWSER_HUMANIZE_AGENT_BROWSER || "agent-browser";
// No inherited agent-browser or proxy settings, except which agent-browser to run.
const env: Record<string, string | undefined> = { ...process.env };
for (const name of Object.keys(env)) if (name.startsWith("AGENT_BROWSER_") && name !== "AGENT_BROWSER_HUMANIZE_AGENT_BROWSER") delete env[name];
Object.assign(env, { AGENT_BROWSER_PIN_TAB: "1", AGENT_BROWSER_CONFIG: config, AGENT_BROWSER_SOCKET_DIR: sessions });

// --- harness -------------------------------------------------------------------------------------------------------
type Ev = Record<string, any>;
const reports = new Map<string, any>();
/** How many reports each page has sent. */
const reported = new Map<string, number>();
const probe = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/report") {
      const r = (await req.json()) as { tag: string };
      reports.set(r.tag, r);
      reported.set(r.tag, (reported.get(r.tag) ?? 0) + 1);
      return new Response("ok");
    }
    if (url.pathname === "/probe.html") return new Response(Bun.file(join(import.meta.dir, "probe.html")));
    return new Response("not found", { status: 404 });
  },
});
/** Chrome's DevTools endpoint and the proxy's port, once started. */
let upstream = opt.upstream ?? "";
let port = "";
let chrome: Bun.Subprocess | undefined;
let proxy: Bun.Subprocess | undefined;
let proxyLog = "";

/** Chrome's executable: --chrome, CHROME_PATH, or where Chrome is usually installed. */
function chromePath(): string {
  const given = opt.chrome || process.env.CHROME_PATH;
  if (given) return given;
  const found =
    process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path) => existsSync(path))
      : ["google-chrome", "google-chrome-stable", "chromium"].map((name) => Bun.which(name)).find(Boolean);
  if (!found) throw new Error("Chrome not found: pass --chrome <path> or set CHROME_PATH");
  return found;
}

/** Starts a Chrome of the test's own: a temporary profile, never the user's, and a free debugging port. */
async function launchChrome() {
  const profile = join(work, "chrome");
  const flags = [`--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check"];
  chrome = Bun.spawn([chromePath(), ...flags, ...(opt.headless ? ["--headless"] : []), "about:blank"], { stdout: "ignore", stderr: "ignore" });
  // Chrome writes the port it picked, and the browser endpoint's path, to DevToolsActivePort in the profile.
  const found = await until(async () => {
    if (chrome!.exitCode !== null) throw new Error(`Chrome exited with code ${chrome!.exitCode} before opening its debugging port`);
    const active = await Bun.file(join(profile, "DevToolsActivePort")).text().catch(() => "");
    return /^(\d+)\n\/devtools\/browser\//.exec(active)?.[1];
  }, "Chrome's debugging port", 30_000);
  return `127.0.0.1:${found}`;
}

/** Starts the proxy on a free port; returns the port it reports. */
async function startProxy() {
  proxy = Bun.spawn([process.execPath, join(root, "src/cli.ts"), "serve", "--port", "0", "--upstream", upstream], { env, stdout: "pipe", stderr: "pipe" });
  for (const stream of [proxy.stdout, proxy.stderr] as ReadableStream<Uint8Array>[]) {
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) proxyLog += decoder.decode(chunk, { stream: true });
    })();
  }
  return until(() => {
    if (proxy!.exitCode !== null) throw new Error(`the proxy did not start: ${proxyLog.trim()}`);
    return /listening on 127\.0\.0\.1:(\d+)/.exec(proxyLog)?.[1];
  }, "the proxy to listen", 10_000);
}

async function run(cmd: string[], extraEnv: Record<string, string> = {}) {
  const t = performance.now();
  const p = Bun.spawn(cmd, { env: { ...env, ...extraEnv }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out: (out + err).trim(), code, ms: performance.now() - t };
}
const abAs = (name: string, ...args: string[]) => run([agentBrowser, "--session", name, "--cdp", port, ...args]);
const ab = (...args: string[]) => abAs(session, ...args);
const pinnedTab = async (name = session) => ((await Bun.file(join(sessions, `${name}.target`)).json().catch(() => ({}))) as { targetId?: string }).targetId;
const runtime = (mode: string, name = session, extraEnv?: Record<string, string>) =>
  run([process.execPath, join(root, "src/cli.ts"), "runtime", mode, name], { AGENT_BROWSER_HUMANIZE_PORT: port, ...extraEnv });
const health = async () => (await fetch(`http://127.0.0.1:${port}/__humanize/health`)).json() as Promise<any>;
/**
 * The page's state as it reports it, never an older report than the call. A check about what a page does over
 * time (frame rate, timers, detections) gives `watch`, the real time the page is left to run first: here the
 * passing of time is what is measured, in a real browser, and nothing signals its end. Without `watch` the call
 * only waits for the page's next reports: the second one after the call was built after it for certain.
 */
const report = async (tag: string, watch = 0) => {
  if (watch) await Bun.sleep(watch);
  const since = reported.get(tag) ?? 0;
  await until(() => (reported.get(tag) ?? 0) >= since + 2, `a new report from ${tag}`, 10_000);
  return reports.get(tag);
};
const probeUrl = (tag: string) => `http://127.0.0.1:${probe.port}/probe.html?tag=${tag}`;

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
const stats = (xs: number[]) => {
  const sorted = [...xs].sort((a, b) => a - b), mean = xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
  return { min: sorted[0] ?? NaN, max: sorted.at(-1) ?? NaN, mean, text: `min ${sorted[0]?.toFixed(1)} mean ${mean.toFixed(1)} max ${sorted.at(-1)?.toFixed(1)}` };
};
/**
 * Whether the times a real page measured lie in a range, but for one in ten of them (at least one). The planned
 * times are checked exactly on a simulated clock in the unit tests; here a stalled frame or a busy machine
 * stretches a sample or two, which is no fault of the proxy, while a wrong rule moves all of them.
 */
const mostly = (xs: number[], low: number, high: number) =>
  xs.length > 0 && xs.filter((x) => x < low || x > high).length <= Math.max(1, Math.floor(xs.length / 10));
const after = (events: Ev[], i: number, pred: (e: Ev) => boolean) => events.slice(i + 1).find(pred);
/** A CDP connection straight to Chrome, without the proxy. */
async function direct() {
  const { webSocketDebuggerUrl } = (await (await fetch(`http://${upstream}/json/version`)).json()) as { webSocketDebuggerUrl: string };
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
  let id = 0;
  const pending = new Map<number, (m: any) => void>();
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    pending.get(m.id)?.(m);
    pending.delete(m.id);
  };
  const send = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<any>((resolve, reject) => {
      pending.set(++id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  return { send, close: () => ws.close() };
}
/** A PNG file's size, as "<width>x<height>, <bytes> bytes", when it is one of at least 200x200 pixels. */
async function png(path: string) {
  const bytes = new Uint8Array(await Bun.file(path).arrayBuffer().catch(() => new ArrayBuffer(0)));
  if (bytes.length < 24 || Buffer.from(bytes.subarray(0, 8)).toString("latin1") !== "\x89PNG\r\n\x1a\n") return undefined;
  const view = new DataView(bytes.buffer), width = view.getUint32(16), height = view.getUint32(20);
  return width >= 200 && height >= 200 ? `${width}x${height}, ${bytes.length} bytes` : undefined;
}
const seen = (r: any) => `${r.visible ? "visible" : "hidden"}, ${r.focused ? "focused" : "not focused"}, ${r.fps} fps`;

/** Typed keystrokes in a slice of events: key-downs other than Shift and the select-all/Backspace of the clear. */
function typing(events: Ev[]) {
  const downs = events.filter((e) => e.type === "keydown" && !["Shift", "Meta", "Control", "Backspace"].includes(e.key) && !e.meta && !e.ctrl);
  const holds: number[] = [];
  let rollovers = 0;
  for (const d of downs) {
    const up = after(events, events.indexOf(d), (e) => e.type === "keyup" && e.code === d.code);
    const next = downs[downs.indexOf(d) + 1];
    if (!up) continue;
    if (next && up.t > next.t) rollovers++;
    else holds.push(up.t - d.t);
  }
  const span = downs.length > 1 ? (downs.at(-1)!.t - downs[0]!.t) / 1000 : NaN;
  return { downs, holds, rollovers, cps: (downs.length - 1) / span, shifts: events.filter((e) => e.type === "keydown" && e.key === "Shift") };
}

// --- tests ---------------------------------------------------------------------------------------------------------
async function selfCheck() {
  console.log("\n# agent-browser self-check");
  const status = (await health()).agentBrowser;
  await until(() => /page functions/.test(proxyLog), "the proxy's check of agent-browser", 10_000).catch(() => undefined);
  check(
    "health and log: all recognized page functions found in agent-browser",
    !!status?.recognizers && Object.values(status.recognizers).every(Boolean) && /recognized page functions found/.test(proxyLog) && !proxyLog.includes("WARNING"),
    JSON.stringify(status),
  );
}

async function foreground() {
  console.log("\n# agent tabs stay in the background");
  // A control tab opened in front straight on Chrome has the focus, and document.hasFocus() in it says whether it
  // keeps it. It opens before the session connects: a connected agent-browser enables Page on new tabs, and the proxy
  // would then emulate focus there.
  const cdp = await direct();
  const name = `${session}-fg`;
  const opened: string[] = [], tabs: string[] = [];
  const open = async () => {
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    opened.push(targetId);
    return targetId as string;
  };
  try {
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: await open(), flatten: true });
    const focused = async () => {
      // Chrome moves focus some time after the command that would take it, and says nothing when it does not:
      // real time has to pass before the control tab is asked.
      await Bun.sleep(300);
      return (await cdp.send("Runtime.evaluate", { expression: "document.hasFocus()", returnByValue: true }, sessionId)).result.value === true;
    };
    const steps: [string, boolean][] = [["opened", await focused()]];
    await abAs(name, "open", probeUrl(`fg-${Date.now()}`));
    tabs.push((await pinnedTab(name))!);
    steps.push(["session's first tab", await focused()]);
    await abAs(name, "tab", "new", probeUrl(`fg2-${Date.now()}`));
    tabs.push((await pinnedTab(name))!);
    steps.push(["tab new", await focused()]);
    await abAs(name, "tab", tabs[0]!);
    steps.push(["tab switch", await focused()]);
    // The control tab is a valid observable only if a tab opened in front straight on Chrome takes its focus.
    await open();
    const taken = !(await focused());
    const detail = `control tab focused: ${steps.map(([step, f]) => `${step} ${f}`).join(", ")}; a foreground tab took the focus: ${taken}`;
    if (steps[0]![1] && taken) check("opening and switching session tabs leaves Chrome's focused tab alone", steps.every(([, f]) => f) && tabs[0] !== tabs[1], detail);
    else console.log(`SKIP  Chrome's focused tab is not observable  (${detail})`);
  } finally {
    for (const id of tabs.toReversed()) await abAs(name, "tab", "close", id);
    await abAs(name, "close");
    for (const id of [...opened, ...tabs]) await cdp.send("Target.closeTarget", { targetId: id }).catch(() => undefined);
    cdp.close();
  }
}

async function focusEmulation() {
  console.log("\n# focus emulation");
  const tag = `seen-${Date.now()}`;
  await ab("open", probeUrl(tag));
  const r = await report(tag, 2500);
  check("the session's tab is visible, focused and rendering", r.visible && r.focused && r.fps > 30, seen(r));
}

async function parallel() {
  console.log("\n# two sessions at once");
  const names = [`${session}-a`, `${session}-b`];
  const texts = ["Alex.Morgan+parallel@example.org", "Sam Rivera, 42 Elm Street, Springfield"];
  const tags = names.map((_, i) => `par${i}-${Date.now()}`);
  try {
    await Promise.all(names.map((name, i) => abAs(name, "open", probeUrl(tags[i]!))));
    const before = await Promise.all(tags.map(async (tag) => structuredClone(await report(tag, 1500))));
    const work = async (name: string, text: string) => {
      const t = performance.now();
      for (const args of [["click", "#btn"], ["fill", "#name", text], ["click", "#btn"]]) await abAs(name, ...args);
      return performance.now() - t;
    };
    const times = await Promise.all(names.map((name, i) => work(name, texts[i]!)));
    const reports = await Promise.all(tags.map((tag) => report(tag, 1200)));
    const sessionEvents = reports.map((r, i) => r.events.slice(before[i].events.length) as Ev[]);
    reports.forEach((r, i) => {
      const samples: Ev[] = r.samples.slice(before[i].samples.length), changes: Ev[] = r.changes.slice(before[i].changes.length);
      const ev = sessionEvents[i]!;
      check(
        `session ${i + 1}: visible and focused throughout`,
        samples.length > 0 && samples.every((x) => x.visible && x.focused) && !changes.some((c) => c.type === "hidden" || c.type === "blur"),
        `${samples.length} samples, fps ${stats(samples.map((x) => x.fps)).text}, changes [${changes.map((c) => c.type).join(",")}]`,
      );
      const presses = ev.filter((e) => e.type === "mousedown").length, keys = typing(ev).downs.length;
      check(
        `session ${i + 1}: trusted input, right value`,
        ev.every((e) => e.trusted) && presses === 3 && keys === texts[i]!.length && r.values.name === texts[i],
        `${presses} clicks, ${keys} key-downs, ${ev.length} events`,
      );
    });
    // Neither session waits for the other's fill action: on a shared wall clock (performance.timeOrigin + timeStamp),
    // each session's input events interleave strictly inside the other session's fill keystroke span.
    const [aEv, bEv] = sessionEvents as [Ev[], Ev[]];
    const [aKeys, bKeys] = [typing(aEv).downs, typing(bEv).downs];
    const aFirstKey = aKeys[0]?.at ?? NaN, aLastKey = aKeys.at(-1)?.at ?? NaN;
    const bFirstKey = bKeys[0]?.at ?? NaN, bLastKey = bKeys.at(-1)?.at ?? NaN;
    const bInA = bEv.filter((e) => e.at > aFirstKey && e.at < aLastKey).length;
    const aInB = aEv.filter((e) => e.at > bFirstKey && e.at < bLastKey).length;
    check(
      "both at once: sessions interleave input events inside each other's fill action",
      aKeys.length > 0 && bKeys.length > 0 && bInA > 0 && aInB > 0,
      `sessions ${times.map((t) => (t / 1000).toFixed(1)).join(" s, ")} s, B events during A fill=${bInA}, A events during B fill=${aInB}`,
    );
  } finally {
    for (const name of names) {
      await abAs(name, "tab", "close");
      await abAs(name, "close");
    }
  }
}

async function otherSessionEnds() {
  console.log("\n# a session's tab after another session ended");
  // B connects first, so its agent-browser also enables Page on A's tab when A opens it. If client sessions emulated
  // focus themselves, B ending would take the focus from A's tab: Chrome clears a page's focus flag when any session
  // that set it detaches.
  const [a, b] = [`${session}-keep-a`, `${session}-keep-b`];
  const tag = `keep-${Date.now()}`;
  const text = "Kim O'Hara";
  const open = new Set<string>();
  try {
    for (const [name, t] of [[b, `${tag}-b`], [a, tag]] as const) {
      open.add(name);
      await abAs(name, "open", probeUrl(t));
    }
    const before = structuredClone(await report(tag, 1500));
    await abAs(b, "tab", "close");
    await abAs(b, "close");
    open.delete(b);
    const ended = structuredClone(await report(tag, 300));
    const r = structuredClone(await report(tag, 2500));
    const samples: Ev[] = r.samples.slice(ended.samples.length), changes: Ev[] = r.changes.slice(before.changes.length);
    check(
      "A's tab still visible and focused after session B ended",
      before.visible && before.focused && samples.length >= 2 && samples.every((x) => x.visible && x.focused) && !changes.some((c) => c.type === "hidden" || c.type === "blur"),
      `before: ${seen(before)}; after: ${samples.map((x) => `${x.visible ? "visible" : "hidden"}/${x.focused ? "focused" : "not focused"}`).join(", ")}; changes [${changes.map((c) => c.type).join(",")}]`,
    );
    await abAs(a, "click", "#btn");
    await abAs(a, "fill", "#name", text);
    const r2 = await report(tag, 1200);
    const ev: Ev[] = r2.events.slice(r.events.length);
    const presses = ev.filter((e) => e.type === "mousedown").length, keys = typing(ev).downs.length;
    check(
      "A still clicks and fills after session B ended: trusted, right value",
      ev.length > 0 && ev.every((e) => e.trusted) && presses === 2 && keys === text.length && r2.values.name === text && r2.focused,
      `${presses} clicks, ${keys} key-downs, ${ev.length} events, value ${r2.values.name === text ? "right" : "wrong"}, page ${seen(r2)}`,
    );
  } finally {
    for (const name of open) {
      await abAs(name, "tab", "close");
      await abAs(name, "close");
    }
  }
}

async function endedSessions() {
  console.log("\n# tabs of sessions that end");
  const pages = async () =>
    ((await (await fetch(`http://${upstream}/json/list`)).json()) as { id: string; type: string }[]).filter((t) => t.type === "page").map((t) => t.id);
  /** Whether all of `ids` are gone within `ms`; the proxy checks 3 s after a session's connection closes. */
  const gone = (ids: string[], ms = 10_000) =>
    until(async () => (await pages()).every((id) => !ids.includes(id)), "the tabs to close", ms).then(() => true, () => false);
  const [done, idle] = [`${session}-done`, `${session}-idle`];
  const tag = `ended-${Date.now()}`;
  await abAs(done, "open", probeUrl(`${tag}-a`));
  const first = await pinnedTab(done);
  await abAs(done, "tab", "new", probeUrl(`${tag}-b`));
  const second = await pinnedTab(done);
  await abAs(done, "close");
  const both = [first, second].filter((id): id is string => Boolean(id));
  check("the tabs of a session that ended with close are closed, the one it switched away from too", both.length === 2 && first !== second && (await gone(both)));

  // An idle shutdown leaves the binding pinned: the session can come back to its tab.
  await abAs(idle, "--idle-timeout", "2s", "open", probeUrl(`${tag}-c`));
  const tab = await pinnedTab(idle);
  // Nothing is to happen to the tab, so there is no event to wait for: agent-browser's daemon shuts down after
  // 2 s idle, and the proxy looks at the tabs 3 s after its connection closed. 7 s outlasts both.
  await Bun.sleep(7000);
  const kept = Boolean(tab && (await pages()).includes(tab));
  const back = await abAs(idle, "get", "url");
  check("a session that shut down idle keeps its tab and comes back to it", kept && back.code === 0 && (await pinnedTab(idle)) === tab, back.out.slice(0, 120));
  await abAs(idle, "close");
  check("and its tab is closed once it ends with close", Boolean(tab) && (await gone([tab!])));

  // A named owner: the tab its page opens is its own too, and the end of its lease closes both.
  const owned = `${session}-owned`;
  const asOwner = (...args: string[]) => run([agentBrowser, "--session", owned, "--cdp", port, ...args], { AGENT_BROWSER_CDP_HEADERS: JSON.stringify({ "X-Humanize-Owner": owned }) });
  const before = await pages();
  await asOwner("open", `data:text/html,<a id=l target=_blank href="${probeUrl(`${tag}-d`)}">open</a>`);
  await asOwner("click", "#l");
  const mine = await until(async () => {
    const opened = (await pages()).filter((id) => !before.includes(id));
    return opened.length >= 2 ? opened : undefined;
  }, "the tab the page opens", 10_000).catch(async () => (await pages()).filter((id) => !before.includes(id)));
  const lease = (method: string) => fetch(`http://127.0.0.1:${port}/__humanize/lease/${owned}`, { method }).then((res) => res.json() as Promise<{ tabs: number }>);
  const renewed = await lease("PUT");
  check("a tab a page opens belongs to the owner of the tab that opened it", mine.length === 2 && renewed.tabs === 2, `${mine.length} new tab(s), ${renewed.tabs} owned`);
  await lease("DELETE");
  check("ending an owner's lease closes its tabs", mine.length > 0 && (await gone(mine)));
  await asOwner("close");
}

async function backgroundTab() {
  console.log("\n# dialogs and screenshot in a background agent tab");
  const tag = `dialog-${Date.now()}`;
  await ab("open", probeUrl(tag));
  const dialog = async (selector: string, type: string, message: string, answer: string) => {
    const click = await ab("click", selector);
    const status = (await ab("dialog", "status")).out;
    const handled = await ab("dialog", answer);
    const first = (text: string) => text.split("\n")[0];
    return {
      ok: click.code === 0 && status.includes(`JavaScript ${type} dialog is open: "${message}"`) && handled.code === 0,
      detail: `click: ${first(click.out)} | status: ${first(status)} | ${answer}: ${first(handled.out)}`,
    };
  };
  const alert = await dialog("#alert", "alert", "abh-alert", "accept");
  const confirm = await dialog("#confirm", "confirm", "abh-confirm", "dismiss");
  const r = await report(tag);
  check("alert reported by agent-browser and accepted", alert.ok && r.dialogs.includes("alert closed"), alert.detail);
  check("confirm reported by agent-browser and dismissed", confirm.ok && r.dialogs.includes("confirm false"), `${confirm.detail}; page: ${r.dialogs.join(", ")}`);
  const shot = join(work, "background.png");
  const taken = await ab("screenshot", shot);
  const image = await png(shot);
  check("screenshot of the background agent tab", taken.code === 0 && !!image, `${image ?? "no PNG"}; page ${seen(r)}`);
}

async function clicks() {
  console.log("\n# clicks");
  const tag = `click-${Date.now()}`;
  await ab("open", probeUrl(tag));
  const button = `@${/button "Press me" \[ref=(e\d+)\]/.exec((await ab("snapshot", "-i")).out)?.[1]}`;
  for (const target of [button, "#name", button, "#bio", button, "#name", button]) {
    await ab("click", target);
    // A person's pause between clicks: part of what the page is shown, not a wait for anything.
    await Bun.sleep(250 + Math.random() * 300);
  }
  await ab("dblclick", button);
  const r = await report(tag);
  const ev: Ev[] = r.events;
  const downs = ev.filter((e) => e.type === "pointerdown"), ups = ev.filter((e) => e.type === "pointerup");
  const c = { x: r.btn.x + r.btn.width / 2, y: r.btn.y + r.btn.height / 2 };
  const onButton = downs.filter((e) => e.target === "button#btn");
  const offsets = onButton.map((e) => Math.hypot(e.x - c.x, e.y - c.y));
  const points = new Set(onButton.map((e) => `${e.x},${e.y}`));
  check("presses on integer points", downs.length === 9 && downs.every((e) => Number.isInteger(e.x) && Number.isInteger(e.y)), `${downs.length} presses`);
  check("button presses not at the exact centre", offsets.every((o) => o > 0.01) && points.size >= 3, `centre (${c.x.toFixed(2)}, ${c.y.toFixed(2)}), offset px ${stats(offsets).text}, ${points.size} distinct points`);
  check("pointerdown pressure 0.5, pointerup 0", downs.every((e) => e.pressure === 0.5) && ups.every((e) => e.pressure === 0));
  const mdowns = ev.filter((e) => e.type === "mousedown");
  const holds = mdowns.map((d) => after(ev, ev.indexOf(d), (e) => e.type === "mouseup")!.t - d.t);
  const h = stats(holds);
  check("button held 60-140 ms", mostly(holds, 58, 145), `ms ${h.text}`);
  const moves = mdowns.map((d, i) => ev.slice(i ? ev.indexOf(mdowns[i - 1]!) : 0, ev.indexOf(d)).filter((e) => e.type === "mousemove").length);
  // The double click aims at the button clicked just before, so the pointer stays where it is.
  check("pointer travels a path before each new target", moves.slice(0, 7).every((m) => m >= 3) && moves[7] === 0, `mouse moves per click ${moves.join(",")}`);
  const dwells = mdowns.slice(0, 7).map((d) => {
    const prevMove = ev.slice(0, ev.indexOf(d)).findLast((e) => e.type === "mousemove");
    return prevMove ? d.t - prevMove.t : NaN;
  });
  check("pre-click hover dwell ~45-160 ms", mostly(dwells, 40, 220), `ms ${stats(dwells).text}`);
  const [d1, d2] = mdowns.slice(-2);
  const gap = d2!.t - after(ev, ev.indexOf(d1!), (e) => e.type === "mouseup")!.t;
  check("dblclick is two clicks 80-140 ms apart", d1!.detail === 1 && d2!.detail === 2 && gap >= 78 && gap <= 145 && ev.some((e) => e.type === "dblclick"), `gap ${gap.toFixed(1)} ms`);
  const mouseEvents = ev.filter((e) => e.type === "mousemove" || e.type === "mousedown" || e.type === "mouseup");
  const dxOffsets = new Set(mouseEvents.map((e) => Math.round(e.screenX - e.x)));
  const dyOffsets = new Set(mouseEvents.map((e) => Math.round(e.screenY - e.y)));
  check("screenX/screenY have consistent window offset across mouse events", mouseEvents.every((e) => Number.isFinite(e.screenX) && Number.isFinite(e.screenY)) && dxOffsets.size <= 2 && dyOffsets.size <= 2, `dxOffsets [${[...dxOffsets].join(",")}], dyOffsets [${[...dyOffsets].join(",")}]`);
  const moveSteps = ev.filter((e) => e.type === "mousemove");
  const hasMovement = moveSteps.some((e) => e.movementX !== 0 || e.movementY !== 0);
  check("mousemove carries non-zero movementX/movementY", hasMovement && moveSteps.every((e) => Number.isFinite(e.movementX) && Number.isFinite(e.movementY)));
  const pointerMoves = ev.filter((e) => e.type === "pointermove");
  check("pointermove reports valid getCoalescedEvents() count", pointerMoves.length > 0 && pointerMoves.every((e) => typeof e.coalesced === "number" && e.coalesced >= 0), `${pointerMoves.length} pointermoves`);
  check("all input events trusted", ev.every((e) => e.trusted));
  check("button worked", (await ab("get", "text", "#out")).out.includes("pressed"));

  // Drag humanization: dragging across #drag-text interpolates mousemove steps AND preserves native text selection (button + force).
  const beforeDrag = r.events.length;
  const dt = r.dragText;
  const y = String(Math.round(dt.y + dt.height / 2));
  const x0 = String(Math.round(dt.x + 4));
  const x1 = String(Math.round(dt.x + Math.min(260, dt.width - 4)));
  await ab("mouse", "move", x0, y);
  await ab("mouse", "down", "left");
  await ab("mouse", "move", x1, y);
  await ab("mouse", "up", "left");
  const rDrag = await report(tag);
  const dragEv: Ev[] = rDrag.events.slice(beforeDrag);
  const dragDownIdx = dragEv.findIndex((e) => e.type === "mousedown");
  const dragUpIdx = dragEv.findLastIndex((e) => e.type === "mouseup");
  const dragMoves = dragDownIdx >= 0 && dragUpIdx > dragDownIdx ? dragEv.slice(dragDownIdx + 1, dragUpIdx).filter((e) => e.type === "mousemove") : [];
  check("drag interpolates intermediate mousemove steps and selects text natively", dragMoves.length >= 4 && dragMoves.every((e) => e.trusted) && (rDrag.selection?.length ?? 0) >= 8, `${dragMoves.length} drag moves, selected ${rDrag.selection?.length ?? 0} chars`);
}

async function keyboard() {
  console.log("\n# typing");
  const tag = `type-${Date.now()}`;
  await ab("open", probeUrl(tag));
  const name = "Jamie.Lee+test@example.com";
  const sentence = "The quick brown fox jumps over the lazy dog, then naps. Meet me at 5:30 by the old oak tree near the river bank today ok";
  const long = `${sentence} -- and this part makes it longer than the limit.`;
  const f1 = await ab("fill", "#name", name);
  // A person's pause between fields: part of what the page is shown, not a wait for anything.
  const pause = () => Bun.sleep(300);
  await pause();
  const f2 = await ab("fill", "#name", "Pat O'Neil");
  const v2 = (await ab("get", "value", "#name")).out;
  const f3 = await ab("fill", "#bio", long);
  await pause();
  const f4 = await ab("fill", "#name", sentence);
  const r = await report(tag);
  const ev: Ev[] = r.events;
  // Each fill starts with the click into its field.
  const starts = ev.flatMap((e, i) => (e.type === "mousedown" ? [i] : []));
  check("each fill clicks into the field", starts.length === 4, `${starts.length} clicks`);
  const part = (n: number) => ev.slice(starts[n], starts[n + 1]);

  const t1 = typing(part(0));
  check(`fill ≤120 chars is typed key by key (${name.length} chars)`, t1.downs.length === name.length && t1.downs.every((e) => e.code && e.keyCode > 0), `${t1.downs.length} key-downs`);
  const at = t1.downs.find((e) => e.key === "@");
  check("Shift key events for shifted characters", t1.shifts.length === 4 && t1.shifts.every((e) => e.code === "ShiftLeft" && e.location === 1) && at?.code === "Digit2" && at.shift, `${t1.shifts.length} Shift presses, @ code ${at?.code}`);
  const inputs = ev.filter((e) => e.type === "input");
  check("no untrusted input events", inputs.every((e) => e.trusted), `${inputs.length} input events`);

  // Empty field fill skips select-all and Backspace; non-empty field clears with Meta+A (macOS) or Control+A + Backspace.
  const mod = (await macOSBrowser(upstream)()) ? { key: "Meta", flag: "meta" } : { key: "Control", flag: "ctrl" };
  const emptyPart = part(0);
  const emptyCleared = emptyPart.some((e) => e.type === "keydown" && (e.key === "Backspace" || (e.key === "a" && e[mod.flag])));
  check("fill on an empty field skips select-all and Backspace", !emptyCleared);
  const clear = part(1);
  const selectAll = clear.find((e) => e.type === "keydown" && e.key === "a" && e[mod.flag]);
  const isMac = mod.key === "Meta";
  const macMetaKeyUp = clear.some((e) => e.type === "keyup" && e.key === "a" && e.meta);
  check(
    `fill clears non-empty field with ${mod.key}+A and Backspace`,
    !!selectAll && clear.some((e) => e.type === "keydown" && e.code === `${mod.key}Left`) && clear.some((e) => e.inputType === "deleteContentBackward" && e.trusted) && (!isMac || !macMetaKeyUp) && v2.includes("Pat O'Neil") && !v2.includes("Jamie"),
    `value ${v2}${isMac ? `, meta keyup(a)=${macMetaKeyUp}` : ""}`,
  );

  const bio = part(2);
  const bioInserts = bio.filter((e) => e.type === "input" && e.inputType === "insertText");
  check(`fill >120 chars is one insertText (${long.length} chars)`, bioInserts.length === 1 && bioInserts[0]!.dataLength === long.length && typing(bio).downs.length === 0, `${bioInserts.length} input events, ${f3.ms.toFixed(0)} ms`);

  const t4 = typing(part(3));
  const holds = stats(t4.holds);
  check(`120-char fill within agent-browser's 30 s`, f4.code === 0 && f4.ms < 30000 && t4.downs.length === sentence.length, `${(f4.ms / 1000).toFixed(1)} s, ${t4.downs.length} key-downs`);
  check("typing speed ~4.5 chars/s (capped for 120-char fill)", t1.cps <= 7.0 && t4.cps <= 7.5, `120-char ${t4.cps.toFixed(2)} chars/s (${name.length}-char fill: ${t1.cps.toFixed(2)})`);
  check("key holds ~45-115 ms, some rollover", mostly(t4.holds, 40, 125) && t4.rollovers > 0, `ms ${holds.text}, ${t4.rollovers} rollovers`);
  check("values are right", r.values.name === sentence && r.values.bio === long);

  // Disabled input must not overwrite #name; empty rich-text editor skips select-all/Backspace; password types slower.
  const disRes = await ab("fill", "#dis", "should-not-land");
  const rAfterDis = await report(tag);
  check("disabled input fill fails without clobbering previous field", disRes.code !== 0 && rAfterDis.values.name === sentence, `exit ${disRes.code}`);

  const beforeEd = rAfterDis.events.length;
  await ab("fill", "#editor", "Rich text ok");
  const rAfterEd = await report(tag);
  const edEv: Ev[] = rAfterEd.events.slice(beforeEd);
  const edCleared = edEv.some((e) => e.type === "keydown" && (e.key === "Backspace" || (e.key === "a" && e[mod.flag])));
  check("empty rich-text editor (<br>) skips select-all and Backspace", !edCleared && rAfterEd.values.editor?.includes("Rich text ok"), `value ${JSON.stringify(rAfterEd.values.editor)}`);

  const beforePw = rAfterEd.events.length;
  const pwText = "Sup3r!Secret#Pass9";
  await ab("fill", "#pw", pwText);
  const rAfterPw = await report(tag);
  const tPw = typing(rAfterPw.events.slice(beforePw));
  check("password field types slower and lands exact value", rAfterPw.values.pw === pwText && tPw.downs.length === pwText.length && tPw.cps < 5.0, `${tPw.cps.toFixed(2)} chars/s`);
  console.log(`      fill times: ${[f1, f2, f3, f4].map((f) => `${(f.ms / 1000).toFixed(1)} s`).join(", ")}`);
}

async function scrolling() {
  console.log("\n# scroll");
  const tag = `scroll-${Date.now()}`;
  await ab("open", probeUrl(tag));
  // The element first: an element scrolled out of view is left to agent-browser's own scrollBy.
  await ab("scroll", "down", "200", "--selector", "#box");
  const r1 = structuredClone(await report(tag));
  await ab("scroll", "down", "600");
  const r2 = await report(tag);
  const wheels = (r2.events as Ev[]).filter((e) => e.type === "wheel");
  const distinctDeltas = new Set(wheels.map((e) => Math.round(Math.abs(e.deltaY))));
  check("scroll → trusted velocity-enveloped wheel steps", wheels.length >= 4 && wheels.every((e) => e.trusted && Math.abs(e.deltaY) >= 15 && Math.abs(e.deltaY) <= 240) && distinctDeltas.size >= 3, `${wheels.length} wheel events, deltaY ${wheels.map((e) => Math.round(e.deltaY)).join(",")}`);
  check("element scrolled as asked", Math.abs(r1.boxScroll - 200) <= 2, `box ${r1.boxScroll}`);
  check("window scrolled as asked", Math.abs(r2.scrollY - 600) <= 2, `scrollY ${r2.scrollY}; box ${r1.boxScroll} -> ${r2.boxScroll} (a panel under the pointer takes wheel steps, as for a person)`);
  const wheelsBefore = wheels.length;
  await ab("scrollintoview", "#bottom");
  const r3 = await report(tag);
  const wheelsAfter = (r3.events as Ev[]).filter((e) => e.type === "wheel").length;
  check(
    "scrollintoview uses wheel steps and brings target into view",
    wheelsAfter > wheelsBefore && r3.bottom.top >= 0 && r3.bottom.bottom <= r3.innerHeight + 2,
    `${wheelsAfter - wheelsBefore} wheel events, bottom top=${Math.round(r3.bottom.top)} bottom=${Math.round(r3.bottom.bottom)} innerHeight=${r3.innerHeight}`,
  );
  const shot = join(work, "shot.png");
  await ab("screenshot", shot);
  const image = await png(shot);
  check("screenshot through the proxy", !!image, image ?? "no PNG");
}

async function runtimeDomain() {
  console.log("\n# Runtime");
  const tag = `runtime-${Date.now()}`;
  await ab("open", probeUrl(tag));
  await ab("eval", "console.log('abh-marker-early'); 1");
  const hidden = (await ab("console")).out;
  const r0 = await report(tag, 600);
  check("Runtime hidden: no console output, no detection", !hidden.includes("abh-marker-early") && r0.runtimeHits === 0, `${r0.runtimeHits}/${r0.runtimeChecks} detections`);
  const on = await runtime("on");
  // The command returns before agent-browser has taken in the messages Chrome replays to it.
  const shown = await until(async () => {
    const { out } = await ab("console");
    return out.includes("abh-marker-early") ? out : undefined;
  }, "the earlier console message", 5_000).catch(async () => (await ab("console")).out);
  const r1 = await report(tag, 600);
  check("runtime on: console shows earlier messages", on.code === 0 && shown.includes("abh-marker-early") && r1.runtimeHits > 0, `${on.out}; marker ${shown.includes("abh-marker-early") ? "shown" : "missing"}, ${r1.runtimeHits} detections`);
  const off = await runtime("off");
  // Detections already on their way when Runtime went off still count; they are left to land before the baseline.
  await Bun.sleep(400);
  const hitsAtOff = (await report(tag, 400)).runtimeHits;
  await ab("eval", "console.log('abh-marker-late'); 1");
  const later = (await ab("console")).out;
  const r2 = await report(tag, 1000);
  check("runtime off: hidden again", off.code === 0 && !later.includes("abh-marker-late") && r2.runtimeHits === hitsAtOff, `${off.out}; detections ${hitsAtOff} -> ${r2.runtimeHits}`);
  const missing = await runtime("on", "abh-test-no-such-session");
  const down = await runtime("on", session, { AGENT_BROWSER_HUMANIZE_PORT: "1" });
  check("runtime fails clearly", missing.code === 1 && down.code === 1, `${missing.out} | ${down.out}`);
}

async function tabSwitch() {
  console.log("\n# Runtime after a tab switch");
  const tag = `switch-${Date.now()}`;
  await ab("open", probeUrl(tag));
  const first = await pinnedTab();
  let second: string | undefined;
  try {
    await runtime("on");
    await ab("tab", "new", probeUrl(`${tag}-new`));
    second = await pinnedTab();
    // The first tab is in the background now; focus emulation keeps its timers at full rate.
    const h0 = (await report(tag, 1500)).runtimeHits;
    const h1 = (await report(tag, 2500)).runtimeHits;
    const off = await runtime("off");
    const h2 = (await report(tag, 1500)).runtimeHits;
    const h3 = (await report(tag, 3000)).runtimeHits;
    check(
      "runtime off after tab new hides the first tab again",
      !!second && second !== first && h1 > h0 && off.code === 0 && h3 === h2,
      `${off.out}; first tab detections ${h0} -> ${h1} while on, ${h2} -> ${h3} after off`,
    );
  } finally {
    if (first) await ab("tab", first);
    if (second && second !== first) await ab("tab", "close", second);
  }
}

async function holdHandoff() {
  console.log("\n# hold focus retention and pointer handoff");
  const tag = `hold-${Date.now()}`;
  await ab("open", probeUrl(tag));
  const tab = await pinnedTab();
  const resPut = await fetch(`http://127.0.0.1:${port}/__humanize/hold/${tab}?ttl=15`, { method: "PUT" });
  const h1 = await health();
  const resDel = await fetch(`http://127.0.0.1:${port}/__humanize/hold/${tab}?x=320&y=240`, { method: "DELETE" });
  const delBody = (await resDel.json()) as { ok: boolean; pointer?: { x: number; y: number } };
  const before = (await report(tag)).events.length;
  await ab("mouse", "move", "700", "240");
  const r = await report(tag);
  const moves = (r.events as Ev[]).slice(before).filter((e) => e.type === "mousemove");
  const startDist = moves.length ? Math.hypot(moves[0]!.x - 320, moves[0]!.y - 240) : Infinity;
  check("hold PUT retains focus and DELETE ?x=&y= hands pointer back", resPut.ok && h1.holds >= 1 && h1.focus.emulated >= 1 && delBody.ok && delBody.pointer?.x === 320 && delBody.pointer?.y === 240 && moves.length >= 3 && startDist < 90, `startDist=${startDist.toFixed(1)}, moves=${moves.length}`);
}

async function rebrowser() {
  console.log("\n# rebrowser bot detector");
  // The detector adds the row immediately as 🟢 "No leak detected" and probes every 100 ms, incrementing
  // window.runtimeEnableLeakVars.rounds until a leak turns the row 🔴 and stops the loop. Wait for 🔴 or
  // enough completed rounds before reading the row.
  const leak = async () =>
    until(
      async () => {
        const state = JSON.parse(
          (await ab("eval", "({ text: document.body.innerText, rounds: window.runtimeEnableLeakVars?.rounds ?? 0 })")).out || "{}",
        ) as { text?: string; rounds?: number };
        const row = /(\S+) runtimeEnableLeak\t[^\t]*\t([^\n]*)/.exec(state.text ?? "");
        return row && (row[1] === "🔴" || (state.rounds ?? 0) >= 10) ? row : undefined;
      },
      "rebrowser runtimeEnableLeak result",
      15_000,
    );
  await ab("open", "https://bot-detector.rebrowser.net/");
  const off = await leak();
  check("runtimeEnableLeak green with Runtime off", off?.[1] === "🟢", off ? `${off[1]} ${off[2]}` : "row not found");
  await runtime("on");
  await ab("reload");
  const on = await leak();
  await runtime("off");
  check("detector sees Runtime when switched on (sanity)", on?.[1] === "🔴", on ? `${on[1]} ${on[2]}` : "row not found");
  await ab("reload");
  const again = await leak();
  check("green again after runtime off", again?.[1] === "🟢", again ? `${again[1]} ${again[2]}` : "row not found");
}

async function clearSiteAndEphemeral() {
  console.log("\n=== clear-site & ephemeral browser contexts ===");
  const origin = `http://127.0.0.1:${probe.port}`;
  // Seed default profile with probe localStorage + cookie, plus an unrelated cookie that must survive clear-site.
  await ab("open", probeUrl("clear-seed"));
  await ab("eval", `localStorage.setItem("abh_clear", "dirty"); document.cookie = "abh_c=1; path=/";`);
  const d = await direct();
  try {
    await d.send("Storage.setCookies", {
      cookies: [{ name: "keep_cookie", value: "stay", domain: "keep.test", path: "/", secure: true }],
    });
  } finally {
    d.close();
  }

  // B9: Ephemeral session sees empty storage & cookies and does not leak into default profile.
  const ephName = `${session}-eph`;
  const ephEnv = { AGENT_BROWSER_CDP_HEADERS: JSON.stringify({ "X-Humanize-Owner": ephName, "X-Humanize-Ephemeral": "1" }) };
  await run([agentBrowser, "--session", ephName, "--cdp", port, "open", probeUrl("eph")], ephEnv);
  const h1 = await health();
  check("ephemeral session creates an isolated browser context", h1.contexts === 1, `contexts=${h1.contexts}`);
  const parseEvalJson = (raw: string): any => {
    const line = raw.split("\n")[0] ?? "";
    const first = JSON.parse(line);
    return typeof first === "string" ? JSON.parse(first) : first;
  };
  const ephRead = await run([agentBrowser, "--session", ephName, "--cdp", port, "eval", `JSON.stringify({ ls: localStorage.getItem("abh_clear"), c: document.cookie })`], ephEnv);
  const ephVal = parseEvalJson(ephRead.out);
  check("ephemeral context sees empty localStorage and cookies", ephVal.ls === null && ephVal.c === "", ephRead.out);
  await run([agentBrowser, "--session", ephName, "--cdp", port, "eval", `localStorage.setItem("abh_eph_only", "secret");`], ephEnv);
  const defCheck = await ab("eval", `String(localStorage.getItem("abh_eph_only"))`);
  check("ephemeral storage does not leak into default profile", defCheck.out.includes("null"), defCheck.out);
  await run([agentBrowser, "--session", ephName, "--cdp", port, "close"], ephEnv);
  await fetch(`http://127.0.0.1:${port}/__humanize/lease/${ephName}`, { method: "DELETE" });
  const disposed = await until(async () => (await health()).contexts === 0, "ephemeral context to be disposed", 5_000).catch(() => false);
  check("ephemeral context is disposed on lease release", disposed === true);

  // B8: clear-site refuses 409 when a matching tab is held, keeps tabs open by default (closeTabs: false), and closes with --close-tabs.
  const heldTab = await pinnedTab();
  await fetch(`http://127.0.0.1:${port}/__humanize/hold/${heldTab}?ttl=15`, { method: "PUT" });
  const heldClear = await fetch(`http://127.0.0.1:${port}/__humanize/clear-site`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ domains: [origin] }),
  });
  check("clear-site returns 409 when a matching tab is held", heldClear.status === 409, `status=${heldClear.status}`);
  await fetch(`http://127.0.0.1:${port}/__humanize/hold/${heldTab}`, { method: "DELETE" });

  // Default closeTabs: false clears cookies/storage while keeping the tab open.
  const softRes = await fetch(`http://127.0.0.1:${port}/__humanize/clear-site`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ domains: [origin] }),
  });
  const softBody = (await softRes.json()) as { ok: boolean; tabsClosed: number; cookiesDeleted: number };
  check("clear-site default (closeTabs: false) clears cookies without closing tabs", softRes.status === 200 && softBody.ok && softBody.tabsClosed === 0 && softBody.cookiesDeleted >= 1, JSON.stringify(softBody));

  // Re-seed cookie/localStorage so --close-tabs verifies tab closing + wiping end-to-end.
  await ab("eval", `localStorage.setItem("abh_clear", "dirty2"); document.cookie = "abh_c2=1; path=/";`);
  const cleared = await run([process.execPath, join(root, "src/cli.ts"), "clear-site", "--close-tabs", origin], { AGENT_BROWSER_HUMANIZE_PORT: port });
  check("clear-site CLI succeeds and reports closed tab and deleted cookie", cleared.code === 0 && /Cleared 1 domain: [1-9]\d* tabs? closed/.test(cleared.out) && /[1-9]\d* cookies? deleted/.test(cleared.out), cleared.out);

  // Reopen probe in a fresh tab (previous tab was closed by clear-site) and verify storage & cookie are gone.
  await ab("tab", "new", probeUrl("clear-after"));
  const afterRead = await ab("eval", `JSON.stringify({ ls: localStorage.getItem("abh_clear"), c: document.cookie })`);
  const afterVal = parseEvalJson(afterRead.out);
  check("clear-site wiped localStorage and cookie for target origin", afterVal.ls === null && afterVal.c === "", afterRead.out);

  const d2 = await direct();
  try {
    const { cookies } = await d2.send("Storage.getCookies");
    const keepStillThere = Array.isArray(cookies) && cookies.some((c: any) => c.domain === "keep.test" && c.name === "keep_cookie");
    check("clear-site preserves cookies of unrelated domains", keepStillThere);
  } finally {
    d2.close();
  }
}

async function isolatedWorld() {
  console.log("\n# isolated world (D6)");
  const tag = `iso-${Date.now()}`;
  await ab("open", probeUrl(tag));
  const snap = (await ab("snapshot", "-i")).out;
  const btn = `@${/button "Press me" \[ref=(e\d+)\]/.exec(snap)?.[1]}`;
  await ab("click", btn);
  await ab("fill", "#name", "Iso Test");
  const out = (await ab("get", "text", "#out")).out;
  const vis = (await ab("is", "visible", "#btn")).out;
  const ena = (await ab("is", "enabled", "#btn")).out;
  const r = await report(tag, 500);
  check(
    "snapshot, click, fill, get, and is trigger zero main-world prototype hooks and zero Runtime leaks",
    out.includes("pressed") &&
      vis.includes("true") &&
      ena.includes("true") &&
      r.values.name === "Iso Test" &&
      r.mainWorldHits.elementFromPoint === 0 &&
      r.mainWorldHits.getBoundingClientRect === 0 &&
      r.mainWorldHits.querySelector === 0 &&
      r.runtimeHits === 0,
    `mainWorldHits=${JSON.stringify(r.mainWorldHits)}, runtimeHits=${r.runtimeHits}, out=${out}`,
  );
  // Sanity check: explicit user `eval` still executes in the main world and trips the traps.
  await ab("eval", "document.querySelector('#btn').getBoundingClientRect().width");
  const rAfter = await report(tag, 300);
  check(
    "explicit user eval still runs in main world",
    rAfter.mainWorldHits.querySelector >= 1 && rAfter.mainWorldHits.getBoundingClientRect >= 1,
    JSON.stringify(rAfter.mainWorldHits),
  );
  const h = await health();
  check(
    "proxy health reports isolated world counters",
    (h.stats["isolated.world.created"] ?? 0) >= 1 && (h.stats["isolated.resolveNode"] ?? 0) >= 1 && (h.stats["isolated.evaluate"] ?? 0) >= 1,
    JSON.stringify({ created: h.stats["isolated.world.created"], resolveNode: h.stats["isolated.resolveNode"], evaluate: h.stats["isolated.evaluate"] }),
  );
}

async function oopif() {
  console.log("\n# OOPIF hold propagation & pointer sync (D4)");
  const iframeMoves: Array<{ x: number; y: number; trusted: boolean }> = [];
  const childSrv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/ev") {
        iframeMoves.push(...((await req.json()) as Array<{ x: number; y: number; trusted: boolean }>));
        return new Response("ok");
      }
      return new Response(
        `<!doctype html><html><body style="margin:0"><button id="ibtn" style="margin:24px;width:120px;height:40px">Inner</button><script>
          const buf = [];
          addEventListener("mousemove", (e) => buf.push({ x: e.clientX, y: e.clientY, trusted: e.isTrusted }), { passive: true });
          setInterval(() => { if (buf.length) fetch("/ev", { method: "POST", body: JSON.stringify(buf.splice(0)) }).catch(() => {}); }, 100);
        </script></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  let ws: WebSocket | undefined;
  try {
    const tag = `oopif-${Date.now()}`;
    const childUrl = `http://localhost:${childSrv.port}/`;
    await ab("open", `${probeUrl(tag)}&oopif=${encodeURIComponent(childUrl)}`);
    const tab = await pinnedTab();
    // Open a CDP browser connection THROUGH the proxy to attach to the parent tab and auto-attach to its OOPIF.
    const { webSocketDebuggerUrl } = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string };
    ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws!.onopen = () => resolve();
      ws!.onerror = () => reject(new Error("proxy WS failed"));
    });
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
    const attached: Array<{ sessionId: string; targetId: string; type: string }> = [];
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        msg.error ? p.reject(msg.error) : p.resolve(msg.result ?? {});
      } else if (msg.method === "Target.attachedToTarget") {
        attached.push({ sessionId: msg.params.sessionId, targetId: msg.params.targetInfo?.targetId, type: msg.params.targetInfo?.type });
      }
    };
    const send = (method: string, params: object = {}, sessionId?: string) =>
      new Promise<any>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws!.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });

    const { sessionId: pageSid } = await send("Target.attachToTarget", { targetId: tab, flatten: true });
    await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, pageSid);
    const frame = await until(() => attached.find((a) => a.type === "iframe"), "OOPIF target to attach", 5_000);

    // 1. Hold propagation: holding parent tab refuses input on OOPIF session.
    await fetch(`http://127.0.0.1:${port}/__humanize/hold/${tab}?ttl=15`, { method: "PUT" });
    let refusedMsg = "";
    try {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 50, y: 40 }, frame.sessionId);
    } catch (err: any) {
      refusedMsg = String(err?.message ?? err);
    }
    check("holding parent tab refuses actions on OOPIF session", refusedMsg.includes("taken over"), refusedMsg);

    // 2. Pointer sync: hand back parent pointer at (200, 120), then move inside OOPIF.
    const synced0 = (await health()).stats["oopif.pointer.synced"] ?? 0;
    await fetch(`http://127.0.0.1:${port}/__humanize/hold/${tab}?x=200&y=120`, { method: "DELETE" });
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 80, y: 44 }, frame.sessionId);
    await until(() => iframeMoves.length >= 2, "trusted mousemove events in OOPIF", 5_000);
    const synced1 = (await health()).stats["oopif.pointer.synced"] ?? 0;
    check(
      "OOPIF mouseMoved syncs pointer from parent page and produces trusted path",
      synced1 >= synced0 + 1 && iframeMoves.length >= 2 && iframeMoves.every((m) => m.trusted),
      `synced ${synced0}->${synced1}, moves=${iframeMoves.length}`,
    );
  } finally {
    ws?.close();
    await childSrv.stop(true);
  }
}

/** Closes the sessions, stops the proxy and the probe, quits Chrome and deletes the work directory with its profile. */
let cleaning: Promise<void> | undefined;
const cleanup = () =>
  (cleaning ??= (async () => {
    if (port) {
      await ab("tab", "close");
      await ab("close");
      console.log(`\nproxy health: ${JSON.stringify(await health().catch(() => undefined))}`);
    }
    proxy?.kill();
    await probe.stop(true);
    if (chrome) {
      chrome.kill();
      if (!(await Promise.race([chrome.exited.then(() => true), Bun.sleep(10_000).then(() => false)]))) chrome.kill("SIGKILL");
      await chrome.exited;
    }
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  })());
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
  process.on(signal, () => void cleanup().finally(() => process.exit(code)));
}

try {
  upstream ||= await launchChrome();
  port = await startProxy();
  const version = (await (await fetch(`http://${upstream}/json/version`)).json()) as { Browser: string };
  const where = opt.upstream ? `attached at ${upstream}` : `own, ${opt.headless ? "headless" : "headed"}`;
  console.log(`${version.Browser} (${where}), ${(await run([agentBrowser, "--version"])).out}, proxy on 127.0.0.1:${port}`);
  await selfCheck();
  await foreground();
  await focusEmulation();
  await parallel();
  await otherSessionEnds();
  await endedSessions();
  await backgroundTab();
  await clicks();
  await keyboard();
  await scrolling();
  await runtimeDomain();
  await tabSwitch();
  await holdHandoff();
  await clearSiteAndEphemeral();
  await isolatedWorld();
  await oopif();
  if (opt.external) await rebrowser();
} catch (error) {
  failures++;
  console.log(`FAIL  ${(error as Error).stack}`);
} finally {
  await cleanup();
  console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
}
