// Recognises agent-browser 0.45.0's own page JS by its exact source (cli/src/native/forms.rs and interaction.rs).
// Only whitespace is normalised, because the same function appears with different indentation.
// Anything else, including these functions from a different agent-browser version, passes through.
// RECOGNIZERS lists what the self-check (agent-browser-check.ts) looks for in the installed agent-browser binary.

/** `focus` focuses an element with this function (interaction.rs). */
export const FOCUS_SOURCE = "function() { this.focus(); }";

// Shared JS helpers in forms.rs: embedded as string literals and spliced into focus_target / clear_control at runtime.
export const EDITOR_JS = `
        const isTextControl = (n) => n.localName === 'input' || n.localName === 'textarea';
        const isOwnControl = (n) => ['select', 'option', 'optgroup', 'button'].includes(n.localName)
            && n.contentEditable !== 'true' && n.contentEditable !== 'plaintext-only';
        const isEditor = (n) => !isTextControl(n) && !isOwnControl(n) && !!n.isContentEditable;
`;
export const RETARGET_JS = `${EDITOR_JS}
        const host = this.getRootNode && this.getRootNode().host;
        const el = this.localName === 'label' && this.control && !isEditor(this) ? this.control
            : host && host.localName === 'input' ? host : this;
`;

/** The static tail of `focus_target` after `{RETARGET_JS}` in forms.rs. */
export const FOCUS_FORM_BODY = `
        const deep = (d) => {
            let a = d.activeElement;
            while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
            return a;
        };
        const before = deep(el.ownerDocument);
        let focused = false;
        const seen = (e) => { if (e.isTrusted) focused = true; };
        el.addEventListener('focus', seen, true);
        el.focus();
        el.removeEventListener('focus', seen, true);
        const after = deep(el.ownerDocument);
        let landed = after !== before;
        for (let n = after; n && !landed; n = n.parentNode || n.host) if (n === el) landed = true;
        return { landed: landed || focused, tag: el.localName, type: el.localName === 'input' ? el.type : '' };
    }`;

/** `fill` and `type` focus the control with this function (forms.rs `focus_target`). */
export const FOCUS_FORM_SOURCE = `function() {
        ${RETARGET_JS}
        ${FOCUS_FORM_BODY}`;

// Template literal embedded in the binary for `clear_control` (forms.rs), before replacing the EDITOR marker.
export const CLEAR_TEMPLATE = `function() {
        /*EDITOR*/
        if (!isEditor(this) && this.readOnly) {
            return { refuse: 'read_only', tag: this.localName, type: this.localName === 'input' ? this.type : '' };
        }
        if (isEditor(this)) {
            const doc = this.ownerDocument;
            const range = doc.createRange();
            range.selectNodeContents(this);
            const selection = doc.defaultView.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            doc.execCommand('delete');
            return;
        }
        this.select && this.select();
        this.value = '';
        this.dispatchEvent(new Event('input', { bubbles: true }));
    }`;

/** `fill` and `type --clear` empty the field with this function (forms.rs `clear_control`). */
export const CLEAR_SOURCE = CLEAR_TEMPLATE.replace("/*EDITOR*/", EDITOR_JS);

/** `scroll --selector` scrolls an element with this function and the arguments (dx, dy) (interaction.rs). */
export const SCROLL_ELEMENT_SOURCE = "function(dx, dy) { this.scrollBy(dx, dy); }";
/** `scrollintoview` scrolls an element into view with this function (interaction.rs). */
export const SCROLL_INTO_VIEW_SOURCE = "function() { this.scrollIntoView({ block: 'center', inline: 'center' }); }";
/** `scroll` without a selector evaluates `window.scrollBy(dx, dy)`, numbers formatted by Rust. */
const WINDOW_SCROLL = /^window\.scrollBy\((-?\d+(?:\.\d+)?), (-?\d+(?:\.\d+)?)\)$/;

/**
 * Per recognizer: the text fragments the agent-browser binary embeds verbatim (all must be present),
 * and what runs agent-browser's own page script again when any is missing.
 */
