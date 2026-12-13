import { describe, expect, test } from "bun:test";
import { Humanizer, InputState } from "../src/humanize.ts";
import { MOD } from "../src/keyboard.ts";
import { CLEAR_SOURCE, FOCUS_FORM_SOURCE, SCROLL_INTO_VIEW_SOURCE } from "../src/recognize.ts";
import { fakeClock, fakePage, ofType, type Element } from "./helpers.ts";

const button: Element = { id: 7, rect: { left: 32, top: 86.9, right: 88.3, bottom: 102.4 }, nodeName: "BUTTON" };
const input: Element = { id: 9, rect: { left: 80, top: 130, right: 260, bottom: 152 }, nodeName: "INPUT", attributes: ["id", "name", "type", "text"], value: "existing" };
const emptyInput: Element = { id: 10, rect: { left: 80, top: 180, right: 260, bottom: 202 }, nodeName: "INPUT", attributes: ["id", "empty", "type", "email"], value: "" };
const readonlyInput: Element = { id: 11, rect: { left: 80, top: 230, right: 260, bottom: 252 }, nodeName: "INPUT", attributes: ["id", "ro", "type", "text", "readonly", ""], value: "locked", readonly: true };
const offscreenTarget: Element = { id: 12, rect: { left: 80, top: 1800, right: 260, bottom: 1840 }, nodeName: "DIV" };
const passwordInput: Element = { id: 13, rect: { left: 80, top: 280, right: 260, bottom: 302 }, nodeName: "INPUT", attributes: ["id", "pw", "type", "password"], value: "" };
const disabledInput: Element = { id: 14, rect: { left: 80, top: 330, right: 260, bottom: 352 }, nodeName: "INPUT", attributes: ["id", "dis", "type", "text", "disabled", ""], value: "locked", disabled: true };
const unfocusableInput: Element = { id: 15, rect: { left: 80, top: 380, right: 260, bottom: 402 }, nodeName: "INPUT", attributes: ["id", "inert", "type", "text"], value: "nope", focusable: false };
const emptyRichText: Element = { id: 16, rect: { left: 80, top: 430, right: 260, bottom: 472 }, nodeName: "DIV", attributes: ["id", "ed", "contenteditable", "true"], value: "\n", contentEditable: true };
const body: Element = { id: 1, rect: { left: 0, top: 0, right: 1200, bottom: 3000 }, nodeName: "BODY" };

function setup(seed = 1, options: Parameters<typeof fakePage>[2] = {}, macOS = false) {
  const clock = fakeClock(seed);
  const page = fakePage(clock, [body, button, input, emptyInput, readonlyInput, offscreenTarget, passwordInput, disabledInput, unfocusableInput, emptyRichText], options);
  const humanizer = new Humanizer(clock, { macOS: async () => macOS });
  const state = new InputState();
  const run = (method: string, params: Record<string, any>) => humanizer.match(method, params)!(page.cdp, state);
  return { clock, page, humanizer, state, run, sent: page.sent };
}

