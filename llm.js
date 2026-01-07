/**
 * LLM Module (Fara-7B Vision)
 *
 * Responsibilities:
 * - Build a concise, strict prompt for a browser-use agent
 * - Call the Fara-7B endpoint (Ollama / vLLM style API)
 * - Parse and repair the <tool_call> JSON returned by the model
 */

const FARA_BASE_URL = process.env.FARA_BASE_URL || "http://127.0.0.1:11434";
const FARA_MODEL = process.env.FARA_MODEL || "maternion/fara:7b-Q8_0";

/**
 * Build a concise, strict prompt.
 *
 * Tools:
 * - goto      { "url": "https://..." }
 * - click     { "x": <number>, "y": <number>, "reason": "<why>" }
 *             or { "label": <number>, "reason": "<why>" }
 * - type      { "text": "<string>", "press_enter": <bool>, "delete_existing_text": <bool>, "reason": "<why>" }
 * - pressEnter{ "reason": "<why>" }
 * - scroll    { "deltaX": <number>, "deltaY": <number>, "reason": "<why>" }
 * - wait      { "ms": <number>, "reason": "<why>" }
 * - back      { "reason": "<why>" }
 * - done      { "reason": "<why>" }  // only when task is fully complete
 */
// Build system/user messages that constrain the model to valid tool calls.
function buildPrompt(task, url, clickableElements, history) {
  const historyText = summarizeHistory(history);
  const isSearchResults =
    url.includes("?q=") || url.includes("/search") || url.includes("&q=");
  const lastAction =
    history.length > 0 ? history[history.length - 1].action : null;
  const maxLabel = clickableElements.length
    ? Math.max(...clickableElements.map((el) => el.label))
    : 0;

  // Explicitly inform the model which labels are valid for THIS step.
  // This prevents LABEL_NOT_FOUND errors caused by invented labels.
  const availableLabels = clickableElements
    .map((el) => el.label)
    .filter((l) => Number.isFinite(l))
    .sort((a, b) => a - b);

  const labelHint =
    availableLabels.length > 0
      ? `Available labels on this screen: ${availableLabels.join(", ")}`
      : `No clickable labels available on this screen.`;

  const elementsText = clickableElements.length
    ? `CLICKABLE ELEMENTS (visible, labeled in the screenshot):
${clickableElements
  .map((el) => `Label ${el.label} | <${el.tag}> | "${el.text}"`)
  .join("\n")}`
    : "No clickable elements detected.";

  const systemContent = `
You are Fara-7B, a browser-use agent. You control a real browser by choosing ONE tool call at each step.

TOOLS (you MUST use exactly one of these per response):
- "goto"       { "url": "https://..." }
- "click"      { "x": <number>, "y": <number>, "reason": "<why>" } OR { "label": <number>, "reason": "<why>" }
- "type"       { "text": "<string>", "press_enter": <true|false>, "delete_existing_text": <true|false>, "reason": "<why>" }
- "pressEnter" { "reason": "<why>" }
- "key"        { "key": "<KEY_NAME>", "reason": "<why>" }   // e.g. "Enter", "Escape", "ArrowDown"
- "scroll"     { "deltaX": <number>, "deltaY": <number>, "reason": "<why>" }
- "wait"       { "ms": <number>, "reason": "<why>" }
- "back"       { "reason": "<why>" }
- "done"       { "reason": "<why>" } // only when task is fully complete
.

HARD RULES:
1. ALWAYS accept or close cookie/pop-up dialogs BEFORE doing anything else.
2. NEVER invent new tool names (no "finish", "terminate", "navigate", "submit", etc.).
3. NEVER repeat the same action with the same arguments more than twice.
4. Prefer clicking a visible result/link over scrolling. Scrolling is a last resort.
5. On search result pages: first click a relevant result [LINK] instead of scrolling.
6. Use "key" for keyboard keys like "Enter", "Escape", "ArrowDown". Use "pressEnter" only if you explicitly want to press Enter on the current field.
7. Use "done" ONLY when the user’s task is fully complete and any blocking popups are handled.
8. For "click" by label, the "label" MUST be a number (not a string).
9. When clicking by label, you MUST choose a label that actually exists in CLICKABLE ELEMENTS for the CURRENT STEP. Do NOT invent labels outside the shown range, and do NOT reuse labels from previous steps.


RESPONSE FORMAT (STRICT):
- First, 1–2 short sentences with your reasoning.
- Then a single <tool_call> JSON block.
- Do NOT output anything after </tool_call>.

Example:
I see the DuckDuckGo home page with a search box. I will click the search input to focus it.

<tool_call>
{
  "name": "click",
  "arguments": { "label": 1, "reason": "Focus the main search input" }
}
</tool_call>
`.trim();

  const userContent = `
TASK:
${task}

CURRENT URL:
${url}

${labelHint}

${elementsText}

${
  clickableElements.length
    ? `LABEL GUIDANCE:
- There are ${clickableElements.length} clickable elements in view.
- Valid labels are integers from 1 to ${maxLabel}.
- Labels are re-assigned every step; ONLY use labels shown in CLICKABLE ELEMENTS above.`
    : `LABEL GUIDANCE:
- No clickable elements detected; do NOT use label-based clicks in this step.`
}

RECENT STEPS:
${historyText}

CONTEXT HINTS:
- If you just typed a search query and pressed Enter, you are likely on a search results page.
- If search results are visible, click a relevant product or site link instead of scrolling.

${
  isSearchResults
    ? "You are on a search results page. Prefer clicking a relevant result link instead of scrolling."
    : ""
}
${
  lastAction === "scroll"
    ? "You just scrolled. Avoid scrolling again immediately; try clicking a relevant element."
    : ""
}
`.trim();

  return [
    { role: "system", content: systemContent },
    { role: "user", content: userContent },
  ];
}

