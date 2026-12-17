---
name: google-flow
description: Generate images with Google Flow (flow.google.com, Nano Banana models) by driving a signed-in Chrome over the DevTools protocol (CDP), headless by default, with no API key and no password handed to the agent. Batch-renders a prompts JSON file with a per-prompt aspect ratio (8:1 to 1:8), saves Flow's original files (optionally with a clearly labelled local 2x upscale), and refuses to generate when Flow shows a credit cost unless explicitly allowed. Use when asked to generate or batch-generate images with Google Flow or Nano Banana, to save pictures from a Flow project, to start, sign in or repair the Flow Chrome session, or when the Flow scripts break after Flow changes its page.
---

# Google Flow image generation

Turns image prompts into image files with Google Flow, the web app at flow.google.com. A human signs
a dedicated Chrome profile into Google once; after that the scripts drive that browser over CDP.
The agent never sees, types or stores a password.

Paths below are relative to this skill's folder (for example `~/.claude/skills/google-flow` or a
project's `.claude/skills/google-flow`). Run the scripts from that folder or give their full path.
Every script prints its usage with `--help`.

| file | job |
| --- | --- |
| `scripts/launch_chrome.mjs` | start the dedicated Chrome (headless by default), `--visible`, `--sign-in`, `--status`, `--stop` |
| `scripts/flow_batch.mjs` | prompt after prompt: set the ratio, check the cost, generate, wait, save |
| `scripts/flow_download.mjs` | save pictures already in a project by media id; `--probe` records Flow's page after a UI change |
| `scripts/flow_common.mjs` | shared selectors and helpers: the one place to fix when Flow changes |
| `examples/prompts.example.json` | a prompts file to copy |

Configuration is only environment variables and flags:

| variable | default | meaning |
| --- | --- | --- |
| `FLOW_CDP_URL` | `http://127.0.0.1:$FLOW_CDP_PORT` | CDP endpoint the scripts attach to (`--cdp`) |
| `FLOW_CDP_PORT` | `9222` | CDP port for the launcher and the scripts (`--port`) |
| `FLOW_PROJECT_ID` | none | project id or URL to work in; its tab is used, or opened (`--project`) |
| `FLOW_PROFILE_DIR` | `~/.google-flow-skill/chrome-profile` | the dedicated Chrome profile (`--profile`) |
| `CHROME_PATH` | auto-detected | Chrome executable (`--chrome`) |
| `FLOW_GEN_TIMEOUT_MS` | `180000` | how long one prompt waits for its pictures (`--timeout <sec>`) |

---

## Setup (once per machine)

1. **Dependencies:** `npm install` in this folder (Node 20+). It brings `playwright-core` (no bundled
   browsers: it drives the installed Chrome) and `sharp`.
2. **Sign in. A human does this, once.**
   ```
   node scripts/launch_chrome.mjs --sign-in
   ```
   A visible Chrome opens on the dedicated profile **without** a debug port. The user signs in with
   the Google account they use for Flow, opens https://flow.google.com once and accepts its terms,
   then closes the window with its X button so the session is written to disk. The sign-in persists
   in the profile. Never ask for, type or store credentials yourself; if the session expires, ask the
   user to repeat this step.
3. **A project.** Generation only works inside a project (`https://flow.google.com/project/<id>`),
   never on the project list. The user creates one in Flow (any browser signed into the same account,
   or `launch_chrome.mjs --visible`) and you pass its id as `FLOW_PROJECT_ID` or `--project`.
   Prefer a project with few pictures for batches (see "Where Flow bites", 6).

## Every session

```
node scripts/launch_chrome.mjs            # headless (--headless=new), CDP on 127.0.0.1:9222
node scripts/launch_chrome.mjs --status   # must print the CDP Browser string and a /project/<id> tab
```

A Chrome already serving CDP with this profile is reused, not restarted. `--visible` opens a real
window instead (keep it un-minimized), `--stop` shuts the profile's Chrome down (gracefully over CDP
first). With `FLOW_PROJECT_ID` set the launcher opens that project, and the scripts open it in a new
tab when no tab is on it.

### Why a dedicated profile: three silent traps

| trap | what you see | why |
| --- | --- | --- |
| debug port on the everyday profile | flag accepted, port never opens | Chrome 136+ ignores `--remote-debugging-port` on the default user-data dir |
| copying a signed-in profile | the copy starts signed out | App-Bound Encryption (Chrome 127+) ties cookies to the original directory |
| signing in under CDP | "This browser or app may not be secure" | Google refuses sign-in in a browser started with a debug port |