describe("pointer", () => {
  test("click: human path to a random integer point, hover dwell 45-160 ms, 0.5 pressure, 60-140 ms hold", async () => {
    const { run, sent, clock } = setup();
    const center = { x: 60.15, y: 94.65 };
    expect(await run("Input.dispatchMouseEvent", { type: "mouseMoved", ...center })).toEqual({});
    const moves = ofType(sent, "Input.dispatchMouseEvent", "mouseMoved");
    expect(moves.length).toBeGreaterThan(5);
    const end = moves.at(-1)!.params;
    expect(Number.isInteger(end.x) && Number.isInteger(end.y)).toBe(true);
    expect(end.x >= 46 && end.x <= 74 && end.y >= 90 && end.y <= 99).toBe(true);
    await run("Input.dispatchMouseEvent", { type: "mousePressed", ...center, button: "left", buttons: 1, clickCount: 1 });
    const pressAt = clock.time;
    await run("Input.dispatchMouseEvent", { type: "mouseReleased", ...center, button: "left", buttons: 0, clickCount: 1 });
    const [press] = ofType(sent, "Input.dispatchMouseEvent", "mousePressed"), [release] = ofType(sent, "Input.dispatchMouseEvent", "mouseReleased");
    expect(press!.params).toMatchObject({ x: end.x, y: end.y, force: 0.5, clickCount: 1 });
    expect(release!.params).toMatchObject({ x: end.x, y: end.y, force: 0 });
    const dwell = press!.at - moves.at(-1)!.at;
    expect(dwell).toBeGreaterThanOrEqual(45);
    expect(dwell).toBeLessThanOrEqual(160);
    expect(release!.at - pressAt).toBeGreaterThanOrEqual(60);
    expect(release!.at - pressAt).toBeLessThanOrEqual(140);
  });

  test("initial pointer move starts near a viewport edge, predominantly the top edge", async () => {
    let topEdge = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const { run, sent } = setup(seed);
      await run("Input.dispatchMouseEvent", { type: "mouseMoved", x: 600, y: 400 });
      const first = ofType(sent, "Input.dispatchMouseEvent", "mouseMoved")[0]!.params;
      const nearEdge = first.y <= 60 || first.y >= 740 || first.x <= 60 || first.x >= 1140;
      expect(nearEdge).toBe(true);
      if (first.y <= 60) topEdge++;
    }
    expect(topEdge).toBeGreaterThan(15);
  });

  test("a covered point falls back to the client's point, rounded", async () => {
    const { run, sent } = setup();
    await run("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2000.4, y: 5.6 });
    expect(ofType(sent, "Input.dispatchMouseEvent", "mouseMoved").at(-1)!.params).toMatchObject({ x: 2000, y: 6 });
  });

  test("double click: bare clickCount 2 expands to two clicks; 0.45.0 Press(1)->Release(1)->Press(2)->Release(2) is not duplicated", async () => {
    const bare = setup();
    const p = { x: 60.15, y: 94.65, button: "left" };
    await bare.run("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
    await bare.run("Input.dispatchMouseEvent", { ...p, type: "mousePressed", buttons: 1, clickCount: 2 });
    await bare.run("Input.dispatchMouseEvent", { ...p, type: "mouseReleased", buttons: 0, clickCount: 2 });
    const bareClicks = bare.sent.filter((s) => s.params.type === "mousePressed" || s.params.type === "mouseReleased");
    expect(bareClicks.map((s) => `${s.params.type}:${s.params.clickCount}`)).toEqual(["mousePressed:1", "mouseReleased:1", "mousePressed:2", "mouseReleased:2"]);
    const bareGap = bareClicks[2]!.at - bareClicks[1]!.at;
    expect(bareGap >= 80 && bareGap <= 140).toBe(true);

    const seq = setup(2);
    await seq.run("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
    await seq.run("Input.dispatchMouseEvent", { ...p, type: "mousePressed", buttons: 1, clickCount: 1 });
    await seq.run("Input.dispatchMouseEvent", { ...p, type: "mouseReleased", buttons: 0, clickCount: 1 });
    await seq.run("Input.dispatchMouseEvent", { ...p, type: "mousePressed", buttons: 1, clickCount: 2 });
    await seq.run("Input.dispatchMouseEvent", { ...p, type: "mouseReleased", buttons: 0, clickCount: 2 });
    const seqClicks = seq.sent.filter((s) => s.params.type === "mousePressed" || s.params.type === "mouseReleased");
    expect(seqClicks.map((s) => `${s.params.type}:${s.params.clickCount}`)).toEqual(["mousePressed:1", "mouseReleased:1", "mousePressed:2", "mouseReleased:2"]);
    const seqGap = seqClicks[2]!.at - seqClicks[1]!.at;
    expect(seqGap >= 80 && seqGap <= 140).toBe(true);
  });

  test("moves that already form a path pass through; a repeated target does not move again", async () => {
    const { run, sent, clock } = setup();
    await run("Input.dispatchMouseEvent", { type: "mouseMoved", x: 500.5, y: 500.5 });
    const humanized = sent.length;
    for (let i = 1; i <= 5; i++) {
      clock.time += 16;
      await run("Input.dispatchMouseEvent", { type: "mouseMoved", x: 500.5 + i * 3, y: 500.5 });
    }
    const passed = sent.slice(humanized).filter((s) => s.method === "Input.dispatchMouseEvent");
    expect(passed.map((s) => s.params.x)).toEqual([503.5, 506.5, 509.5, 512.5, 515.5]);
    clock.time += 500;
    const before = sent.length;
    await run("Input.dispatchMouseEvent", { type: "mouseMoved", x: 515.5, y: 500.5 });
    expect(sent.length).toBe(before);
  });

  test("drag: jump mouseMoved while button held interpolates a path with button, buttons and force=0.5; dense and unknown-start drags pass through", async () => {
    const { run, sent, clock } = setup();
    await run("Input.dispatchMouseEvent", { type: "mouseMoved", x: 100, y: 100 });
    await run("Input.dispatchMouseEvent", { type: "mousePressed", x: 100, y: 100, button: "left", buttons: 1, clickCount: 1 });
    const afterPress = sent.length;
    clock.time += 100;
    await run("Input.dispatchMouseEvent", { type: "mouseMoved", x: 450, y: 100, buttons: 1 });
    const dragMoves = ofType(sent.slice(afterPress), "Input.dispatchMouseEvent", "mouseMoved");
    expect(dragMoves.length).toBeGreaterThan(5);
    expect(dragMoves.every((m) => m.params.button === "left" && m.params.buttons === 1 && m.params.force === 0.5 && Number.isInteger(m.params.x) && Number.isInteger(m.params.y))).toBe(true);
    // Dense follow-up drag move passes through as a single step with button and force preserved.
    const beforeDense = sent.length;
    clock.time += 16;
    await run("Input.dispatchMouseEvent", { type: "mouseMoved", x: 454, y: 100, buttons: 1 });
    const dense = ofType(sent.slice(beforeDense), "Input.dispatchMouseEvent", "mouseMoved");
    expect(dense).toHaveLength(1);
    expect(dense[0]!.params).toMatchObject({ button: "left", buttons: 1, force: 0.5 });
    await run("Input.dispatchMouseEvent", { type: "mouseReleased", x: 454, y: 100, button: "left", buttons: 0, clickCount: 1 });

    // Right-button drag preserves button: "right" and buttons: 2.
    const right = setup();
    await right.run("Input.dispatchMouseEvent", { type: "mouseMoved", x: 100, y: 100 });
    await right.run("Input.dispatchMouseEvent", { type: "mousePressed", x: 100, y: 100, button: "right", clickCount: 1 });
    const afterRight = right.sent.length;
    right.clock.time += 100;
    await right.run("Input.dispatchMouseEvent", { type: "mouseMoved", x: 350, y: 100, buttons: 2 });
    const rightMoves = ofType(right.sent.slice(afterRight), "Input.dispatchMouseEvent", "mouseMoved");
    expect(rightMoves.length).toBeGreaterThan(3);
    expect(rightMoves.every((m) => m.params.button === "right" && m.params.buttons === 2 && m.params.force === 0.5)).toBe(true);

    // Drag with unknown pointer position passes through directly instead of starting from a viewport edge.
    const unknown = setup();
    await unknown.run("Input.dispatchMouseEvent", { type: "mouseMoved", x: 300, y: 200, buttons: 1 });
    expect(ofType(unknown.sent, "Input.dispatchMouseEvent", "mouseMoved")).toHaveLength(1);
  });

  test("wheel deltas over 120 px are split", async () => {
    const { run, sent } = setup();
    await run("Input.dispatchMouseEvent", { type: "mouseWheel", x: 300, y: 300, deltaX: 0, deltaY: 500 });
    const wheels = ofType(sent, "Input.dispatchMouseEvent", "mouseWheel");
    expect(wheels.length).toBeGreaterThanOrEqual(4);
    expect(wheels.reduce((a, s) => a + s.params.deltaY, 0)).toBe(500);
  });
});

describe("keyboard", () => {
  test("short text is typed key by key with Shift for symbols", async () => {
    const { run, sent, clock } = setup();
    const start = clock.time;
    expect(await run("Input.insertText", { text: "Hi @you!" })).toEqual({});
    const keys = ofType(sent, "Input.dispatchKeyEvent");
    expect(ofType(sent, "Input.insertText")).toHaveLength(0);
    expect(keys.filter((k) => k.params.key === "Shift").map((k) => k.params.type)).toEqual(["rawKeyDown", "keyUp", "rawKeyDown", "keyUp", "rawKeyDown", "keyUp"]);
    expect(keys.find((k) => k.params.key === "@")!.params).toMatchObject({ code: "Digit2", windowsVirtualKeyCode: 50, modifiers: MOD.Shift });
    const seconds = (clock.time - start) / 1000;
    expect(8 / seconds).toBeGreaterThan(2);
    expect(8 / seconds).toBeLessThan(8);
  });

  test("text over 120 characters is inserted unchanged", async () => {
    const { run, sent } = setup();
    const text = "x".repeat(121);
    await run("Input.insertText", { text });
    expect(sent).toEqual([expect.objectContaining({ method: "Input.insertText", params: { text } })]);
  });

  test("burst guard: single characters after the 120th or after 22 s cumulative burst time are inserted without delay", async () => {
    const { run, sent, clock } = setup();
    // 120-char mixed-case password burst via single-character `type` calls stays bounded around 22 s.
    await run("Runtime.callFunctionOn", { functionDeclaration: FOCUS_FORM_SOURCE, objectId: "obj-13", returnByValue: true });
    const burstStart = clock.time;
    for (let i = 0; i < 120; i++) await run("Input.insertText", { text: i % 3 === 0 ? "A" : "9" });
    const elapsed = clock.time - burstStart;
    expect(elapsed).toBeLessThan(24_000);
    expect(ofType(sent, "Input.dispatchKeyEvent", "keyDown").length).toBeGreaterThan(40);
    expect(ofType(sent, "Input.insertText").length).toBeGreaterThan(0);
    const tail = clock.time;
    await run("Input.insertText", { text: "b" });
    expect(clock.time).toBe(tail);
  });

  test("press of a shifted symbol: code and unmodifiedText fixed, real Shift around it, held 55-125 ms", async () => {
    const { run, sent } = setup();
    await run("Input.dispatchKeyEvent", { type: "keyDown", key: "@", code: "", text: "@", unmodifiedText: "@", windowsVirtualKeyCode: 0 });
    await run("Input.dispatchKeyEvent", { type: "keyUp", key: "@", code: "", windowsVirtualKeyCode: 0 });
    expect(sent.map((s) => `${s.params.type}:${s.params.key}`)).toEqual(["rawKeyDown:Shift", "keyDown:@", "keyUp:@", "keyUp:Shift"]);
    expect(sent[1]!.params).toMatchObject({ code: "Digit2", windowsVirtualKeyCode: 50, modifiers: MOD.Shift, text: "@", unmodifiedText: "2" });
    expect(sent[0]!.params).toMatchObject({ code: "ShiftLeft", windowsVirtualKeyCode: 16, location: 1 });
    const hold = sent[2]!.at - sent[1]!.at;
    expect(hold >= 55 && hold <= 125).toBe(true);
  });

  test("explicit modifier keys get their code, key code, location and natural chord spacing", async () => {
    const { run, sent } = setup();
    await run("Input.dispatchKeyEvent", { type: "keyDown", key: "Shift" });
    await run("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
    await run("Input.dispatchKeyEvent", { type: "keyUp", key: "a" });
    await run("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift" });
    expect(sent[0]!.params).toMatchObject({ code: "ShiftLeft", windowsVirtualKeyCode: 16, location: 1, modifiers: MOD.Shift });
    expect(sent[1]!.params.modifiers).toBe(MOD.Shift);
    expect(sent[1]!.at - sent[0]!.at).toBeGreaterThanOrEqual(25);
    expect(sent[3]!.at - sent[2]!.at).toBeGreaterThanOrEqual(15);
    expect(sent.at(-1)!.params).toMatchObject({ code: "ShiftLeft", modifiers: 0 });
    expect(sent).toHaveLength(4);
  });

  test("explicit Meta chord omits non-modifier keyUp on macOS, keeps it elsewhere", async () => {
    const mac = setup(1, {}, true);
    await mac.run("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Meta" });
    await mac.run("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "c", code: "KeyC", windowsVirtualKeyCode: 67 });
    await mac.run("Input.dispatchKeyEvent", { type: "keyUp", key: "c", code: "KeyC", windowsVirtualKeyCode: 67 });
    await mac.run("Input.dispatchKeyEvent", { type: "keyUp", key: "Meta" });
    expect(mac.sent.map((s) => `${s.params.type}:${s.params.key}`)).toEqual(["rawKeyDown:Meta", "rawKeyDown:c", "keyUp:Meta"]);

    const linux = setup(1, {}, false);
    await linux.run("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Meta" });
    await linux.run("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "c", code: "KeyC", windowsVirtualKeyCode: 67 });
    await linux.run("Input.dispatchKeyEvent", { type: "keyUp", key: "c", code: "KeyC", windowsVirtualKeyCode: 67 });
    await linux.run("Input.dispatchKeyEvent", { type: "keyUp", key: "Meta" });
    expect(linux.sent.map((s) => `${s.params.type}:${s.params.key}`)).toEqual(["rawKeyDown:Meta", "rawKeyDown:c", "keyUp:c", "keyUp:Meta"]);
  });

  test("password fields focused via focusForm type slower than ordinary text fields", async () => {
    const sample = "CorrectHorseBattery99!";
    const regular = setup(5);
    await regular.run("Runtime.callFunctionOn", { functionDeclaration: FOCUS_FORM_SOURCE, objectId: "obj-10", returnByValue: true });
    const t0 = regular.clock.time;
    await regular.run("Input.insertText", { text: sample });
    const regularMs = regular.clock.time - t0;

    const pw = setup(5);
    await pw.run("Runtime.callFunctionOn", { functionDeclaration: FOCUS_FORM_SOURCE, objectId: "obj-13", returnByValue: true });
    const p0 = pw.clock.time;
    await pw.run("Input.insertText", { text: sample });
    const pwMs = pw.clock.time - p0;
    expect(pwMs).toBeGreaterThan(regularMs * 1.15);

    // Tabbing away resets fieldType so the next field is not stuck at password speed.
    await pw.run("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab" });
    await pw.run("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab" });
    expect(pw.state.fieldType).toBeUndefined();
  });
});

