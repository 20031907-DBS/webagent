/**
 * Playwright Runner Module
 *
 * Responsibilities:
 * - Launch browser and page
 * - Capture page context (DOM elements + screenshot)
 * - Execute actions (click/type/scroll/goto/back)
 *
 * Paper terminology:
 * - Perception: extractClickableElements() + labeled screenshot (Set-of-Marks / SoM).
 * - Execution: executeAction() normalizes and runs the tool call via Playwright.
 */

const { chromium } = require("playwright");
const sharp = require("sharp");

// ---- Launch Browser ----
// Launch Chromium with the configured viewport and navigate to the start URL.
async function launchBrowserAndPage(startUrl, options = {}) {
  console.log("[launchBrowserAndPage] Launching Chromium...");

  const headless =
    typeof options.headless === "boolean"
      ? options.headless
      : String(process.env.HEADLESS ?? "false").toLowerCase() === "true";

  const browser = await chromium.launch({ headless });

  const viewport = options.viewport || {
    width: Number(process.env.VIEWPORT_WIDTH ?? 1280),
    height: Number(process.env.VIEWPORT_HEIGHT ?? 720),
  };

  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
  });

  const page = await context.newPage();
  await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 30000 });

  return { browser, page };
}

// ---- Clickable elements extraction (Perception) ----
// Scan the DOM for visible interactive elements and return labeled targets.
// This produces the "clickable-element list" (label, tag, short text snippet) used in the prompt.
async function extractClickableElements(page) {
  console.log("[extractClickableElements] Scanning page...");
  const elements = await page.evaluate(() => {
    const clickables = [];
    const selectors = [
      // Main links & buttons
      "a[href]",
      "button",
      "[role='button']",
      "[onclick]",

      // Search / text inputs
      "input[type='submit']",
      "input[type='button']",
      "input[type='text']",
      "input[type='search']",
      "textarea",

      //  Facet filters
      "input[type='checkbox']",
      "input[type='radio']",
      "[role='checkbox']",
      "[role='switch']",
      "[aria-checked]",

      // Sort dropdown (Amazon-style)
      "select[role='combobox']",
      "select.a-native-dropdown",
      ".a-button-dropdown",
      "[data-action='a-dropdown-button']",

      // Dialog / cookie buttons
      "div[role='dialog'] button",
      "[class*='modal'] button",
      "[class*='popup'] button",
      "[class*='cookie'] button",
      "[class*='consent'] button",
    ];

    const getEffectiveZIndex = (el) => {
      let maxZ = 0;
      let current = el;
      while (current && current !== document.body) {
        const style = window.getComputedStyle(current);
        const z = parseInt(style.zIndex) || 0;
        if (z > maxZ) maxZ = z;
        current = current.parentElement;
      }
      return maxZ;
    };

    // On-top check: only keep elements that are actually clickable in the viewport
    // (i.e., not fully covered by other overlays).
    const isOnTop = (el, rect) => {
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const topEl = document.elementFromPoint(centerX, centerY);
      if (!topEl) return false;
      return el === topEl || el.contains(topEl) || topEl.contains(el);
    };

    const all = document.querySelectorAll(selectors.join(","));
    const results = [];

    all.forEach((el, index) => {
      const rect = el.getBoundingClientRect();
      if (
        rect.width <= 0 ||
        rect.height <= 0 ||
        rect.top >= window.innerHeight ||
        rect.left >= window.innerWidth ||
        rect.top < 0 ||
        rect.left < 0
      )
        return;

      const style = window.getComputedStyle(el);
      const visible =
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        style.opacity !== "0";

      if (!visible) return;
      if (!isOnTop(el, rect)) return;

      let text =
        el.innerText?.trim() ||
        el.value ||
        el.placeholder ||
        el.getAttribute("aria-label") ||
        "";

      // For checkboxes/radios and generic toggles, fall back to <label> text
      if (
        !text &&
        (el.matches("input[type='checkbox'], input[type='radio']") ||
          el.getAttribute("role") === "checkbox" ||
          el.getAttribute("role") === "switch")
      ) {
        // 1) <label for="id">
        const id = el.id;
        if (id) {
          const forLabel = document.querySelector(`label[for='${id}']`);
          if (forLabel && forLabel.innerText) {
            text = forLabel.innerText.trim();
          }
        }
        // 2) Closest wrapping <label>
        if (!text) {
          const nearestLabel = el.closest("label");
          if (nearestLabel && nearestLabel.innerText) {
            text = nearestLabel.innerText.trim();
          }
        }
        // 3) As a last resort, use nearest text sibling/parent
        if (!text) {
          const parentWithText = el.closest("span, div, li");
          if (parentWithText && parentWithText.innerText) {
            text = parentWithText.innerText.trim();
          }
        }
      }

      const tag = el.tagName.toLowerCase();
      const type = el.getAttribute("type") || "";
      const zIndex = getEffectiveZIndex(el);
      const role = el.getAttribute("role") || "";
      const className = el.className || "";
      const isNav = !!el.closest("nav, header, [role='navigation']");

      results.push({
        label: index + 1,
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        text: text.substring(0, 100),
        tag,
        type,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        zIndex,
        role,
        className,
        isNav,
      });
    });

    // Sort by priority (z-index, action words, main links, inputs)
    results.sort((a, b) => {
      if (a.zIndex !== b.zIndex) return b.zIndex - a.zIndex;

      const actionWords = [
        "accept",
        "ok",
        "close",
        "agree",
        "continue",
        "dismiss",
        "got it",
      ];
      const aIsAction = actionWords.some((w) =>
        a.text.toLowerCase().includes(w)
      );
      const bIsAction = actionWords.some((w) =>
        b.text.toLowerCase().includes(w)
      );
      if (aIsAction && !bIsAction) return -1;
      if (!aIsAction && bIsAction) return 1;

      const aIsMainLink =
        a.tag === "a" && a.text.length > 20 && a.text.length < 200;
      const bIsMainLink =
        b.tag === "a" && b.text.length > 20 && b.text.length < 200;
      if (aIsMainLink && !bIsMainLink) return -1;
      if (!aIsMainLink && bIsMainLink) return 1;

      const aIsInput = a.tag === "input" || a.tag === "textarea";
      const bIsInput = b.tag === "input" || b.tag === "textarea";
      if (aIsInput && !bIsInput) return -1;
      if (!aIsInput && bIsInput) return 1;

      return 0;
    });

    // Filter out noise (short nav labels etc.). Labels are re-assigned after filtering so
    // the label map is contiguous for this step.
    const filtered = results.filter((el) => {
      const text = (el.text || "").toLowerCase();

      const actionWords = [
        "accept",
        "ok",
        "close",
        "agree",
        "continue",
        "dismiss",
      ];
      if (actionWords.some((w) => text.includes(w))) return true;

      // Keep all inputs / textareas (search, filters, etc.)
      if (el.tag === "input" || el.tag === "textarea") return true;

      // Links
      if (el.tag === "a") {
        if (el.text.length > 15) return true;

        // keep short nav-category links like "Technology"
        if (el.isNav && el.text.length >= 4) return true;

        const allowShort = new Set([
          "technology",
          "science",
          "health",
          "artificial intelligence",
          "ai v the mind",
          "news",
          "sport",
          "business",
          "innovation",
          "culture",
          "arts",
          "travel",
          "earth",
          "audio",
          "video",
          "live",
          "home",
        ]);
        if (allowShort.has(text)) return true;
      }

      // Buttons
      if (el.tag === "button" && el.text.length > 2) return true;

      //  Sort dropdown: select/combobox
      if ((el.tag === "select" || el.role === "combobox") && el.text.length > 0)
        return true;

      //  Amazon visual dropdown button
      if (el.className && el.className.includes("a-button-dropdown"))
        return true;

      //  Fallback: any element whose text clearly mentions sorting
      const sortWords = ["sort by", "sort:", "price: low to high"];
      if (sortWords.some((w) => text.includes(w))) return true;

      const navWords = [
        "home",
        "about",
        "contact",
        "login",
        "sign in",
        "menu",
        "settings",
      ];
      if (navWords.some((w) => text === w)) return false;

      return false;
    });

    filtered.forEach((el, idx) => {
      el.label = idx + 1;
    });

    return filtered;
  });

  console.log(
    `[extractClickableElements] Found ${elements.length} clickable elements`
  );
  return elements;
}

