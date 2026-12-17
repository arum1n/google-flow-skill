# Changelog

## 1.0.0 (2026-12-17)

First public release, checked live against Flow's December 2026 page (a one-prompt 16:9 batch:
the model switched from Nano Banana 2.1 to 3 by itself, 0 credits, a 2720x1530 original saved).

- The batch selects **Nano Banana 3** in Flow's model dropdown by default and stops if the chip does
  not show it (`--model` / `FLOW_MODEL` to choose another).

- `SKILL.md` for Claude Code / Agent Skills: setup, credit safety, how the batch waits, what Flow's
  page looks like, where it bites, how to recalibrate after a UI change, troubleshooting.
- `scripts/launch_chrome.mjs`: cross-platform launcher for a dedicated Chrome profile with CDP,
  headless (`--headless=new`) by default; `--visible`, `--sign-in` (no debug port), `--status`,
  `--stop` (graceful over CDP first). Refuses Chrome's everyday profile directory.
- `scripts/flow_batch.mjs`: batch generation with a per-prompt ratio (14 ratios), a fail-closed
  credit check, a shape check, and waiting on new media ids (not progress tiles) with a late-picture
  sweep that attributes stragglers by shape.
- `scripts/flow_download.mjs`: save pictures by media id; `--probe` records the page for
  recalibration.
- Flow's original files (`=s0`); optional local 2x Lanczos upscale (`--upscale`), labelled as local.
- Settings panel support for the ratio dropdown (`[role=menuitemradio]` options) and the older ratio
  toggles; `FLOW_PROJECT_ID` pins (and opens) one project tab; the tab in use is brought to front.
- `extras/mcp-headless.patch` for the optional upstream Google Flow MCP server.
