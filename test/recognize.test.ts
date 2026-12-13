import { describe, expect, test } from "bun:test";
import { CLEAR_SOURCE, FOCUS_FORM_SOURCE, SCROLL_INTO_VIEW_SOURCE, recognize } from "../src/recognize.ts";

// Verbatim from agent-browser 0.45.0 cli/src/native/interaction.rs.
const clearCommand = `function() {
                    this.focus();
                    this.value = '';
                    this.dispatchEvent(new Event('input', { bubbles: true }));
                    this.dispatchEvent(new Event('change', { bubbles: true }));
                }`;
const call = (functionDeclaration: string, extra: object = {}) => ({ functionDeclaration, objectId: "o1", returnByValue: true, awaitPromise: false, ...extra });

describe("agent-browser 0.45.0 functions", () => {
  test("focus (focus command and forms.rs focus_target)", () => {
    expect(recognize("Runtime.callFunctionOn", call("function() { this.focus(); }"))).toEqual({ kind: "focus", objectId: "o1" });
    expect(recognize("Runtime.callFunctionOn", call(FOCUS_FORM_SOURCE, { awaitPromise: true }))).toEqual({ kind: "focus", objectId: "o1", form: true });
    // Different indentation still matches after whitespace normalization.
    expect(recognize("Runtime.callFunctionOn", call(FOCUS_FORM_SOURCE.replace(/\n\s*/g, "\n")))).toEqual({ kind: "focus", objectId: "o1", form: true });
  });

  test("clear (forms.rs clear_control)", () => {
    expect(recognize("Runtime.callFunctionOn", call(CLEAR_SOURCE, { awaitPromise: true }))).toEqual({ kind: "clear", objectId: "o1" });
    expect(recognize("Runtime.callFunctionOn", call(CLEAR_SOURCE.replace(/\n\s*/g, " ")))).toEqual({ kind: "clear", objectId: "o1" });
  });

  test("scroll: element, window and scrollIntoView", () => {
    const args = { arguments: [{ value: 0 }, { value: 300 }] };
    expect(recognize("Runtime.callFunctionOn", call("function(dx, dy) { this.scrollBy(dx, dy); }", args))).toEqual({ kind: "scroll", dx: 0, dy: 300, objectId: "o1" });
    expect(recognize("Runtime.callFunctionOn", call(SCROLL_INTO_VIEW_SOURCE))).toEqual({ kind: "scrollIntoView", objectId: "o1" });
    expect(recognize("Runtime.evaluate", { expression: "window.scrollBy(0, 300)", returnByValue: true })).toEqual({ kind: "scroll", dx: 0, dy: 300 });
    expect(recognize("Runtime.evaluate", { expression: "window.scrollBy(-12.5, 0)" })).toEqual({ kind: "scroll", dx: -12.5, dy: 0 });
  });

  test("anything else passes through", () => {
    expect(recognize("Runtime.callFunctionOn", call(clearCommand))).toBeUndefined();
    expect(recognize("Runtime.callFunctionOn", call("function() { this.focus(); return 1; }"))).toBeUndefined();
    expect(recognize("Runtime.callFunctionOn", call("function() { this.focus(); }", { arguments: [{ value: 1 }] }))).toBeUndefined();
    expect(recognize("Runtime.callFunctionOn", { functionDeclaration: "function() { this.focus(); }" })).toBeUndefined();
    expect(recognize("Runtime.callFunctionOn", call("function(dx, dy) { this.scrollBy(dx, dy); }"))).toBeUndefined();
    expect(recognize("Runtime.callFunctionOn", call(SCROLL_INTO_VIEW_SOURCE, { arguments: [{ value: 1 }] }))).toBeUndefined();
    expect(recognize("Runtime.evaluate", { expression: "window.scrollBy(0, 300); 1" })).toBeUndefined();
    expect(recognize("Runtime.evaluate", { expression: "window.scrollBy(NaN, inf)" })).toBeUndefined();
    expect(recognize("Runtime.evaluate", { expression: "document.title" })).toBeUndefined();
  });
});