// Condense recent execution steps into a short, LLM-friendly summary.
// Paper terminology: the bounded interaction history (last N steps), represented as
// action + arguments + result (not full DOM/screenshot observations) to control context size.
function summarizeHistory(history, maxSteps = 6) {
  if (!history || history.length === 0) return "None.";

  const recent = history.slice(-maxSteps);
  return recent
    .map(
      (h) =>
        `Step ${h.step} | ${h.action} ${JSON.stringify(h.arguments)} → ${
          h.result
        }`
    )
    .join("\n");
}

/**
 * Extract and minimally repair a single `<tool_call>` JSON object from model text.
 *
 * Returns:
 * - `{ name, arguments, reasoning }` when a usable tool call is extracted.
 * - `null` for schema-invalid tool calls that should be re-asked (e.g., non-numeric label).
 *
 * Rationale (paper: "normalization and JSON repair"):
 * Quantized models often produce minor schema drift (malformed JSON, label typed as string/array).
 * This logic attempts to recover an executable action without expanding the tool/action interface.
 */
// Parse and repair the model's <tool_call> JSON into a normalized tool object.
function extractToolCall(text) {
  // Coerce non-string inputs (in case a parsed object is passed mistakenly)
  if (typeof text !== "string") {
    if (text && typeof text === "object") {
      try {
        text = JSON.stringify(text);
      } catch {
        text = String(text);
      }
    } else {
      text = String(text ?? "");
    }
  }

  // Normalize escaped angle brackets (common in JSON-escaped model outputs)
  const normalized = text.replace(/\\u003c/g, "<").replace(/\\u003e/g, ">");

  const startTag = "<tool_call>";
  const endTag = "</tool_call>";

  let reasoning = "";
  let inner;

  if (normalized.includes(startTag)) {
    const parts = normalized.split(startTag);
    reasoning = parts[0].trim();
    inner = parts[1].split(endTag)[0];
  } else {
    // Fallback: assume whole text is JSON-ish
    inner = normalized;
  }

  inner = inner.trim();
  const firstBrace = inner.indexOf("{");
  const lastBrace = inner.lastIndexOf("}");

  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error(`Could not find JSON tool call in: ${inner}`);
  }

  let jsonStr = inner.slice(firstBrace, lastBrace + 1);
  let parsed;

  try {
    parsed = JSON.parse(jsonStr);
  } catch (err) {
    console.warn("[extractToolCall] JSON parse failed, trying repair...");

    let repaired = jsonStr;

    // Fix extra closing braces at end
    repaired = repaired.replace(/\}+$/, "}");
    const open = (repaired.match(/\{/g) || []).length;
    const close = (repaired.match(/\}/g) || []).length;

    if (close > open) {
      // Remove extra trailing braces
      let diff = close - open;
      while (diff > 0) {
        repaired = repaired.replace(/\}([^}]*)$/, "$1");
        diff--;
      }
      repaired = repaired.trim();
      if (!repaired.endsWith("}")) repaired += "}";
    } else if (open > close) {
      repaired += "}".repeat(open - close);
    }

    // Remove trailing commas before closing braces
    repaired = repaired.replace(/,\s*}/g, "}");

    try {
      parsed = JSON.parse(repaired);
      console.log("[extractToolCall] ✓ JSON repaired successfully");
    } catch (err2) {
      // Last resort: manually extract name & simple args
      const nameMatch = repaired.match(/"name"\s*:\s*"([^"]+)"/);
      const labelMatch = repaired.match(/"label"\s*:\s*("?)(\d+)\1/);
      const xMatch = repaired.match(/"x"\s*:\s*(\d+)/);
      const yMatch = repaired.match(/"y"\s*:\s*(\d+)/);

      if (!nameMatch) {
        throw new Error(
          `Failed to parse tool call JSON: ${err.message}\nRaw: ${jsonStr}`
        );
      }

      parsed = {
        name: nameMatch[1],
        arguments: {},
      };

      if (labelMatch) parsed.arguments.label = Number(labelMatch[2]);
      if (xMatch) parsed.arguments.x = Number(xMatch[1]);
      if (yMatch) parsed.arguments.y = Number(yMatch[1]);

      console.log("[extractToolCall] ✓ Manually extracted minimal tool call");
    }
  }

  if (!parsed || !parsed.name) {
    throw new Error(`Tool call JSON missing "name": ${jsonStr}`);
  }

  if (typeof parsed.arguments === "undefined") {
    parsed.arguments = {};
  }

  // Normalise label to number if present // LLM Might send X Coordinate at times x:[x,y] so we need to parse it,
  //if llm send only in Y Coordinate then fix isnt done for that
  if (Array.isArray(parsed.arguments.x)) {
    const coords = parsed.arguments.x;
    if (coords.length >= 2) {
      parsed.arguments.x = coords[0];
      // Only set y if not already present
      if (typeof parsed.arguments.y !== "number") {
        parsed.arguments.y = coords[1];
      }
    }
  }

  // Repair case where x is an array [x, y]
  if (parsed.name === "click" && Array.isArray(parsed.arguments.x)) {
    const coords = parsed.arguments.x;
    if (coords.length >= 2) {
      parsed.arguments.x = coords[0];
      parsed.arguments.y = coords[1];
    }
  }

  // Coerce label to number if it's a numeric string
  if (
    parsed &&
    parsed.arguments &&
    Object.prototype.hasOwnProperty.call(parsed.arguments, "label")
  ) {
    const v = parsed.arguments.label;
    if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) {
      parsed.arguments.label = Number(v);
    }
  }

  // ---- Validate click label after all repairs/coercions ----
  if (
    parsed?.name === "click" &&
    parsed.arguments &&
    "label" in parsed.arguments
  ) {
    const n = Number(parsed.arguments.label);
    if (!Number.isFinite(n)) {
      console.warn(
        "[extractToolCall] Invalid label (not a number). Returning null to re-ask."
      );
      return null; // main.js should re-ask on null
    }
    parsed.arguments.label = n;
  }

  // Also validate click has at least label OR x/y
  if (parsed?.name === "click") {
    const a = parsed.arguments || {};
    const hasLabel = typeof a.label !== "undefined";
    const hasXY = Number.isFinite(Number(a.x)) && Number.isFinite(Number(a.y));
    if (!hasLabel && !hasXY) {
      console.warn(
        "[extractToolCall] Invalid click (no label and no coords). Returning null to re-ask."
      );
      return null;
    }
  }
  // LLM may incorrectly output label as [x, y] after JSON repair.
  // Treat it as coordinate click to avoid LABEL_NOT_A_NUMBER crashes.
  // Normalize click arguments:
  // If label is mistakenly returned as [x, y], treat it as coordinates.
  if (parsed?.name === "click" && parsed.arguments) {
    const a = parsed.arguments;

    if (Array.isArray(a.label) && a.label.length === 2) {
      const x = Number(a.label[0]);
      const y = Number(a.label[1]);

      if (Number.isFinite(x) && Number.isFinite(y)) {
        console.warn(
          "[extractToolCall] label returned as [x,y]; converting to x/y."
        );
        delete a.label;
        a.x = x;
        a.y = y;
      } else {
        console.warn(
          "[extractToolCall] label array not numeric; returning null to re-ask."
        );
        return null;
      }
    }

    // If label exists, ensure it is numeric (or numeric string)
    if ("label" in a) {
      const n = Number(a.label);
      if (!Number.isFinite(n)) {
        console.warn(
          "[extractToolCall] Invalid label (not a number). Returning null to re-ask."
        );
        return null;
      }
      a.label = n;
    }
  }

  parsed.reasoning = reasoning || "No reasoning provided.";
  return parsed;
}