describe("agent-browser functions", () => {
  const focus = { functionDeclaration: "function() { this.focus(); }", objectId: "obj-9", returnByValue: true };
  const focusForm = { functionDeclaration: FOCUS_FORM_SOURCE, objectId: "obj-10", returnByValue: true, awaitPromise: true };

  test("focus becomes a click into the field with hover dwell and AX focus verification", async () => {
    const { run, sent, page } = setup();
    expect(await run("Runtime.callFunctionOn", focus)).toEqual({ result: { type: "undefined" } });
    const moves = ofType(sent, "Input.dispatchMouseEvent", "mouseMoved");
    const press = ofType(sent, "Input.dispatchMouseEvent", "mousePressed")[0]!;
    expect(press.params.x >= 80 && press.params.x <= 260 && press.params.y >= 130 && press.params.y <= 152).toBe(true);
    const dwell = press.at - moves.at(-1)!.at;
    expect(dwell >= 45 && dwell <= 160).toBe(true);
    expect(page.focusedId).toBe(9);
    expect(sent.some((s) => s.method === "Runtime.callFunctionOn")).toBe(false);
  });

  test("0.45.0 focusForm clicks text fields and returns { landed: true, tag, type }; disabled, unfocusable and non-text fields pass through", async () => {
    const { run, sent } = setup();
    expect(await run("Runtime.callFunctionOn", focusForm)).toEqual({ result: { type: "object", value: { landed: true, tag: "input", type: "email" } } });
    expect(sent.some((s) => s.method === "Runtime.callFunctionOn")).toBe(false);
    await run("Runtime.callFunctionOn", { ...focusForm, objectId: "obj-7" });
    expect(sent.at(-1)).toMatchObject({ method: "Runtime.callFunctionOn", params: { objectId: "obj-7" } });

    const dis = setup();
    await dis.run("Runtime.callFunctionOn", { ...focusForm, objectId: "obj-14" });
    expect(ofType(dis.sent, "Input.dispatchMouseEvent")).toHaveLength(0);
    expect(dis.sent.at(-1)).toMatchObject({ method: "Runtime.callFunctionOn", params: { objectId: "obj-14" } });

    const inert = setup();
    await inert.run("Runtime.callFunctionOn", { ...focusForm, objectId: "obj-15" });
    expect(inert.sent.at(-1)).toMatchObject({ method: "Runtime.callFunctionOn", params: { objectId: "obj-15" } });
  });

  test("focus on something that is not a text field runs the original call", async () => {
    const { run, sent } = setup();
    await run("Runtime.callFunctionOn", { ...focus, objectId: "obj-7" });
    expect(sent.at(-1)).toMatchObject({ method: "Runtime.callFunctionOn", params: { objectId: "obj-7" } });
    expect(ofType(sent, "Input.dispatchMouseEvent")).toHaveLength(0);
  });

  test("fill clear on a focused non-empty field on macOS becomes Meta+A (without a keyUp) and Backspace", async () => {
    const { run, sent, page } = setup(1, {}, true);
    page.focusedId = 9;
    expect(await run("Runtime.callFunctionOn", { functionDeclaration: CLEAR_SOURCE, objectId: "obj-9" })).toEqual({ result: { type: "undefined" } });
    const keys = ofType(sent, "Input.dispatchKeyEvent");
    expect(keys.map((s) => `${s.params.type}:${s.params.key}`)).toEqual(["rawKeyDown:Meta", "rawKeyDown:a", "keyUp:Meta", "rawKeyDown:Backspace", "keyUp:Backspace"]);
    expect(keys[0]!.params).toMatchObject({ code: "MetaLeft", windowsVirtualKeyCode: 91, location: 1, modifiers: MOD.Meta });
    expect(keys[1]!.params).toMatchObject({ code: "KeyA", windowsVirtualKeyCode: 65, commands: ["selectAll"], modifiers: MOD.Meta });
    expect(keys[1]!.params.text).toBeUndefined();
    expect(keys[2]!.params.modifiers).toBe(0);
  });

  test("fill clear on a focused non-empty field elsewhere becomes Control+A without commands, and Backspace", async () => {
    const { run, sent, page } = setup(1, {}, false);
    page.focusedId = 9;
    expect(await run("Runtime.callFunctionOn", { functionDeclaration: CLEAR_SOURCE, objectId: "obj-9" })).toEqual({ result: { type: "undefined" } });
    const keys = ofType(sent, "Input.dispatchKeyEvent");
    expect(keys.map((s) => `${s.params.type}:${s.params.key}`)).toEqual(["rawKeyDown:Control", "rawKeyDown:a", "keyUp:a", "keyUp:Control", "rawKeyDown:Backspace", "keyUp:Backspace"]);
    expect(keys[0]!.params).toMatchObject({ code: "ControlLeft", windowsVirtualKeyCode: 17, location: 1, modifiers: MOD.Control });
    expect(keys[1]!.params).toMatchObject({ code: "KeyA", windowsVirtualKeyCode: 65, modifiers: MOD.Control });
    expect(keys[1]!.params.commands).toBeUndefined();
    expect(keys[1]!.params.text).toBeUndefined();
    expect(keys[3]!.params.modifiers).toBe(0);
  });

  test("fill clear on an unfocused non-empty field falls back to clear_control without sending global select-all", async () => {
    const { run, sent } = setup(1, {}, true);
    await run("Runtime.callFunctionOn", { functionDeclaration: CLEAR_SOURCE, objectId: "obj-9" });
    expect(ofType(sent, "Input.dispatchKeyEvent")).toHaveLength(0);
    expect(sent.at(-1)).toMatchObject({ method: "Runtime.callFunctionOn", params: { objectId: "obj-9" } });
  });

  test("fill clear on an empty rich-text editor (AX value '\\n') skips select-all and Backspace", async () => {
    const { run, sent, page } = setup(1, {}, true);
    page.focusedId = 16;
    expect(await run("Runtime.callFunctionOn", { functionDeclaration: CLEAR_SOURCE, objectId: "obj-16" })).toEqual({ result: { type: "undefined" } });
    expect(ofType(sent, "Input.dispatchKeyEvent")).toHaveLength(0);
    expect(sent.some((s) => s.method === "Runtime.callFunctionOn")).toBe(false);
  });

  test("fill clear on an empty field skips Meta+A/Backspace, and typing waits 120-280 ms after focus click", async () => {
    const { run, sent } = setup(1, {}, true);
    await run("Runtime.callFunctionOn", focusForm);
    const clickUp = ofType(sent, "Input.dispatchMouseEvent", "mouseReleased").at(-1)!;
    expect(await run("Runtime.callFunctionOn", { functionDeclaration: CLEAR_SOURCE, objectId: "obj-10" })).toEqual({ result: { type: "undefined" } });
    expect(ofType(sent, "Input.dispatchKeyEvent")).toHaveLength(0);
    await run("Input.insertText", { text: "hi" });
    const firstKey = ofType(sent, "Input.dispatchKeyEvent")[0]!;
    expect(firstKey.params.key).toBe("h");
    const gap = firstKey.at - clickUp.at;
    expect(gap >= 120 && gap <= 280).toBe(true);
  });

  test("fill clear on a readonly field falls back to original clear_control so read_only refusal runs", async () => {
    const { run, sent } = setup(1, {}, true);
    await run("Runtime.callFunctionOn", { functionDeclaration: CLEAR_SOURCE, objectId: "obj-11" });
    expect(ofType(sent, "Input.dispatchKeyEvent")).toHaveLength(0);
    expect(sent.at(-1)).toMatchObject({ method: "Runtime.callFunctionOn", params: { objectId: "obj-11" } });
  });

  test("scrollIntoView scrolls off-screen elements with wheel steps to varied positions without window.scrollBy, and falls back for nested containers", async () => {
    const landings = new Set<number>();
    for (let seed = 1; seed <= 8; seed++) {
      const { run, sent, page } = setup(seed);
      expect(await run("Runtime.callFunctionOn", { functionDeclaration: SCROLL_INTO_VIEW_SOURCE, objectId: "obj-12" })).toEqual({ result: { type: "undefined" } });
      expect(ofType(sent, "Input.dispatchMouseEvent", "mouseWheel").length).toBeGreaterThan(3);
      expect(page.scroll.y).toBeGreaterThan(1000);
      expect(sent.some((s) => s.method === "Runtime.callFunctionOn")).toBe(false);
      expect(sent.some((s) => s.method === "Runtime.evaluate")).toBe(false);
      landings.add(page.scroll.y);
    }
    expect(landings.size).toBeGreaterThan(3);

    // Nested scroll container simulation: window cannot scroll further (contentHeight == height) while element is out of view.
    const nested = setup(1, { contentHeight: 800 });
    await nested.run("Runtime.callFunctionOn", { functionDeclaration: SCROLL_INTO_VIEW_SOURCE, objectId: "obj-12" });
    expect(nested.sent.at(-1)).toMatchObject({ method: "Runtime.callFunctionOn", params: { objectId: "obj-12" } });
  });

  test("window scroll becomes a pointer move and wheel steps", async () => {
    const { run, sent } = setup();
    expect(await run("Runtime.evaluate", { expression: "window.scrollBy(0, 300)", returnByValue: true })).toEqual({ result: { type: "undefined" } });
    const wheels = ofType(sent, "Input.dispatchMouseEvent", "mouseWheel");
    expect(wheels.reduce((a, s) => a + s.params.deltaY, 0)).toBe(300);
    expect(ofType(sent, "Input.dispatchMouseEvent", "mouseMoved").length).toBeGreaterThan(0);
    expect(sent.some((s) => s.method === "Runtime.evaluate")).toBe(false);
  });

  test("window scroll moves off a panel that took the wheel and goes on", async () => {
    const panel = { left: 400, top: 300, right: 700, bottom: 500 };
    const clock = fakeClock(3);
    const page = fakePage(clock, [body, { id: 20, rect: panel }], { panel });
    const state = new InputState();
    state.pointer = { x: 500, y: 400 };
    await new Humanizer(clock).match("Runtime.evaluate", { expression: "window.scrollBy(0, 500)" })!(page.cdp, state);
    expect(page.scroll.y).toBe(500);
    expect(page.sent.some((s) => s.method === "Runtime.evaluate")).toBe(false);
    const wheels = ofType(page.sent, "Input.dispatchMouseEvent", "mouseWheel");
    expect(wheels[0]!.params).toMatchObject({ x: 500, y: 400 });
    expect(wheels.slice(1).every((w) => w.params.x < 400 || w.params.x > 700 || w.params.y < 300 || w.params.y > 500)).toBe(true);
  });

  test("window scroll runs the original call when the wheel did not move the page", async () => {
    const { run, sent } = setup(1, { wheelScrollsPage: false });
    await run("Runtime.evaluate", { expression: "window.scrollBy(0, 300)", returnByValue: true });
    expect(sent.at(-1)).toMatchObject({ method: "Runtime.evaluate", params: { expression: "window.scrollBy(0, 300)" } });
  });

  test("unrecognised commands are not handled", () => {
    const { humanizer } = setup();
    expect(humanizer.match("Runtime.evaluate", { expression: "document.title" })).toBeUndefined();
    expect(humanizer.match("Page.navigate", { url: "about:blank" })).toBeUndefined();
  });
});
