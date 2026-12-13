---
name: agent-browser-humanize
description: Use with agent-browser when it reaches Chrome through the agent-browser-humanize proxy. Covers which commands produce human input and which still reveal automation, how to see console output and page errors, and how to share one browser with other sessions and agents.
---

# agent-browser through agent-browser-humanize

agent-browser reaches Chrome through agent-browser-humanize, a local CDP proxy. It turns agent-browser's input into a person's input and hides DevTools traces from pages. Use agent-browser as usual; this skill covers only what is different. The full command reference is `agent-browser skills get core`.

This assumes the setup from the project README: agent-browser's `cdp` points at the proxy, with `pinTab` and `noAutoDialog` on.

## Sessions and tabs

- When your environment names the session for you (`AGENT_BROWSER_SESSION` is set), never pass `--session`. Otherwise give each task a session name that no other task or agent will use: a short prefix for yourself, the task and a random suffix, such as `--session cc-invoice-7k2q`, and pass it on every command. Sessions with the same name share one tab.
- `open <url>` opens a new tab for the session and pins the session to it. Other sessions' tabs and people's tabs are left alone.
- A session acts on one tab at a time. `tab new <url>` and `tab <tab>` switch to another tab and move the pin. Label extra tabs to tell them apart: `tab new --label docs <url>`, then `tab docs`.
- Tabs open in the background, and the proxy keeps your tabs visible and focused for the page. You never need to bring a tab to the front.
- A link or script that opens a new tab does not switch the session. List the tabs with `tab` and switch to it.
- Refs belong to one tab: run `snapshot -i` again after switching.
- `tab` lists every tab in the browser. Switch only to tabs your task opened.
- You do not clean up. The proxy closes your tabs once you have not used them for an hour; tabs you are still using, and tabs a person is working in, stay. `close` closes them at once and is optional.
- `tab_gone` means your tab is no longer there: it was closed after an hour without use or by `close`, or Chrome restarted. `open` fails the same way. Go on with `tab new <url>`; what you are signed in to is kept, what was typed into the page is not. Never take over another tab.
- To reset a single site's corrupted session or risk tokens in Chrome's default profile without touching other logins, run `agent-browser-humanize clear-site --close-tabs <domain>...` (include related challenge domains when needed, e.g. `clear-site --close-tabs x.com twitter.com arkoselabs.com`; omit `--close-tabs` to leave tabs open). Note that `clear-site` always clears the default profile, not an ephemeral context.
- For an isolated in-memory session (clean storage/cookies for A/B comparing against the resident profile or probing without polluting it), set `AGENT_BROWSER_CDP_HEADERS='{"X-Humanize-Owner":"<session>","X-Humanize-Ephemeral":"1"}'` (`X-Humanize-Owner` is required). The proxy runs the session in an in-memory `BrowserContext` (sharing the same host IP and device fingerprint) and disposes it when the session ends.

## What pages can see

The proxy turns `click`, `hover`, `fill`, `type`, `press`, `scroll`, `scrollintoview`, `mouse wheel`, and `mouse down`/`move`/`up` drags into human input: the pointer enters from a viewport edge, travels along an asymmetric path to a random point in the element, pauses briefly before pressing, holds clicks naturally, types text key by key at an everyday desktop speed (slower in password fields), and scrolls with a velocity-enveloped wheel sequence. On an already-empty field, `fill` clicks and types directly without sending select-all or Backspace. Text longer than 120 characters is inserted at once, so use `fill` for long text. Nested scrollable containers in `scrollintoview` may still fall back to native scrolling.

These still run page JavaScript, change the DOM or produce input no person could, and pages can detect them:

- `find`, `nth` and CSS selectors: use refs from `snapshot` instead.
- `check` / `uncheck`: use `click` on the checkbox ref instead.
- `select`: open the dropdown with `click`, or Tab to it, then `press` the option's first letter, arrow keys and Enter.
- `screenshot --full`, `--annotate` and element screenshots: capture the viewport only.
- `eval`: only when nothing else works.
- Never bypass the proxy (`--cdp` directly to Chrome's debugging port, `--auto-connect`) and never distort the browser viewport with `set viewport` or `set device`.

Keep an organic human pace: avoid fixed integer `sleep` loops (such as always running `sleep 2` or `sleep 3`) and do not fire actions back to back. On a freshly opened page, vary your pauses and scroll or read before jumping straight into the target form.

Do not rely solely on `snapshot -i`: `-i` lists only interactive controls and hides `<p>` text, status banners, and `role="alert"` risk or validation messages. Whenever clicking a button or submitting a form does not advance the page as expected, run a full `snapshot` (without `-i`) or `get text` to read page messages before acting again. Every `snapshot` scans the page, so read it once, act on its refs, and snapshot again only after the page changes.

## Console output and page errors

The proxy blocks `Runtime.enable`, so the CDP Runtime domain is not enabled for pages. Runtime events (`Runtime.consoleAPICalled`, `Runtime.exceptionThrown`, execution context events and others) do not reach agent-browser, and commands that depend on them, such as `console` and `errors`, return nothing. Commands that call `Runtime.evaluate` or `Runtime.callFunctionOn` directly, such as `eval` and `get`, are unaffected.

To debug, run `agent-browser-humanize runtime on <session>`. It enables the Runtime domain on the session's current tab, and console messages and exceptions from before are replayed. When done, run `agent-browser-humanize runtime off <session>`, which disables it on every tab the session turned it on for. When your environment names the session (`AGENT_BROWSER_SESSION`), leave `<session>` out. If you run agent-browser with `--namespace <name>`, pass the same option to both commands.

## Notes

- Dialogs stay open. When a command reports an `alert`, `confirm` or leave-page dialog, wait a second or two, then `dialog accept` or `dialog dismiss` as intended.
- Other sessions and agents may use the browser at the same time. They share its cookies, accounts and download setting: run important actions on one account one after another, and after a download, check that the file arrived and download it again if it did not.
- For sign-ins, use the credential tool your environment provides; never ask for secrets in chat. In high-risk flows (account registration, auth, or anti-bot gates), if a site displays a risk block, CAPTCHA, or repeated verification failure, stop immediately instead of retrying blindly and ask the user to take over, naming the site, the tab's title and the step.
- `The user has taken over this tab. Wait until they hand it back.` means a person is using your tab. Stop acting on it; reading it (`snapshot`, `get`, `screenshot`) is fine. Wait for them to hand it back, then try again.
- If agent-browser cannot connect (Chrome or the proxy is not running), or the proxy reports an `incompatible agent-browser` error because the installed agent-browser version changed its page functions, report it. Do not fall back to headless, bypass the proxy, or start another browser.
- Whether a site lets you in also depends on the network and the account, which the proxy does not change. If you are blocked, report it. Do not change the User-Agent or other identity settings: that only makes the browser inconsistent.