/**
 * Ask Fara-7B for the next action and return a single tool call.
 *
 * Paper terminology: "model inference (single tool call per step)".
 * Transport: Ollama-style `/api/chat` endpoint with multimodal input (image + messages).
 */
async function getNextStepFromLLM({
  task,
  url,
  screenshotBase64,
  clickableElements = [],
  history = [],
}) {
  const messages = buildPrompt(task, url, clickableElements, history);

  const body = {
    model: FARA_MODEL,
    messages,
    images: [screenshotBase64],
    stream: false,
    options: {
      num_predict: 256,
      stop: ["</tool_call>"],
    },
  };
  // Local model call (Ollama-style API). Response is newline-delimited JSON.
  const resp = await fetch(`${FARA_BASE_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Fara call failed: ${resp.status} ${text}`);
  }

  const raw = await resp.text();

  let messageContent = "";
  let doneReason = null;

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const obj = JSON.parse(line);

    if (obj.message?.content) messageContent += obj.message.content;
    if (obj.response) messageContent += obj.response;
    if (obj.done_reason) doneReason = obj.done_reason;
  }

  if (!messageContent.trim()) {
    console.error("RAW OLLAMA RESPONSE:\n", raw);
    throw new Error("Fara returned no content");
  }

  if (doneReason === "load") {
    console.warn("[Fara] Model still loading, retrying once...");
    await new Promise((r) => setTimeout(r, 1000));
    return getNextStepFromLLM({
      task,
      url,
      screenshotBase64,
      clickableElements,
      history,
    });
  }

  const toolCall = extractToolCall(messageContent);
  return toolCall;
}

module.exports = {
  getNextStepFromLLM,
  extractToolCall,
};