// ---- Overlay labels on screenshot (SoM) ----
// Draw numeric labels on a screenshot for each clickable element.
// This turns grounding from "predict exact coordinates" into "select label N".
async function overlayLabels(screenshotBuffer, elements, viewport) {
  const usedPositions = [];
  const MIN_DIST = 28;

  const composites = elements.map((el) => {
    const labelSize = 24;

    // Single neutral colour for all labels (black)
    const fill = "#000000";

    let x = el.x - labelSize / 2;
    let y = el.y - labelSize / 2;

    const offsets = [
      { dx: 0, dy: -20 },
      { dx: 20, dy: 0 },
      { dx: 0, dy: 20 },
      { dx: -20, dy: 0 },
      { dx: 15, dy: -15 },
      { dx: 15, dy: 15 },
      { dx: -15, dy: 15 },
      { dx: -15, dy: -15 },
    ];

    let attempts = 0;
    while (attempts < offsets.length) {
      const centerX = x + labelSize / 2;
      const centerY = y + labelSize / 2;
      const colliding = usedPositions.some((pos) => {
        const dx = pos.x - centerX;
        const dy = pos.y - centerY;
        return Math.sqrt(dx * dx + dy * dy) < MIN_DIST;
      });
      if (!colliding) break;

      const off = offsets[attempts];
      x = el.x - labelSize / 2 + off.dx;
      y = el.y - labelSize / 2 + off.dy;
      attempts++;
    }

    usedPositions.push({ x: x + labelSize / 2, y: y + labelSize / 2 });

    const maxW = (viewport && viewport.width) || 1024;
    const maxH = (viewport && viewport.height) || 640;

    x = Math.max(0, Math.min(x, maxW - labelSize));
    y = Math.max(0, Math.min(y, maxH - labelSize));

    const svg = `
      <svg width="${labelSize}" height="${labelSize}">
        <circle cx="${labelSize / 2}" cy="${labelSize / 2}" r="${
      labelSize / 2 - 2
    }"
          fill="${fill}" stroke="white" stroke-width="2" />
        <text x="${labelSize / 2}" y="${labelSize / 2 + 5}"
          text-anchor="middle"
          font-size="12"
          font-weight="bold"
          fill="white">${el.label}</text>
      </svg>
    `;

    return {
      input: Buffer.from(svg),
      left: Math.round(x),
      top: Math.round(y),
    };
  });

  const labeled = await sharp(screenshotBuffer)
    .composite(composites)
    .toBuffer();
  return labeled;
}

