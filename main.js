/**
 * Main Entry Point
 *
 * Responsibilities:
 * - Parse the task from CLI
 * - Launch the browser
 * - Loop: capture page → ask LLM → map labels → execute action
 * - Guard against loops
 */

require("dotenv/config");
const path = require("path");
const fs = require("fs");
const sharp = require("sharp");

const {
  launchBrowserAndPage,
  getPageContext,
  executeAction,
} = require("./playwrightRunner");

const { getNextStepFromLLM } = require("./llm");

// ----- RUN CONFIG (for logging & reproducibility) ---------------------------------------------------------------

const RUN_CONFIG = {
  agent: {
    maxSteps: Number(process.env.MAX_STEPS ?? 25),
    headless: String(process.env.HEADLESS ?? "false").toLowerCase() === "true",
    viewport: {
      width: Number(process.env.VIEWPORT_WIDTH ?? 1280),
      height: Number(process.env.VIEWPORT_HEIGHT ?? 720),
    },
    screenshot: {
      type: "jpeg",
      quality: Number(process.env.SCREENSHOT_QUALITY ?? 80),
    },
    task: {
      id: process.env.TASK_ID || null,
      group: process.env.TASK_GROUP || null,
    },
  },
};

// ----- BENCHMARK OUTPUT (Online-Mind2Web compatible) -------------------------------------------------------------------

const OUTPUT_DIR = process.env.OUTPUT_DIR || null;
const SAVE_DEBUG_SCREENSHOTS =
  String(process.env.SAVE_DEBUG_SCREENSHOTS ?? "false").toLowerCase() ===
  "true";

// Return true when benchmark output is enabled for a task run.
function isBenchmarkRun() {
  return Boolean(OUTPUT_DIR && RUN_CONFIG.agent.task.id);
}

// Compute the task output directory for benchmark artifacts.
function getTaskOutDir() {
  if (!isBenchmarkRun()) return null;
  return path.join(OUTPUT_DIR, String(RUN_CONFIG.agent.task.id));
}

// Build the per-task trajectory directory path.
function getTrajectoryDir() {
  const taskOutDir = getTaskOutDir();
  if (!taskOutDir) return null;
  return path.join(taskOutDir, "trajectory");
}

// Persist a labeled screenshot for the benchmark trajectory at a step index.
async function saveTrajectoryScreenshot(base64, stepIndex) {
  const trajDir = getTrajectoryDir();
  if (!trajDir) return;

  try {
    const buf = Buffer.from(base64, "base64");
    if (!fs.existsSync(trajDir)) fs.mkdirSync(trajDir, { recursive: true });

    const outPath = path.join(trajDir, `${stepIndex}.png`);
    await sharp(buf).png().toFile(outPath);
  } catch (err) {
    console.warn("[main] Failed to write trajectory screenshot:", err.message);
  }
}

// Detect URLs that indicate a captcha block page.
function isCaptchaUrl(url) {
  return typeof url === "string" && url.includes("/errors/validateCaptcha");
}

// Convert the execution log into a compact, deterministic action history.
function buildActionHistory(executionLog) {
  // Keep action history factual (tool + arguments), avoid model reasoning / free-form text.
  return executionLog.map((e) => {
    const a = e.action || "unknown";
    const args = e.arguments || {};

    if (a === "goto" || a === "visit_url") {
      const url = args.url || args.href || args.targetUrl || "";
      return `Step ${e.step}: goto url=${url}`;
    }

    if (a === "click" || a === "left_click") {
      if (typeof args.x === "number" && typeof args.y === "number") {
        return `Step ${e.step}: click x=${args.x} y=${args.y}`;
      }
      if (typeof args.label !== "undefined") {
        return `Step ${e.step}: click label=${args.label}`;
      }
      return `Step ${e.step}: click`;
    }

    if (a === "type" || a === "key") {
      const text = (args.text ?? "").toString().slice(0, 200);
      const press = Boolean(args.press_enter);
      const del = Boolean(args.delete_existing_text);
      return `Step ${e.step}: type text=${JSON.stringify(
        text
      )} press_enter=${press} delete_existing_text=${del}`;
    }

    if (a === "scroll") {
      const dy = Number(args.deltaY ?? 0);
      return `Step ${e.step}: scroll deltaY=${dy}`;
    }

    if (a === "done" || a === "terminate" || a === "finish") {
      const status = args.status || "";
      return `Step ${e.step}: done status=${status}`;
    }

    return `Step ${e.step}: ${a} args=${JSON.stringify(args)}`;
  });
}