So the profile is its own directory, signed into once without the port (`--sign-in`), then used in
place with the port. The launcher refuses Chrome's default profile directory.

Three more facts that cost hours:
- `--headless=new` works and passes Flow: a virtual 1920x1080 screen, menus, hover and screenshots
  all work. It is the default.
- A **minimized** visible window paints no frames: clicks and screenshots time out. The scripts
  restore a minimized window; do not minimize it again.
- A **background tab** gets no animation frames, so Flow's menus never open. The scripts call
  `bringToFront()` on the tab they use; keep one project tab per batch.

---

## Credit safety

Flow shows a cost line in the composer's settings panel ("Generating will use 0 credits").

- The batch reads it whenever the ratio or the settings chip changes and **stops before generating**
  when it is above 0 **or unreadable** (fail closed). `--allow-credits` lifts that. Pass it only when
  the user explicitly agreed to spend credits on this job, never on your own initiative.
- It also stops when the panel is on Video, or (when no Image/Video toggle can be read) the chip names
  no image model.
- **Model rule: always Nano Banana 3.** The batch selects it in the settings panel's model dropdown
  and stops if the chip does not read `Nano Banana 3` afterwards. It cost 0 credits and returns
  2048x2048 squares when checked on 17 December 2026; the cost check above still applies. Use another
  model only when the user names it for the job (`--model "<name>"` or `FLOW_MODEL`). When you
  generate any other way (MCP tool, by hand), pick Nano Banana 3 too.
- The batch never changes the thinking level or the x1..x4 count: what the chip shows is what runs
  (it prints it as `composer:`). If the user wants another count, they set it in Flow (or you do in
  a `--visible` window, with their consent), then run the batch.
- The probe and the download script never generate.

## Generating: the batch

```
node scripts/flow_batch.mjs prompts.json out/run-1 [--upscale] [--allow-credits] [--project <id>] [--timeout <sec>]
```

`prompts.json`:

```json
[
  { "name": "harbor-dawn", "ratio": "16:9", "prompt": "Photorealistic harbor at dawn, ..." },
  { "name": "poster-forest", "ratio": "2:3", "prompt": "Minimal travel poster of a misty forest, ..." }
]
```

- `name`: lowercase letters, digits and dashes, unique (it becomes the file name).
- `ratio`: one of `16:9 4:3 1:1 3:4 9:16 3:2 2:3 5:4 4:5 21:9 4:1 1:4 8:1 1:8`. The batch picks it in
  the panel's ratio dropdown and **stops** if it cannot confirm the choice, and again if a picture
  still comes out in another shape.
- `prompt`: the text typed into Flow's prompt box.

Files in the output folder:

| file | what |
| --- | --- |
| `<nn>-<name>.<ext>` | Flow's original (`=s0`, usually JPEG) of the prompt's first picture |
| `<nn>-<name>-2.<ext>`, `-3`, ... | further pictures (x2..x4, or late ones) |
| `<nn>-<name>-2x-local.jpg` | with `--upscale` only: a LOCAL 2x Lanczos enlargement (see Upscaling) |
| `<nn>-<name>-stopped.png` | screenshot when the batch stopped at that prompt's settings |
| `results.json` | one entry per picture or problem |

A `results.json` entry for a picture: `name`, `ratio`, `ok` (shape matches), `uuid` (Flow's media
id), `file`, `size`, `actualRatio`, `genSecs` (Generate to picture), `late`, `credits`, `method`
(`flow-original`) and, with `--upscale`, `upscaled: { file, size, method: "local-lanczos-2x" }`.
A problem entry has `ok: false` and a `reason`; a "no picture" entry later answered by a late picture
gets `superseded: true`.

Exit code 0 only when every prompt produced a picture and no entry is an unresolved problem; 1
otherwise; 2 for bad input. Ctrl+C writes `results.json` first. **Before reporting, open a couple
of the files and read sizes and problems from `results.json`. Never assume.**

### How the batch waits

A running generation has no media id; its `<img data-media-id>` only appears when the picture is
done. Flow's December 2026 page also drops the percentage tile long before the picture arrives (a
picture that showed no progress after 5 s arrived 40 s later). So:

1. Before the first prompt the batch records every media id on the page: those are not its pictures.
2. After Generate it polls for **new media ids** every 2 s and saves each picture as it arrives,
   until the prompt has as many pictures as the chip's x1..x4 says, or `--timeout` (180 s) passes.
   Nothing else ends the wait early; percentage tiles may only extend waits.
3. A prompt with no picture by then is logged as `NO PICTURE` (refused, or still running).
4. **Late sweep.** Before each next prompt's settings (after waiting up to 60 s while Flow still shows
   percentage tiles), once more right before its Generate, and at the end, every picture not seen
   yet is saved as `late: true`: to the newest prompt still short of pictures whose ratio matches the
   picture's shape, else the newest prompt still short, else the last prompt. A new picture in
   another shape that arrives during a prompt's own wait goes the same way to the earlier prompt that
   asked for that shape. Nothing that appears while the batch runs is lost.
5. A refused prompt therefore costs the full timeout; there is no reliable refusal signal on the
   current page. Lower `--timeout` for quick drafts only if Flow is fast that day.

Measured with Nano Banana at x1: roughly 20 to 45 s per picture.

## Saving pictures that are already there

```
node scripts/flow_download.mjs out/saved hero=<uuid> <uuid> [--upscale] [--project <id>]
```

For pictures made by hand, by the MCP server (its `image_uuids`), or left over from a batch (the
`uuid` of a `results.json` entry). The picture must be on the open project page. Writes
`<name>.<ext>` (a bare uuid is named by its first 8 characters) and `download-results.json`.

## Upscaling

Flow's own "2K Upscaled" download is no longer offered in a tile's menu (December 2026), so the
scripts save Flow's original. `--upscale` adds a **local** 2x Lanczos enlargement made with `sharp`,
named `-2x-local` and marked `local-lanczos-2x`: twice the pixels, softer, no new detail. Say so
when you hand such files over; never present them as Flow output or as an AI upscale. If a probe
shows size options in the tile menu again, Flow's own upscale is back: tell the user.

---

## What Flow looks like (checked December 2026)

- **Pictures** are `<img data-media-id="<uuid>">` tiles served from `/asb/<token>=s1600-rw` (a WebP
  copy); the same address with `=s0` is the original file.
- **A running generation** is a tile with no media id, briefly with a percentage; the picture tile
  replaces it when done.
- **The composer** is a ProseMirror contenteditable, a settings chip with
  `aria-label="Settings trigger"` reading like `Nano Banana 2.1 crop_16_9 x1`, and an arrow_forward
  "Start generation" button (disabled while the prompt is empty).
- **The settings panel** (opened by the chip) has Image/Video `[role=radio]` toggles, a **ratio
  dropdown** (`button[aria-haspopup="menu"]` reading `16:9 arrow_drop_down`; its options are
  `[role=menuitemradio]` such as `2:3 Poster`), a model dropdown, Thinking level Low/Medium/High,
  x1..x4 and the cost line.
- **The top bar** has its own "Tile grid settings" button; a loose `aria-label*="settings"` match
  hits it instead of the chip.

The scripts still accept the earlier panel, where ratios were `[role=radio]` toggles.

## Where Flow bites

1. **The settings chip is a toggle that Escape does not reset.** Escape hides the panel; the next
   click then only "closes" it and nothing opens. The scripts close the panel with the chip itself
   (Escape only for an open dropdown menu on top of it, or as a last resort) and click again when a
   click opened nothing. Do not use Escape as the normal way to close it in new code.
2. **Progress is not a signal.** Percentage tiles vanish long before the picture exists. Never
   decide "refused" or "done" from them; only new media ids count.
3. **Look-alike controls.** "Tile grid settings" looks like the settings chip; every tile's More
   options button has `aria-haspopup` just like the ratio dropdown. The scripts target the chip by
   its aria label and the dropdown by a button whose text is a ratio.
4. **Background tabs and minimized windows** render nothing (see "Every session").
5. **Tiles under the composer.** The prompt box is fixed at the bottom; a tile merely "in view" can
   sit under it, so hovers time out. Scroll a tile to the centre before hovering it.
6. **Large projects.** With hundreds of pictures Flow may render older tiles only while scrolling;
   a tile the batch never saw at the start could be taken for a new picture. Run batches in a
   project with few pictures.
7. **Labels are English.** The launcher starts Chrome with `--lang=en-US`; if the Google account's
   language makes Flow show another language, labels such as "Settings trigger" or "credits" may not
   match: probe and adjust.

## When Flow's UI changes: probe, then calibrate

