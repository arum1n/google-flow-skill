<p align="center">
  <img src="assets/cover.png" alt="Trading-card style artwork made with Google Flow: a crystal water dragon rising from a waterfall holds the white Flow beam, which breaks into a rainbow" width="520">
</p>

# google-flow skill

**Let an AI agent generate images with Google Flow: batch prompts in, image files out, through your own signed-in headless Chrome, with no API key and no password in the agent's hands.**

An Agent Skill (`SKILL.md` format) for Claude Code and other agents that read skills, plus a few dependency-light Node scripts. It drives [Google Flow](https://flow.google.com) (Nano Banana image models) the way you would, in a dedicated Chrome profile you sign into once.

> **Unofficial.** Not affiliated with, endorsed by or supported by Google. See the [disclaimer](#disclaimer).

## Features

- **Batch generation** from a simple JSON file: one prompt after another, each with its own aspect ratio (14 ratios from `8:1` to `1:8`, including `2:3` and `21:9`).
- **Headless by default** (`--headless=new`), on a dedicated persistent Chrome profile: no window, no copying of your everyday profile, sign in once.
- **Credit safety:** reads Flow's cost line before generating and stops unless it says **0 credits** (or you pass `--allow-credits`). Fails closed when the cost cannot be read.
- **Nothing gets lost:** waits for Flow's real media ids instead of progress indicators, and sweeps up pictures that finish late, attributing them to the right prompt by shape.
- **Original files:** saves Flow's original (`=s0`) for every picture, optionally with a clearly labelled *local* 2x Lanczos upscale.
- **Shape check:** confirms the ratio in Flow's settings panel and stops if a picture comes out in another shape.
- **Self-diagnosing:** a `--probe` mode records Flow's page (controls, settings, menus, screenshots) so selectors can be fixed quickly when Google changes the UI.
- **Cross-platform launcher** for Windows, macOS and Linux: start, status, stop, one-time sign-in.

## How it works

```mermaid
flowchart LR
    A["AI agent<br/>(Claude Code + SKILL.md)"] -->|runs| B["scripts/*.mjs<br/>Node + playwright-core"]
    B -->|"CDP on 127.0.0.1:9222"| C["Headless Chrome<br/>dedicated, signed-in profile"]
    C -->|HTTPS| D["flow.google.com"]
    B -->|writes| E[("out-dir/<br/>images + results.json")]
```

1. `launch_chrome.mjs` starts Chrome on its own profile with the DevTools protocol (CDP) on a local port.
2. `flow_batch.mjs` attaches over CDP, finds the Flow project tab, sets the ratio in the composer's settings panel, checks the cost line, types the prompt and clicks Generate.
3. It waits for new `<img data-media-id>` tiles, downloads each original with the browser's own session, and writes the files plus `results.json`.

The agent only runs commands; your Google credentials stay inside the Chrome profile.

## Requirements

- Google Chrome (or Chromium) installed: auto-detected, or set `CHROME_PATH`.
- Node.js 20 or newer.
- A Google account with access to Google Flow.
- Windows, macOS or Linux.

## Install

As a personal skill (available in every project):

```bash
git clone https://github.com/arum1n/google-flow-skill.git ~/.claude/skills/google-flow
cd ~/.claude/skills/google-flow
npm install
```

Or per project: clone (or copy) it into `<your-project>/.claude/skills/google-flow` and run `npm install` there.
The folder must be named `google-flow` (the skill's `name`). `playwright-core` downloads no browsers; it drives your installed Chrome.

## One-time sign-in

Google refuses sign-in in a browser that has a debug port open, so the first start is without one:

```bash
node scripts/launch_chrome.mjs --sign-in
```

In the window that opens: sign in with the Google account you use for Flow, open <https://flow.google.com> once and accept its terms, then close the window with its **X** button (so the session is saved). The profile lives in `~/.google-flow-skill/chrome-profile` unless you set `FLOW_PROFILE_DIR`.

Then create a project in Flow (in any browser signed into the same account) and note its id from the URL: `https://flow.google.com/project/<id>`.

## Quick start

```bash
export FLOW_PROJECT_ID=<your-project-id>          # PowerShell: $env:FLOW_PROJECT_ID = "<id>"
node scripts/launch_chrome.mjs                    # headless Chrome, CDP on 127.0.0.1:9222
node scripts/launch_chrome.mjs --status           # shows the Chrome version and the project tab
node scripts/flow_batch.mjs examples/prompts.example.json out/first-run
```

`examples/prompts.example.json`:

```json
[
  { "name": "lighthouse-dusk", "ratio": "16:9", "prompt": "Photorealistic wide shot of a lighthouse on a rocky coast at dusk, ..." },
  { "name": "ceramic-cup", "ratio": "1:1", "prompt": "Studio product photo of a handmade speckled ceramic coffee cup, ..." },
  { "name": "forest-path-poster", "ratio": "2:3", "prompt": "Minimalist travel-poster illustration of a misty forest path, ..." }
]
```

Result in `out/first-run/`: `01-lighthouse-dusk.jpg`, `02-ceramic-cup.jpg`, `03-forest-path-poster.jpg` and `results.json`. Add `--upscale` for `-2x-local.jpg` copies.

With Claude Code you can simply ask: *"Generate these three images with Google Flow"*; the skill tells the agent how.

Other commands:

```bash
node scripts/flow_download.mjs out/saved hero=<media-id>   # save a picture already in the project
node scripts/flow_download.mjs out/probe --probe           # record Flow's page after a UI change
node scripts/launch_chrome.mjs --visible                   # a visible window instead of headless
node scripts/launch_chrome.mjs --stop                      # stop the profile's Chrome
```

Every script has `--help`. npm shortcuts: `npm run launch`, `npm run status`, `npm run stop`, `npm run sign-in`, `npm run batch -- <prompts.json> <out-dir>`, `npm test` (offline unit tests).

## Configuration

Environment variables (each also has a flag):

| variable | default | meaning |
| --- | --- | --- |
| `FLOW_CDP_URL` | `http://127.0.0.1:$FLOW_CDP_PORT` | CDP endpoint the scripts attach to (`--cdp`) |
| `FLOW_CDP_PORT` | `9222` | CDP port for the launcher and the scripts (`--port`) |
| `FLOW_MODEL` | `Nano Banana 3` | image model the batch selects (`--model`) |
| `FLOW_PROJECT_ID` | none | Flow project id or URL; its tab is used, or opened (`--project`) |
| `FLOW_PROFILE_DIR` | `~/.google-flow-skill/chrome-profile` | the dedicated Chrome profile (`--profile`) |
| `CHROME_PATH` | auto-detected | Chrome executable (`--chrome`) |
| `FLOW_GEN_TIMEOUT_MS` | `180000` | how long one prompt waits for its pictures (`--timeout <sec>`) |

## Credit safety

The batch uses **Nano Banana 3** (selected automatically; `--model` or `FLOW_MODEL` to change it). It cost **0 credits** and returned 2048x2048 squares when checked on 17 December 2026; video and some models are paid. The batch:

- reads the settings panel's cost line ("Generating will use 0 credits") before the first prompt and whenever the ratio or model chip changes;
- **stops before generating** when the cost is above 0 or cannot be read, unless you pass `--allow-credits`;
- selects Nano Banana 3 and stops if Flow does not show it afterwards;
- never changes the number of variants: what Flow's composer shows is what runs;
- records the cost it read as `credits` in `results.json`.

The download and probe commands never generate.

## Troubleshooting

| symptom | fix |
| --- | --- |
| `No Chrome is serving CDP` | `node scripts/launch_chrome.mjs`, then `--status` |
| port never opens / Chrome refuses the profile | do not point `FLOW_PROFILE_DIR` at Chrome's everyday profile: Chrome 136+ ignores the debug port there |
| Chrome starts signed out after copying a profile | App-Bound Encryption (Chrome 127+): copies lose the session. Sign in with `--sign-in` instead |
| "This browser or app may not be secure" | you tried to sign in with a debug port open: use `--sign-in` |
| `Chrome is already running with <profile>` | close the sign-in window, or `--stop` |
| `Not inside a Flow project` | set `FLOW_PROJECT_ID` or open a project in the Flow tab |
| clicks or screenshots time out | a visible window is minimized: restore it, or run headless |
| `a generation costs N credits` / `no readable cost line` | choose a free model in Flow, or `--allow-credits` if you accept the cost |
| `NO PICTURE` | Flow refused the prompt or is slow; a picture that finishes later is still saved as `late` |
| settings errors after a Flow update | run `flow_download.mjs <dir> --probe` and adjust `scripts/flow_common.mjs` (see `SKILL.md`) |

`SKILL.md` has the full list, how the waiting works, and how to recalibrate after a Flow UI change.

## Optional: Google Flow MCP server

[**Google-Flow_MCP**](https://github.com/Mitanshp5/Google-Flow_MCP) by Mitanshp5 (MIT License, © 2026 Mitanshp5) is an MCP server with `flow_*` tools for Google Flow (images with references, characters, video and more). It can attach to the same Chrome this skill starts.

`extras/mcp-headless.patch` is an optional patch on top of upstream commit `1b3b85c`, offered under the same MIT License. It:

- starts the **persistent dedicated profile** in place (`chromeUserDataDir` pointing at a non-default directory, such as `~/.google-flow-skill/chrome-profile`) instead of copying a profile to a temp folder, which loses the sign-in;
- allows **headless** (`--headless=new`); `flow_connect { headless }` only matters when Chrome has to be started, otherwise config `headless` applies;
- adds the background-throttling flags and a 1920x1080 window so a headless or hidden tab keeps rendering;
- makes `flow_connect` **prefer a tab already inside `/project/<id>`** and **not navigate away** from an open project (`keptProject` in its result);
- uses `<img data-media-id>` as the picture identity in its before/after snapshot;
- adds offline tests for all of the above.

```bash
git clone https://github.com/Mitanshp5/Google-Flow_MCP.git
cd Google-Flow_MCP
git checkout 1b3b85c
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install     # uses your installed Chrome
git apply /path/to/google-flow-skill/extras/mcp-headless.patch
npm run build
```

Then, in `config/flow.config.json` (copied from `config/flow.config.example.json`), set `chromeUserDataDir` to the skill's profile directory, `cdpPort` to the same port and `headless` to `true`, and register the server with your MCP client as upstream's README describes. Upstream may move on; the patch is tied to that commit.

## Disclaimer

This is an **unofficial** project. It is **not affiliated with, endorsed by, or supported by Google**. "Google" and "Flow" are trademarks of Google LLC. The scripts use **your own** Flow account in **your own** browser profile; you are responsible for how you use it and for any credits or quota it consumes. Automating a web UI may conflict with the service's terms of use: read them and use this responsibly. Google can change Flow at any time, which can break the scripts until they are recalibrated.

## License

[MIT](LICENSE). `extras/mcp-headless.patch` modifies MIT-licensed code by Mitanshp5 and is offered under the same license.