//fix after google cookies were failing
// Scroll just enough to bring cookie consent buttons into view.
async function bringCookieButtonsIntoView(page) {
  try {
    await page.evaluate(() => {
      const candidates = Array.from(
        document.querySelectorAll("button, [role='button']")
      );

      const keywords = [
        "reject all",
        "accept all",
        "reject",
        "accept",
        "agree",
        "i agree",
        "allow all",
        "accept cookies",
        "reject cookies",
      ];

      let target = null;

      for (const el of candidates) {
        const text = (el.innerText || "").toLowerCase().trim();
        if (!text) continue;
        if (keywords.some((w) => text.includes(w))) {
          target = el;
          break;
        }
      }

      if (!target) return;

      const rect = target.getBoundingClientRect();

      // If the button is below the viewport, scroll just enough to bring it
      // roughly to the middle of the screen
      if (rect.top > window.innerHeight || rect.bottom > window.innerHeight) {
        const offset = rect.top - window.innerHeight / 2;
        window.scrollBy(0, offset);
      }
    });

    // give layout a moment to settle
    await page.waitForTimeout(300);
  } catch (err) {
    console.warn("[bringCookieButtonsIntoView] Failed:", err.message);
  }
}

// ---- Page context (Perception output) ----
// Capture URL, labeled screenshot, and clickable elements for the LLM.
// Output is used by the model prompt: { url, screenshotBase64, clickableElements }.
async function getPageContext(page, options = {}) {
  console.log("[getPageContext] Preparing page context...");

  try {
    await page.waitForLoadState("domcontentloaded", { timeout: 3000 });
    await page
      .waitForLoadState("networkidle", { timeout: 3000 })
      .catch(() =>
        console.log("[getPageContext] networkidle timeout, continuing")
      );
    await page.waitForTimeout(500);
  } catch {
    console.log("[getPageContext] load timeout, continuing");
    await page.waitForTimeout(500);
  }

  const url = page.url();
  const viewport = page.viewportSize();
  await bringCookieButtonsIntoView(page);

  const clickableElements = await extractClickableElements(page);

  const rawScreenshot = await page.screenshot({ fullPage: false, type: "png" });
  const labeled = await overlayLabels(
    rawScreenshot,
    clickableElements,
    viewport
  );

  const resized = await sharp(labeled)
    .resize({
      width:
        (options.viewport && options.viewport.width) || viewport?.width || 1024,
    })
    .jpeg({
      quality:
        (options.screenshot && options.screenshot.quality) ||
        Number(process.env.SCREENSHOT_QUALITY ?? 80),
    })
    .toBuffer();

  const screenshotBase64 = resized.toString("base64");
  return { url, screenshotBase64, clickableElements };
}

