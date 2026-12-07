# Model Effort Band

A colored band directly above the Claude Code prompt shows the selected model and the most recently observed main-conversation effort.

```text
╭────────────────────────────────────────────────────────────╮
│ Haiku 4.5 │ effort ▰▱▱▱▱ low · 빠르게                Haiku │
╰────────────────────────────────────────────────────────────╯
╭────────────────────────────────────────────────────────────╮
│ Sonnet 4.6 │ effort ▰▰▱▱▱ medium · 보통             Sonnet │
╰────────────────────────────────────────────────────────────╯
╭────────────────────────────────────────────────────────────╮
│ Opus 4.6 │ effort ▰▰▰▱▱ high · 깊게                  Opus │
╰────────────────────────────────────────────────────────────╯
```

These are text illustrations of three themes; one band appears at a time. Haiku uses green, Sonnet blue, Opus purple. Displayed versions come from the model ID, so an alias such as `opus` displays `Opus` without inventing a version. Unknown/custom model names use a neutral theme.

## Install

```text
/plugin marketplace add YeonwooSung/my-claude-code-mods
/plugin install model-effort-band@my-claude-code-mods
```

Or load the directory for one session from this repository:

```sh
claude --plugin-dir ./model-effort-band
```

Mods load by default starting with Claude Code 2.1.287. This mod's event and render API combination is tested with **2.1.292**. Update an older CLI before loading it. Use `/effort-band off` to hide the band and `/effort-band on` to show it. The mod keeps tracking effort while the band is hidden.

## What the effort means

- `low`, `medium`, `high`, `xhigh`, `max` fill one through five gauge cells. The Korean captions describe effort, not measured speed or answer quality.
- The selected model is read on every render. Effort comes only from a main `turn.step` observed by this mod. No defaults are guessed from model family or settings.
- Before the first effort observation, after a new session/reload, or after model/settings changes, effort displays `unknown` until observed again. Any configuration-change attempt clears observation before the writer runs; so does starting `/model`, `/effort`, or `/config`. Denied or failed changes and cancelled pickers can therefore temporarily show `unknown` until the next observed main step. These hooks delegate directly to the engine without inspecting or changing its result; the SDK has no post-write notification for distinguishing denied attempts.
- If the request's model differs from the selected model, effort stays `unknown`. This includes alias/resolved-ID mismatches and request fallbacks. This band shows the **selected model**, not a history of actual request models.
- Subagent requests cannot replace main-conversation effort. During tool calls, idle periods, and new turns, the last observed effort stays visible. A step that omits effort keeps the last value only for the same model; a newly provided effort replaces it. A different request model clears the old value instead of inheriting it. Numeric effort is shown literally without a gauge; future effort strings are shown safely without interpretation.
- The observed request is the value at this mod's hook position. A later mod can still rewrite the request; the band does not verify that later rewrite.

## Layout and surfaces

The default (`/effort-band auto`) uses one unbordered line with the model and effort. `/effort-band on` adds the rounded border, gauge, caption, and family badge when space allows. Below 60 columns the bordered band omits the gauge, caption, and badge. Below 30 columns or with fewer than three available rows it uses one unbordered line. Text truncates on long lines. A survey takes precedence and hides the band. Claude Code manages the layout of the shared `AbovePrompt` area.

Terminal and Desktop support the render site. VS Code chat and headless mode have no visual band. There are no model requests, prompt changes, file writes, network calls, polling timers, or persistent state in this mod.

## Development and verification

From the repository root:

```sh
npm test
CLAUDE_BIN=/path/to/claude-2.1.292 npm run test:adapters
npm run typecheck
/path/to/claude-2.1.292 plugin validate model-effort-band
```

Typecheck requires the local engine-generated `.claude-plugin/types` declarations, as with the other mods. If using this repository's existing 2.1.292 declarations, copy them from `agent-profiler/.claude-plugin/types` to this mod's `.claude-plugin/types`; declarations remain ignored by Git.

Tests cover normalization, state lifetime, stream chunks and final return values, unchanged settings denial/success results, pre-execution invalidation, effort observed during a picker, once-only forwarding on downstream failures, model-lookup and invalidation failures, surveys, model themes, and compact layouts. Terminal and Desktop **render trees** are tested; live terminal pixels and the Desktop app have not been visually verified. A live terminal check stopped at the engine's workspace trust prompt without changing trust settings.