// Write the Online-Mind2Web-compatible result.json for a run.
function writeBenchmarkResultJson({
  task,
  startUrl,
  finalStatus,
  stopReason,
  stepsTaken,
  metrics,
  executionLog,
  finalUrl,
  runId,
  runStartedAt,
  runFinishedAt,
}) {
  const taskOutDir = getTaskOutDir();
  if (!taskOutDir) return;

  try {
    if (!fs.existsSync(taskOutDir))
      fs.mkdirSync(taskOutDir, { recursive: true });

    const result = {
      task_id: String(RUN_CONFIG.agent.task.id),
      task,
      start_url: startUrl,
      final_url: finalUrl,
      status: finalStatus,
      stop_reason: stopReason,
      steps: stepsTaken,
      wall_clock_ms: metrics?.totalDurationMs ?? null,
      action_history: buildActionHistory(executionLog),
      run: {
        run_id: runId,
        started_at: new Date(runStartedAt).toISOString(),
        finished_at: new Date(runFinishedAt).toISOString(),
        config: RUN_CONFIG,
      },
    };

    const outPath = path.join(taskOutDir, "result.json");
    fs.writeFileSync(outPath, JSON.stringify(result, null, 2));
    console.log("[main] Saved benchmark result to", outPath);
  } catch (err) {
    console.warn("[main] Failed to write benchmark result.json:", err.message);
  }
}

//----------------------------------------------------------Logging-----------------------------------------------------------

// Optional: save debug screenshots to ./debug
// Save per-step debug screenshots for local inspection.
async function saveDebugScreenshot(base64, step, label) {
  try {
    const debugDir = path.join(__dirname, "../debug");
    if (!fs.existsSync(debugDir)) fs.mkdirSync(debugDir, { recursive: true });

    const buf = Buffer.from(base64, "base64");
    const outPath = path.join(debugDir, `step-${step}-${label}.png`);

    await sharp(buf).png().toFile(outPath);
  } catch (err) {
    console.warn("[main] Failed to save debug screenshot:", err.message);
  }
}

// ----- MAIN ----------------------------------------------------------------------------------------------------------------

const startUrl = process.env.START_URL || "https://duckduckgo.com/";