```
node scripts/flow_download.mjs out/probe --probe
```

It generates nothing and chooses nothing: it records the prompt box, the Start generation button
(only when enabled: with an empty prompt `generate.found: false` is normal), how `<img>` sources
look, the chip, Image/Video, the cost line, the ratio dropdown and its options, the panel's controls,
and the first picture's More options menu, into `probe.json` plus screenshots (`probe-0-page.png`,
`probe-1-settings.png`, `probe-2-ratio-menu.png`, `probe-3-tile-menu.png`). `probe.json` is written
even when a step throws (`error: { step, message }`, exit 1).

A healthy December 2026 probe shows: `chip.found`, `settingsOpened` and `settingsClosed` true,
`mode.image: true`, `credits: 0`, `ratioDropdown.found` with the current `value`, 14 `ratioOptions`.

Then fix the matching `op` of `inPage()` in `scripts/flow_common.mjs` (`chip`, `panel-open`,
`mode`, `credits`, `ratio-dropdown`, `ratio-item`, `ratio` for the older toggles, `generate`), or the
helpers next to it: `PROMPT_BOX` with the in-page `promptBox()` (`generate` and `chip` search upward
from it), `pendingOnPage`, `originalUrl` (`=s0`), and for a media id change `uuidsOnPage` with the
src lookup in `fetchOriginal`. Controls are found by what they show and tagged `data-flow-skill` in
the page; the one class-name dependency is `label()`, which strips icon ligatures via
`[class*="icon"]` / `[class*="symbol"]`: if probe labels suddenly include ligatures
(`crop_16_916:9`, `imageImage`), fix that first. Re-run the probe, then a one-prompt batch, before a
long one. This is automation against a live web UI: selectors break when Google reships the page.
That is expected, not a broken setup. Screenshot the page and read it before assuming the
configuration is wrong.

## Troubleshooting

| symptom | fix |
| --- | --- |
| `No Chrome is serving CDP on ...` | `node scripts/launch_chrome.mjs`, then `--status` |
| launcher: `Chrome is already running with <profile> ... but not serving CDP` | a `--sign-in` window (or another Chrome) holds the profile: close it or run `--stop`, then start again |
| launcher: `Port N is already served by another browser` | another browser uses the port: pick another with `FLOW_CDP_PORT` / `--port` |
| launcher refuses the profile directory | it is Chrome's everyday profile; use a dedicated directory |
| `Not inside a Flow project` | set `FLOW_PROJECT_ID` / `--project`, or open the project in the Flow tab |
| `Could not open project <id>` or a Google sign-in page | the session expired or the project belongs to another account: the user repeats `--sign-in` |
| `settings: settings chip next to the prompt box not found` | Flow changed the composer, or the page is not a project: probe |
| `settings: the settings chip did not open the settings panel` | reload the tab (or click the chip once in a `--visible` window), then probe |
| `settings: no <ratio> option ...` | read `<nn>-<name>-stopped.png` (taken with the menu open) and `candidates` in `results.json`; probe |
| `settings: the settings panel is on Video` | switch the panel to Image in Flow |
| `a generation costs N credits here` | pick a free model in Flow, or `--allow-credits` if the user agreed |
| `no readable cost line` | probe: the cost line moved or was reworded; `--allow-credits` only if the user agreed to an unknown price |
| `WRONG SHAPE` and a stop | Flow ignored the ratio: probe the settings panel |
| `NO PICTURE` on one prompt | refused by Flow's filter, or slow: check the Flow tab; a late picture is still saved |
| `NO PICTURE` on every prompt | the media id pattern changed: probe and check `imageSources` |
| `ERROR saving <uuid>` | the uuid stays in `results.json`: fetch it later with `flow_download.mjs` |
| `picture <uuid> is not on the open project page` | wrong project, or a large project that has not rendered that tile |
| screenshot or click `Timeout ... exceeded` | the visible window is minimized or behind a lock screen: restore it, or use headless |
| Chrome banner about an unsupported command-line flag | cosmetic |

## Optional: the Google Flow MCP server

For single pictures that need references (`@`-mentioning pictures already in the project), the
open-source Google Flow MCP server can drive the same Chrome; `extras/mcp-headless.patch` lets it use
this dedicated profile headless. See the README. When you use its generate tools, stage first
without confirming, read the chip in the returned screenshot, and only then confirm. Save its
pictures with `flow_download.mjs` and the returned media ids.
