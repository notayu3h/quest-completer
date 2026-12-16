# Quest Completer (macOS)

Completes **"play a game for 15 minutes"** Discord quests on a Mac, without the game.
The macOS answer to [markterence/discord-quest-completer](https://github.com/markterence/discord-quest-completer),
which is Windows-only by the author's own note ("I don't have a macOS machine to test on").

Search a game, pick a duration, hit Play. A tiny fake `.app` for that game starts, Discord
detects it and credits the quest itself, and the window shows the countdown. No game install,
no Discord token, no client mod, nothing patched.

## What you need

- **macOS 11 or newer** — Apple silicon or Intel (the app is universal).
- **Discord for Mac**, installed, open and signed in.

That is the whole list. The Node runtime the engine uses is bundled inside the app, so there
is nothing to `brew install` and no terminal step.

## Install

Download the latest disk image from
[**Releases**](https://github.com/notayu3h/quest-completer/releases/latest)
(`Quest-Completer-v1.1.dmg`, 86 MB), open it, and drag **Quest Completer** onto
**Applications**. The image is universal (Apple silicon + Intel) and has the Node runtime
inside it, so those 86 MB are the whole download.

The app is ad-hoc signed (there is no Apple Developer ID), so if macOS calls it "unidentified
developer" or "damaged" after a download, either right-click the app and choose **Open** once,
or clear the quarantine flag:

```
xattr -dr com.apple.quarantine "/Applications/Quest Completer.app"
```

Rebuild it yourself instead: see **Build from source** below.

## Build from source

Building needs Node.js (its binary is copied into the bundle) plus the Xcode Command Line Tools
(`swiftc`, `clang`, `codesign`, `lipo`, `hdiutil`):

```
xcode-select --install
git clone https://github.com/notayu3h/quest-completer.git
cd quest-completer
./build-app.sh             # -> Quest Completer.app (universal, bundled node)
./build-app.sh --dmg       # -> dist/Quest Completer.dmg as well
```

The shell and the runner are compiled for arm64 and x86_64 and `lipo`'d together, the Node
runtime and the prebuilt runner are copied into the bundle, and the result is ad-hoc signed.
If the `node` on your PATH is single-architecture, point the build at a universal one with
`DQC_NODE=/path/to/node ./build-app.sh`.

## First run: the setup wizard

On first launch — or whenever Discord is missing — a setup sheet checks the only things that
can go wrong and fixes what it can:

| check | what it does |
|---|---|
| Discord desktop app | finds or reports it missing, with a Download button |
| Discord is open | reports it, with an Open Discord button |
| Game Activity is visible | tells you the Discord setting to switch on for status display |
| Runtime | confirms the bundled Node runtime and the 10,471-game catalog |
| Detection test | plays a real fake game, asks macOS LaunchServices whether it registered as a running app — the same data Discord's own observer uses — then keeps it up a few seconds so you can watch your profile flip |

The wizard auto-opens only when needed; after that it lives in the header **Setup** button (and
*Setup & Diagnostics…* in the app and menu-bar menus). If Discord is closed, the main window
shows a one-line banner with an Open Discord button instead.

## The app

- One window, typed search over every game Discord can detect, single-click play.
- **Several games at once**: each Play adds a card with its own countdown and its own × to stop
  just that one. Discord tracks every running game separately, so N play-quests tick in parallel
  (each heartbeat carries its own `application_id`).
- Closing the window hides it — the quest keeps running. Reopen from the menu bar
  (gamepad icon) or the Dock. `⌘Q` quits and stops the fake game.
- Menu bar: *Setup & Diagnostics…*, *Stop all games*, *Restart engine* (does not interrupt
  running games), *Open Data Folder*, *Quit*.
- Everything the app needs is inside the bundle (shell, Node runtime, prebuilt runner, game
  catalog), so no runtime toolchain is needed.
- State, the compiled runner and the generated fake games live in
  `~/Library/Application Support/Quest Completer/` (`engine.log` there if anything misbehaves).
  The app bundle itself stays read-only.

## What it does

`PLAY_ON_DESKTOP` only. Video quests are a button in the quest panel; stream quests need you
actually Live with a second person in the voice channel; achievement quests are earned in the
game. This covers the one type that is otherwise unreachable without installing the game.

## How detection actually works (from Discord's own client bundle)

Read out of `web.7313b47fcaa51471.js`, so this is the real thing, not folklore:

```js
M = uF() ? 'win32' : cX() ? 'darwin' : j9() ? 'linux' : null   // this client's platform
...
if (xl()) for (let n of e.executables) g.set(n.name, t.id)      // xl() = windows||darwin||linux
```

That is `GameStore`'s `byExecutable` index, and the only guard on it is **"is a desktop
client"** — there is no `e.os === platform` filter. Every executable name Discord knows goes in
the index, Windows `.exe` names included, on macOS too. Game lookups then use the basename of
the process path and, failing that, its last two path segments:

```js
findGame() { ... getGameByExecutable(exePath.split('/').pop())
                 getGameByExecutable(exePath.split('/').slice(-2).join('/')) ... }
```

which is why the detection table stores mac entries as paths like `_retail_/world of warcraft.app`
and `osx64/dota2.app`, and this tool mirrors that nesting instead of inventing flat names.

Only **73 of the 11,269 executables** in `GET /api/v9/applications/detectable` are `os: "darwin"`
— 68 games. So:

| entry used | games | how the fake process is shaped |
|---|---|---|
| native mac `.app` name | 68 | a real `LSRegistered` bundle, e.g. `…/hollow knight silksong.app` |
| Windows `.exe` name | 10,471 | a bare binary at the entry's own path, subdirectories included |

Anything tagged `win` in the app (and `win name` in `list`) uses the bare-process shape.

## How it works

1. `runner.m` compiles into a **~85 KB** universal AppKit binary: accessory activation policy,
   a small window, exits on `SIGTERM` or `-duration`.
2. Play mirrors the entry into `games/<game>/<path>`: for a macOS entry that is a bundle —
   `world of warcraft.app` inside `_retail_/`, `java.app` for Minecraft with
   `net.minecraft.client.main.Main` as argv — with an `Info.plist`, the runner as
   `CFBundleExecutable`, and an `lsregister` call. For a Windows entry it is just the binary at
   the entry's own relative path, e.g. `games/zenless-zone-zero/zenlesszonezero game/
   zenlesszonezero.exe`.
3. Bundles launch with `open -n -g <bundle> --args -duration <sec>`; bare-process games are
   spawned directly. LaunchServices reports a real application either way:

   ```
   "Hades"   bundleID="com.dqc.hades"
             executable path=".../Hades.app/Contents/MacOS/hades.exe"
             pid = 10783  type="UIElement"
   ```

4. Discord detects it and sends the quest heartbeats itself. No API call, no progress
   spoofing, no patched store.

## Checking that it worked

The setup wizard's **Run test** does this automatically: it plays the fake Fortnite bundle and
confirms LaunchServices registered it as a running app within a couple of seconds (Discord logs
the same bundle as `visibleGame=Fortnite`). To check by hand: Discord → Settings → **Game
Activity** → "Display currently running game as status message" on. Start a game; your profile
status should flip to it within ~30–60 s. If nothing appears, try a game tagged `mac` to separate
"my names are wrong" from "detection is off".

## CLI

The same engine without the window (development only — needs `node` on PATH):

```
node cli.mjs                     # search + picker
node cli.mjs play hades          # 15 min default, --minutes N
node cli.mjs play zenless        # adds a second game alongside the first
node cli.mjs list [filter]       # 10,471 games
node cli.mjs status              # every running game
node cli.mjs stop [game]         # one game, or all of them
node cli.mjs clean               # stop everything, delete generated games
node cli.mjs refresh             # re-fetch the detectable list
```

Several `play` calls stack up; playing the same game again restarts it. State lives in
`build/state.json` (or inside the app's Application Support folder) as a list, and finished
games drop out on their own.

## The one thing that has to be right

Discord's macOS process observer only reports applications **that own a window** — a bare run loop
is invisible to it. That is why the dummy game shows a small "<game> — running" window with a
countdown: it is the window that gets it into the observer's list, with a `windowHandle`.

The same is true of the shape: the observer reports **what the process path ends with**.
A macOS entry is a bundle path, so it needs a real `.app`; a Windows entry is a file path, so an
`.app` wrapper actually *hides* it and a bare binary matches. Measured, not guessed:

| fake process | logged as |
|---|---|
| `…/fortniteclient-mac-shipping.app/Contents/MacOS/fortniteclient-mac-shipping` | `visibleGame=Fortnite` |
| `…/Hades.app/Contents/MacOS/hades.exe` | nothing (invisible game name) |
| `…/hades.exe` (bare) | `visibleGame=Hades` |
| `…/zenlesszonezero game/zenlesszonezero.exe` (bare, nested) | `visibleGame=Zenless Zone Zero` |

Verified against Discord 0.0.427 with a real Fortnite quest (id `1565470298264838154`):

```
[RunningGameStore] Running Games Changed
[Clips] decider: handleRunningGamesChange visibleGame=Fortnite
        newPrimaryKey=file:///.../fortniteclient-mac-shipping.app/:Fortnite

REQ  /api/v9/quests/1565470298264838154/heartbeat
     {"application_id":"1402418703554842694","terminal":false,
      "executable_path":"fortnite/fortniteclient-mac-shipping.app"}
RES  {"progress":{"PLAY_ON_DESKTOP":{"value":358,...}}}   ← then 417 a minute later
```

So the client matches the process path against the executables in its table, resolves the
application id, and sends the quest heartbeat itself. Progress advanced 59 s per 60 s of running.

Windows-only titles work too — Zenless Zone Zero (`zenlesszonezero game/zenlesszonezero.exe`,
zero macOS executables in the table):

```
REQ /api/v9/quests/1575505398306185350/heartbeat
    {"application_id":"1257819671114289184","terminal":false,
     "executable_path":"zenlesszonezero game/zenlesszonezero.exe"}
```

## Icon

`app/AppIcon.svg` — a white gamepad with a green completion badge on a blurple squircle: a game
that is done without the game. `app/StatusIcon.svg` is the matching monochrome menu-bar template.
Both are rendered from the SVG sources; `AppIcon.icns` and `status.png` are committed so the
build needs no rasteriser.

## Caveats

- **Discord has been enforcing against quest automation since April 2026**: quest access
  suspensions citing "Inauthentic Quest Completion", plus an account-standing violation. This
  tool is the least fake of the options (a real process, real detection, real heartbeats from
  the real client), but the risk is not zero.
- Detection is verified live against Discord 0.0.427 on macOS: the fake Fortnite bundle is
  logged as `visibleGame=Fortnite` and shows up in the client's running-games list. The quest
  heartbeat itself still depends on Discord's own network/session, as it always does.
- The app is ad-hoc signed; there is no notarised Developer ID build.
- Not affiliated with Discord. Use at your own risk, and only on accounts you can afford to lose.

## Layout

```
Quest Completer.app     # built bundle (gitignored)
dist/                   # packaged DMG from build-app.sh --dmg (gitignored)
app/main.swift          # native shell: window, status item, engine lifecycle
app/Info.plist
app/AppIcon.svg .icns   # app icon
app/StatusIcon.svg, status.png   # menu-bar template
build-app.sh            # rebuild the bundle (universal, bundled node, optional DMG)
ui.mjs, ui.html         # local server + page the shell shows (setup wizard included)
cli.mjs                 # engine: search, bundle builder, progress
runner.m                # the small dummy process (AppKit, universal)
data/games.json         # 10,471 games + every executable name Discord ships
```

Concurrency is why state is a list: `games[]` holds one entry per running fake game, and each
one sends its own heartbeats to its own quest.