// Remove any debug overlay elements injected into the page.
async function removeLiveOverlay(page) {
  try {
    await page.evaluate(() => {
      const ids = ["fara-debug-overlay", "fara-debug-label"];
      ids.forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.remove();
      });
    });
  } catch {}
}

// ---- Optional coordinate refinement ----
// Snap approximate click coordinates to the nearest detected element.
// Paper terminology: "coordinate refinement" (a controller-side heuristic).
async function refineClickCoordinates(page, originalX, originalY) {
  try {
    const elements = await extractClickableElements(page);
    if (!elements.length) return { x: originalX, y: originalY };

    let best = elements[0];
    let bestDist = Infinity;

    for (const el of elements) {
      const dx = el.x - originalX;
      const dy = el.y - originalY;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestDist) {
        bestDist = d2;
        best = el;
      }
    }

    console.log(
      `[refineClickCoordinates] (${originalX}, ${originalY}) -> (${best.x}, ${best.y})`
    );

    return { x: best.x, y: best.y };
  } catch (err) {
    console.warn("[refineClickCoordinates] Failed:", err.message);
    return { x: originalX, y: originalY };
  }
}

// ---- Execute Action (Execution) ----
// Normalize and execute a single tool call against the Playwright page.
// This enforces a strict, finite tool interface (paper: fixed action space).
async function executeAction(page, toolCall, clickableElements) {
  if (!toolCall || !toolCall.name) {
    throw new Error("Invalid tool call");
  }

  let { name, arguments: args } = toolCall;
  args = args || {};

  // Allowed tools form the harness's fixed action interface.
  // Any out-of-schema tool name triggers an execution error.
  const ALLOWED_TOOLS = new Set([
    "goto",
    "click",
    "type",
    "pressEnter",
    "key",
    "scroll",
    "wait",
    "done",
    "back",
  ]);
  // Normalize tool names produced by the LLM
  if (name === "visit" || name === "visit_url") {
    name = "goto";
  }

  // 1) Normalize obvious variants FIRST
  if (typeof name === "string") {
    const lower = name.toLowerCase();

    // Any "*click" -> "click"  (left_click, right_click, double_click, etc.)
    if (lower.includes("click")) {
      console.warn(
        `[executeAction] Normalizing click-like tool "${name}" -> "click"`
      );
      name = "click";
    }
    // Scroll variants
    else if (
      lower === "scroll_down" ||
      lower === "scrollup" ||
      lower === "scroll_up"
    ) {
      console.warn(
        `[executeAction] Normalizing scroll-like tool "${name}" -> "scroll"`
      );
      name = "scroll";
      // Optional: if no deltaY given, set sensible defaults
      if (typeof args.deltaY !== "number") {
        args.deltaY = lower.includes("up") ? -500 : 500;
      }
    }
    // press_enter variant
    else if (lower === "press_enter" || lower === "enter") {
      console.warn(
        `[executeAction] Normalizing press-enter-like tool "${name}" -> "pressEnter"`
      );
      name = "pressEnter";
    } else if (lower === "key_press" || lower === "keyboard") {
      console.warn(
        `[executeAction] Normalizing key-like tool "${name}" -> "key"`
      );
      name = "key";
    }
  }

  // 2) Map remaining hallucinated names
  const toolMapping = {
    terminate: "done",
    finish: "done",
    complete: "done",
    navigate: "goto",
    go: "goto",
    submit: "pressEnter",
    // Map Fara-style history tools to our "back" action
    history: "back",
    history_back: "back",
  };

  if (!ALLOWED_TOOLS.has(name)) {
    if (toolMapping[name]) {
      console.warn(
        `[executeAction] Mapping hallucinated tool "${name}" -> "${toolMapping[name]}"`
      );
      name = toolMapping[name];
    } else {
      throw new Error(`Unknown tool name: ${name}`);
    }
  }

  const startTime = Date.now();

  if (name === "visit" || name === "visit_url") name = "goto";

  try {
    switch (name) {
      case "click": {
        // Fallback: if x is [x, y],  // this change is to do , with llm.js X coordinate fix // extra defense in case of click
        if (Array.isArray(args.x) && args.x.length >= 2) {
          if (typeof args.y !== "number") {
            args.y = args.x[1];
          }
          args.x = args.x[0];
        }

        // Prefer coordinates if present. If x/y are valid, do NOT require label resolution.
        const hasXY =
          Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y));

        if (!hasXY && typeof args.label !== "undefined") {
          // Only resolve by label when we do NOT already have usable x/y
          const labelNum = Number(args.label);
          if (!Number.isFinite(labelNum)) {
            throw new Error("LABEL_NOT_A_NUMBER");
          }

          const list =
            Array.isArray(clickableElements) && clickableElements.length
              ? clickableElements
              : [];

          const match = list.find((el) => Number(el.label) === labelNum);

          if (match) {
            args.x = match.x;
            args.y = match.y;
            console.log(
              `[executeAction] Resolved label ${labelNum} -> (${args.x}, ${args.y})`
            );
          } else {
            throw new Error("LABEL_NOT_FOUND");
          }
        }

        let x = args.x;
        let y = args.y;

        if (
          typeof x !== "number" ||
          typeof y !== "number" ||
          !Number.isFinite(x) ||
          !Number.isFinite(y)
        ) {
          throw new Error("CLICK_WITHOUT_VALID_COORDS");
        }

        const refined = await refineClickCoordinates(page, x, y);
        let clickX = refined.x;
        let clickY = refined.y;

        const viewport = page.viewportSize();
        if (viewport) {
          clickX = Math.max(0, Math.min(clickX, viewport.width - 1));
          clickY = Math.max(0, Math.min(clickY, viewport.height - 1));
        }

        await page.waitForTimeout(300);
        await page.mouse.click(clickX, clickY);
        await removeLiveOverlay(page);

        await page.waitForTimeout(600);
        await page
          .waitForLoadState("networkidle", { timeout: 2000 })
          .catch(() => {});
        break;
      }

      case "key": {
        // Example allowed keys: "Enter", "Escape", "Tab", "ArrowDown", "ArrowUp"
        const key = typeof args.key === "string" ? args.key : "Enter";

        // Very basic validation – don't throw on minor mistakes
        if (!key) {
          throw new Error("KEY_WITHOUT_KEY");
        }

        console.log(`[executeAction] Pressing key: ${key}`);
        await page.keyboard.press(key);
        await page.waitForTimeout(400); // small delay after keypress
        break;
      }

      case "type": {
        const text = args.text || "";
        const pressEnter = !!args.press_enter;
        const deleteExisting = !!args.delete_existing_text;

        const activeTag = await page.evaluate(
          () => document.activeElement?.tagName
        );
        if (!["INPUT", "TEXTAREA"].includes(activeTag)) {
          await page.evaluate(() => {
            const el =
              document.querySelector(
                "input[type='search'], input[name='q'], #twotabsearchtextbox"
              ) || document.querySelector("input[type='text']");
            el && el.focus();
          });
          await page.waitForTimeout(200);
        }

        if (deleteExisting) {
          await page.keyboard.press("Control+A");
          await page.keyboard.press("Backspace");
        }

        await page.keyboard.type(text, { delay: 40 });
        if (pressEnter) {
          await page.keyboard.press("Enter");
          await page.waitForTimeout(800);
        }
        break;
      }

      case "pressEnter": {
        await page.keyboard.press("Enter");
        await page.waitForTimeout(800);
        break;
      }

      case "scroll": {
        const deltaX = typeof args.deltaX === "number" ? args.deltaX : 0;
        const deltaY = typeof args.deltaY === "number" ? args.deltaY : 500;

        await page.evaluate(
          ({ dx, dy }) => {
            window.scrollBy(dx, dy);
          },
          { dx: deltaX, dy: deltaY }
        );

        await page.waitForTimeout(400);
        break;
      }

      case "wait": {
        const ms = typeof args.ms === "number" ? args.ms : 1000;
        await page.waitForTimeout(ms);
        break;
      }
      case "visit":
      case "goto": {
        const url = args.url;
        if (!url || typeof url !== "string")
          throw new Error("GOTO_WITHOUT_URL");

        try {
          await page.goto(url, {
            waitUntil: "domcontentloaded",
            timeout: 10000,
          });
        } catch (e) {
          const msg = String(e?.message || e);
          if (msg.includes("ERR_NAME_NOT_RESOLVED")) {
            throw new Error(`NAVIGATION_DNS_ERROR:${url}`);
          }
          if (
            msg.includes("ERR_CONNECTION_REFUSED") ||
            msg.includes("ERR_CONNECTION_TIMED_OUT")
          ) {
            throw new Error(`NAVIGATION_CONNECT_ERROR:${url}`);
          }
          throw e;
        }

        await page
          .waitForLoadState("networkidle", { timeout: 3000 })
          .catch(() => {});
        await page.waitForTimeout(500);
        break;
      }

      case "back": {
        await page.goBack({ waitUntil: "domcontentloaded", timeout: 10000 });
        await page.waitForTimeout(600);
        break;
      }

      case "done": {
        // No-op here; main.js will interpret it and stop the loop
        break;
      }

      case "terminate": {
        break;
      }
    }

    const duration = Date.now() - startTime;
    console.log(`[executeAction] ✓ ${name} completed in ${duration}ms`);
  } catch (err) {
    console.error(`[executeAction] ✗ Error in ${name}:`, err.message);
    throw new Error(`[${name}] ${err.message}`);
  }
}

module.exports = {
  launchBrowserAndPage,
  getPageContext,
  executeAction,
};
