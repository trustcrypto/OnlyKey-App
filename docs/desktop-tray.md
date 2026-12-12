# Desktop tray architecture

NW.js runs multiple JavaScript contexts for this app. **Do not move tray code without reading this.**

## NW.js version pin (required on Windows)

**Do not use NW 0.105+ for tray menus on Windows.** v0.105.0 broke `MenuItem` click handlers ([issue #8313](https://github.com/nwjs/nw.js/issues/8313), [#8317](https://github.com/nwjs/nw.js/issues/8317)): the icon and menu render, clicks do nothing. This matches “`initTray complete` but no `menu click` logs.”

`package.json` pins `"nw": "0.104.1"` (normal flavor, not `-sdk`) until NW.js ships a verified fix.

## The pattern that works on NW.js

The maintained reference is [nw-tray-example](https://github.com/nwutils/nw-tray-example): tray + menu are created in the **main window** from a script loaded at document start (`index.js` / our `desktopInject.js`). NW.js [documents](https://docs.nwjs.io/References/Tray/) that trays in navigable pages can break after reload; this app is a single-page React app on `dist/index.html`, so the tray outlives the session.

## What we tried and why it failed (NW 0.105 / Windows)

| Approach | Result |
|----------|--------|
| `bg-script: desktopBg.html` | **Never executed** in headless/integration runs — no `tray-ready.json`, empty debug log |
| `Window.open(desktopBg.html)` + inline `<script>` | Script ran in **main** renderer (`startBackground` logged `dist/index.html`) |
| Child window + `inject_js_start` | Tray init in `_generated_background_page.html`; **menu clicks never fired** |
| Off-screen 1×1 `show: true` host | **White blob** upper-left; menus still dead |
| `hostWin.eval()` bootstrap | `require is not defined` — eval VM has no Node |

Those experiment files were never shipped and are not in the tree. Do **not** reintroduce a tray host window or `bg-script` without re-verifying on real Windows NW 0.105.

## macOS packaged app

`nw.App.startPath` is cwd at process start. Finder launches set cwd to `/`, so `startPath/desktopBg.cjs` and `startPath/resources/ok-tray-logo.png` do not exist. Resolve the app root from `__dirname` / `Contents/Resources/app.nw`, and `require('./desktopBg.cjs')` from `desktopInject.js`.

Do **not** pass `title: undefined` into `nw.Tray` — macOS draws that string next to the icon. Only set `title` on Linux. Color tray artwork needs `iconsAreTemplates: false`.

## Current rule

1. `package.json` → `window.inject_js_start: desktopInject.js` calls `desktopBg.cjs` → `start()`.
2. `window.show` is **false**. `desktopInject.js` shows the window at document-start, except an autostart launch (`--hidden`), which stays in the tray. Do not set `show` back to `true` — that flashes a window on login.
3. `start()` clears stale `tmp/tray-*`, binds close-to-tray, calls `initTray()` in the **main renderer**, polls `tmp/tray-command.json` (for tests / fallback). It also polls `~/.config/OnlyKey/app-tmp/tray-command.json`, which the Linux `onlykey-launch` wrapper writes.
4. Tray menu `click` handlers call `dispatchTrayCommand()` → `processTrayCommand()` in the same renderer. The autostart checkbox label is **Autostart to tray**. `loginAutostart.cjs` registers one login entry that passes `--hidden --onlykey-autostart`: Windows `HKCU\...\Run\OnlyKey` (and clears a disabled StartupApproved flag; the old value was named `nw` and Task Manager left it off), macOS LaunchAgent `to.crp.onlykey` via `open -gj` on the app bundle (legacy helper agents are removed so Dock icons do not accumulate; Login Items are removed later, while the window is visible), Linux `~/.config/autostart/OnlyKey.desktop` through `onlykey-launch`. Inside Flatpak the sandbox cannot write that folder: `loginAutostart.cjs` asks the XDG Background portal through `flatpakPortal.cjs`, the portal writes the entry on the host, and the checkbox follows the portal's answer (a desktop without a Background portal cannot autostart the Flatpak).

The first time a visible window is about to ask System Events to list Login Items, `LoginItemAccessHost` shows the shared confirm dialog. The desktop shell waits for Continue or Not now by calling `onlykeyAskLoginItemAccess` on the page window (`nw.Window.get().window`). The document-start inject script does not share that page's JavaScript globals, so the shell keeps checking the page window until React registers the callback. Continue, then choose Allow on the macOS prompt. Not now leaves those Login Items until the next time the window is opened. The tray is already up, so the note does not block it. A `--hidden --onlykey-autostart` launch does not show that note and does not run the AppleScript; the LaunchAgent is still registered. A stored autostart "off" is not turned back on. `NSAppleEventsUsageDescription` in `resources/osx/Info.plist` is the purpose line macOS can show on the prompt.
5. A second launch while the window is hidden (Start menu, Dock, Applications, taskbar pin, CLI — anything that hits the same executable) is Chromium single-instance. `nw.App` `open` (Windows/Linux) and `reopen` (macOS) call `executeShowMainWindow()`. A second `--hidden` autostart does not.
6. `scripts/start-desktop.mjs` clears tray tmp files before launch and `taskkill`s stale `nw.exe` on exit.

## localStorage in the shell files

`desktopBg.cjs` and `userPreferences.cjs` are loaded with `require()` and run in NW.js's Node context. Up to NW 0.105 (Node 24) a bare `localStorage` there is the page's. From NW 0.106 (Node 25) Node has its own `localStorage` global, which is an object without methods (Node 25) or `undefined` (Node 26), so writes from the shell never reach the page. The visible symptom is an autostart launch (`--hidden`) that opens its window, because the React side (`src/desktop/windowVisibility.ts`) reads `onlykeySuppressShow` from the page's storage; tray preferences also stop being shared.

Shell files must take the storage from `pageStorage()` in `userPreferences.cjs` (`nw.Window.get().window.localStorage`). Do not use a bare `localStorage` in them.

## Hide-to-tray caveat

Chromium may throttle a **hidden** main renderer; tray menus can stop firing after hide-to-tray. Mitigations in place:

- `package.json` `chromium-args` disables background throttling
- Main polls `tmp/tray-command.json` if a cross-context path is needed later

If hide-to-tray regresses menu clicks, next step is **minimize-to-tray** (stay visible to OS, drop from taskbar) rather than another host window.

## Linux empty right-click menu

On Cinnamon/Mint/GNOME StatusNotifier, **never** mutate an already-assigned tray menu with `menu.remove()` / `menu.insert()` after `tray.menu = menu`. That pattern (used to refresh checkbox state after async `autoLaunch.isEnabled()`) leaves an **empty** context menu while `tray-ready.json` still reports 6 labels.

Correct pattern (see `buildTrayMenu` / `assignTrayMenu` in `desktopBg.cjs`):

1. Resolve autostart enabled state **before** first menu paint.
2. Build a full `nw.Menu` with final checkbox values.
3. Assign `tray.menu` once (re-assign on Linux after ~250ms).
4. On preference toggles, **rebuild** a new menu and reassign — do not remove/insert in place.

## File IPC

| File | Purpose |
|------|---------|
| `tmp/tray-ready.json` | Tray created (tests wait on this) |
| `tmp/tray-command.json` | Optional command path for harnesses |
| `tmp/suppress-show.json` | Hide-to-tray suppress flag |
| `tmp/tray-debug.log` | Debug when `--onlykey-tray-debug` / `--devtools` |

## Testing

```bash
npm run verify:tray
npm run test:desktop
```

Integration tests simulate the command file path when the main window is hidden; they do not click the real OS tray menu.