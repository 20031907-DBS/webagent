# Web Agent Harness (FARA-7B + Playwright)

Minimal Node.js + Playwright execution harness for evaluating a locally hosted **FARA-7B** “computer use” model against live websites. The harness captures browser state (URL + labeled screenshot + clickable-element list), asks the model for a single tool call, executes it in Chromium, and logs run artefacts.

Repository: https://github.com/20031907-DBS/webagent

## Requirements

- Node.js (tested with `v22.13.0`)
- Ollama running locally (or another Ollama-style `/api/chat` endpoint)
- A FARA-7B model available to Ollama (default: `maternion/fara:7b-Q8_0`)

## Install

```bash
npm install
```

## Configure

Create a `.env` file (example already included) or set environment variables:

- `FARA_BASE_URL` (default `http://127.0.0.1:11434`)
- `FARA_MODEL` (default `maternion/fara:7b-Q8_0`)
- `START_URL` (default `https://duckduckgo.com/`)
- `MAX_STEPS` (default `25`)
- `HEADLESS` (`true`/`false`, default `false`)
- `VIEWPORT_WIDTH`, `VIEWPORT_HEIGHT` (default `1280`×`720`)
- `SCREENSHOT_QUALITY` (default `80`)
- `OUTPUT_DIR` (e.g. `./runs`) and `TASK_ID` (e.g. `local`) to enable benchmark-style outputs
- `SAVE_DEBUG_SCREENSHOTS` (`true`/`false`) to save per-step screenshots

## Run (single task)

```bash
node main.js "Find a surge protector with 6 outlets under 25 euros and 4+ stars"
```

Or:

```bash
npm start -- "Find a surge protector with 6 outlets under 25 euros and 4+ stars"
```

Tip: set `START_URL` (e.g. `https://www.amazon.ie/`) in `.env` for site-specific tasks.

## Outputs

When `OUTPUT_DIR` and `TASK_ID` are set (see `.env`):

- `runs/<TASK_ID>/result.json`: compact per-run summary (status, stop reason, wall-clock, action history)
- `runs/<TASK_ID>/trajectory/<n>.png`: per-step labeled screenshots

Debug traces are written to:

- `../debug/run-<runId>.json`: step-level execution log (URL, tool call, result/error, durations)
- `../debug/step-<step>-context.png` (if `SAVE_DEBUG_SCREENSHOTS=true`)

## Project structure

- `main.js`: orchestration loop (capture → infer → execute → log)
- `playwrightRunner.js`: browser control + perception pipeline (clickable extraction + label overlay)
- `llm.js`: prompt construction + `/api/chat` call + tool-call parsing/repair
- `tasks/`: benchmark task subsets (JSON)
- `runs/`, `debug_runs/`: stored artefacts from previous runs/benchmarks