// Orchestrate the agent loop: capture context, query LLM, and execute actions.
async function runAgent() {
  const task = process.argv.slice(2).join(" ").trim();
  if (!task) {
    console.error('Usage: node main.js "<task instruction>"');
    process.exit(1);
  }

  const runId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const runStartedAt = Date.now();

  console.log(
    "================================================================================"
  );
  console.log("FARA-7B BROWSER AUTOMATION AGENT");
  console.log(
    "================================================================================\n"
  );
  console.log("TASK:", task, "\n");

  console.log("RUN CONFIG:");
  console.log(JSON.stringify(RUN_CONFIG, null, 2));

  // ---- Run artefacts (written to debug/ and runs/*/result.json) ----
  // urlHistory: high-level navigation trace (per step URL capture).
  // executionLog: step-level record of tool calls + outcomes (used for analysis).
  const urlHistory = [];
  const executionLog = [];
  const metrics = {
    steps: 0,
    successfulSteps: 0,
    failedSteps: 0,
    totalDurationMs: 0,
  };

  let stepsTaken = 0;
  let finalStatus = "failure";
  let stopReason = "unknown";

  // Fixed step budget for comparability across benchmark runs (paper: stopping rules).
  const MAX_STEPS = RUN_CONFIG.agent.maxSteps;

  let browser, page;

  try {
    ({ browser, page } = await launchBrowserAndPage(
      startUrl,
      RUN_CONFIG.agent
    ));
    console.log("[main] Browser launched and navigated to:", startUrl);

    // ---- Deterministic agent loop ----
    // Per step: (1) state capture (URL + screenshot + clickable list),
    // (2) model inference (one tool call), (3) controller-side normalization/execution,
    // (4) logging. Repeats until termination or a stop condition.
    for (let step = 1; step <= MAX_STEPS; step++) {
      stepsTaken = step;

      console.log("\n" + "=".repeat(80));
      console.log(`STEP ${step}/${MAX_STEPS}`);
      console.log("=".repeat(80));

      // Phase 1 (Perception): capture page context for the model.
      // screenshotBase64 is a labeled (SoM) viewport screenshot; clickableElements is the
      // DOM-derived label map used for label->(x,y) grounding at execution time.
      const t0 = Date.now();
      const { url, screenshotBase64, clickableElements } = await getPageContext(
        page,
        RUN_CONFIG.agent
      );
      const contextMs = Date.now() - t0;

      console.log(
        `[main] URL: ${url}, ${clickableElements.length} clickable elements`
      );
      if (isCaptchaUrl(url)) {
        console.warn(
          "[main] Captcha detected. Marking as environment_blocked_captcha."
        );
        finalStatus = "failure";
        stopReason = "environment_blocked_captcha";
        break;
      }

      urlHistory.push(url);

      if (SAVE_DEBUG_SCREENSHOTS) {
        await saveDebugScreenshot(screenshotBase64, step, "context");
      }

      // Save per-step benchmark trajectory screenshot as 0-based index
      await saveTrajectoryScreenshot(screenshotBase64, step - 1);

      // Phase 2 (Reasoning): ask the model to emit exactly one next action in the
      // harness tool-call schema (paper: single tool call per step).
      const t1 = Date.now();
      const llmToolCall = await getNextStepFromLLM({
        task,
        url,
        clickableElements,
        screenshotBase64,
        history: executionLog,
      });
      const llmMs = Date.now() - t1;

      // Phase 3: parse/normalize tool call.
      // getNextStepFromLLM returns a normalized { name, arguments } object or null.
      const toolCall = llmToolCall;

      if (!toolCall || !toolCall.name) {
        console.warn(
          "[main] Tool call invalid/null. Re-capturing and re-asking."
        );
        stopReason = "recoverable_tool_call_error";
        continue;
      }

      // Termination (agent-declared completion): model emitted a completion tool.
      if (
        toolCall.name === "done" ||
        toolCall.name === "terminate" ||
        toolCall.name === "finish"
      ) {
        finalStatus = "success";
        stopReason = toolCall.name;
        executionLog.push({
          step,
          url,
          action: toolCall.name,
          arguments: toolCall.arguments || {},
          result: "success",
          durationMs: contextMs + llmMs,
        });
        metrics.successfulSteps++;
        break;
      }

      // Phase 4 (Execution): controller normalizes and executes the tool call.
      // Some errors (e.g., label resolution failures) are treated as recoverable:
      // the loop continues after re-capturing state on the next iteration.
      const t2 = Date.now();
      try {
        await executeAction(page, toolCall, clickableElements);
        const actMs = Date.now() - t2;

        executionLog.push({
          step,
          url,
          action: toolCall.name,
          arguments: toolCall.arguments || {},
          result: "success",
          durationMs: contextMs + llmMs + actMs,
        });

        metrics.successfulSteps++;
      } catch (err) {
        const actMs = Date.now() - t2;

        executionLog.push({
          step,
          url,
          action: toolCall.name,
          arguments: toolCall.arguments || {},
          result: "failure",
          error: err.message,
          durationMs: contextMs + llmMs + actMs,
        });

        metrics.failedSteps++;

        const msg = String(err?.message || "");
        const hadLabel =
          toolCall?.name === "click" &&
          toolCall?.arguments &&
          typeof toolCall.arguments.label !== "undefined";

        // 1) Recoverable grounding errors (label-based click could not be grounded
        // into a valid coordinate at this step).
        if (
          hadLabel &&
          (msg.includes("LABEL_NOT_FOUND") ||
            msg.includes("CLICK_WITHOUT_VALID_COORDS") ||
            msg.includes("LABEL_NOT_A_NUMBER"))
        ) {
          console.warn(
            "[main] Label click failed (mapping/coords). Re-capturing next step and retrying."
          );
          stopReason = "recoverable_grounding_error";
          continue;
        }

        // 2)(Recoverable navigation errors)
        if (
          msg.includes("NAVIGATION_DNS_ERROR:") ||
          msg.includes("NAVIGATION_CONNECT_ERROR:")
        ) {
          console.warn(
            "[main] Navigation error. Re-capturing next step and retrying."
          );
          stopReason = "recoverable_navigation_error";
          continue;
        }

        // 3) Everything else: treat as non-recoverable action-execution failure.
        stopReason = "action_execution_error";
        break;
      }

      metrics.steps = step;
    }

    // If the step budget is exhausted without a terminal tool call, classify as max_steps.
    if (finalStatus !== "success" && stopReason === "unknown") {
      stopReason = stepsTaken >= MAX_STEPS ? "max_steps" : stopReason;
    }

    metrics.totalDurationMs = Date.now() - runStartedAt;
  } catch (err) {
    console.error("[main] Fatal error:", err);
    stopReason = "fatal_error";
    metrics.totalDurationMs = Date.now() - runStartedAt;
  } finally {
    const runFinishedAt = Date.now();

    try {
      if (page) await page.close().catch(() => {});
      if (browser) await browser.close().catch(() => {});
    } catch {}

    // Save debug log (existing behavior)
    try {
      const debugDir = path.join(__dirname, "../debug");
      if (!fs.existsSync(debugDir)) fs.mkdirSync(debugDir, { recursive: true });

      const runMetadata = {
        runId,
        task,
        startUrl,
        finalStatus,
        stopReason,
        stepsTaken,
        metrics,
        urlHistory,
        executionLog,
        startedAt: new Date(runStartedAt).toISOString(),
        finishedAt: new Date(runFinishedAt).toISOString(),
        config: RUN_CONFIG,
      };

      const logPath = path.join(debugDir, `run-${runId}.json`);
      fs.writeFileSync(logPath, JSON.stringify(runMetadata, null, 2));
      console.log("[main] Saved run log to", logPath);
    } catch (err) {
      console.warn("[main] Failed to write run log:", err.message);
    }

    // Write Online-Mind2Web-compatible result.json if OUTPUT_DIR and TASK_ID are provided
    try {
      const finalUrl = page ? page.url() : null;
      writeBenchmarkResultJson({
        task,
        startUrl,
        finalStatus,
        stopReason,
        stepsTaken,
        metrics,
        executionLog,
        finalUrl,
        runId,
        runStartedAt,
        runFinishedAt,
      });
    } catch (err) {
      console.warn("[main] Failed during benchmark result write:", err.message);
    }

    console.log("\n" + "=".repeat(80));
    console.log("EXECUTION SUMMARY");
    console.log("=".repeat(80));
    console.log("Final status:", finalStatus);
    console.log("Stop reason:", stopReason);
    console.log("Steps taken:", stepsTaken);
    console.log("Successful steps:", metrics.successfulSteps);
    console.log("Failed steps:", metrics.failedSteps);
    console.log("Total duration (ms):", metrics.totalDurationMs);
    console.log(
      "================================================================================\n"
    );

    process.exit(finalStatus === "success" ? 0 : 1);
  }
}

runAgent();