export const RECOGNIZERS = {
  focus: { signatures: [FOCUS_SOURCE], fallback: "focus" },
  // Rust builds focus_target via format!(..{RETARGET_JS}..), storing RETARGET_JS and FOCUS_FORM_BODY separately.
  focusForm: { signatures: [RETARGET_JS, FOCUS_FORM_BODY], fallback: "focusing fields (fill, type)" },
  // Rust builds clear_control via .replace("/*EDITOR*/", EDITOR_JS), storing EDITOR_JS and CLEAR_TEMPLATE separately.
  clear: { signatures: [EDITOR_JS, CLEAR_TEMPLATE], fallback: "clearing fields (fill, type --clear)" },
  scrollElement: { signatures: [SCROLL_ELEMENT_SOURCE], fallback: "scroll --selector" },
  // Rust builds it with format!("window.scrollBy({}, {})", ..), so only this prefix is stored contiguously.
  scrollWindow: { signatures: ["window.scrollBy("], fallback: "scroll" },
  scrollIntoView: { signatures: [SCROLL_INTO_VIEW_SOURCE], fallback: "scrollintoview" },
} as const;
export type RecognizerName = keyof typeof RECOGNIZERS;

export type Recognized =
  | { kind: "focus"; objectId: string; form?: true }
  | { kind: "clear"; objectId: string }
  | { kind: "scroll"; dx: number; dy: number; objectId?: string }
  | { kind: "scrollIntoView"; objectId: string };

export const normalize = (source: string) => source.replace(/\s+/g, " ").trim();
const FOCUS = normalize(FOCUS_SOURCE);
const FOCUS_FORM = normalize(FOCUS_FORM_SOURCE);
const CLEAR = normalize(CLEAR_SOURCE);
const SCROLL_ELEMENT = normalize(SCROLL_ELEMENT_SOURCE);
const SCROLL_INTO_VIEW = normalize(SCROLL_INTO_VIEW_SOURCE);

/** Matches agent-browser's single-argument CSS selector lookup (`document.querySelector("...")`). */
const QUERY_SELECTOR = /^document\.querySelector\("(?:[^"\\]|\\.)*"\)$/;
/** Trivial built-in reads agent-browser evaluates on every command that return identical values in an isolated world. */
const ISOLATED_READS = new Set(["1", "location.href", "document.title"]);

/**
 * Whether a `Runtime.evaluate` command is one of agent-browser 0.45.0's internal DOM/read calls that should run in
 * an isolated world rather than the page's main world. Arbitrary user `eval` calls always stay in the main world.
 */
export function shouldIsolateEvaluate(params: Record<string, any> | undefined): boolean {
  if (!params || typeof params.expression !== "string") return false;
  if (params.contextId !== undefined || params.uniqueContextId !== undefined) return false;
  const expr = params.expression.trim();
  if (ISOLATED_READS.has(expr)) return true;
  if (params.objectGroup === "ab-cursor-scan") return true;
  if (params.returnByValue !== true && params.awaitPromise !== true && QUERY_SELECTOR.test(expr)) return true;
  return false;
}

export function recognize(method: string, params: Record<string, any> | undefined): Recognized | undefined {
  if (!params) return undefined;
  if (method === "Runtime.evaluate") {
    const m = typeof params.expression === "string" ? WINDOW_SCROLL.exec(params.expression) : null;
    return m ? { kind: "scroll", dx: Number(m[1]), dy: Number(m[2]) } : undefined;
  }
  if (method !== "Runtime.callFunctionOn" || typeof params.functionDeclaration !== "string" || typeof params.objectId !== "string") {
    return undefined;
  }
  const source = normalize(params.functionDeclaration), args: any[] = params.arguments ?? [];
  if (source === FOCUS && !args.length) return { kind: "focus", objectId: params.objectId };
  if (source === FOCUS_FORM && !args.length) return { kind: "focus", objectId: params.objectId, form: true };
  if (source === CLEAR && !args.length) return { kind: "clear", objectId: params.objectId };
  if (source === SCROLL_ELEMENT && args.length === 2 && typeof args[0]?.value === "number" && typeof args[1]?.value === "number") {
    return { kind: "scroll", dx: args[0].value, dy: args[1].value, objectId: params.objectId };
  }
  if (source === SCROLL_INTO_VIEW && !args.length) return { kind: "scrollIntoView", objectId: params.objectId };
  return undefined;
}
