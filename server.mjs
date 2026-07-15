#!/usr/bin/env node
/**
 * coss-ui-mcp — a design-context MCP server for the coss ui component system.
 *
 * Serves coss ui (https://coss.com/ui) docs to your coding agent ON DEMAND —
 * search + fetch tools instead of dumping the whole design system into context.
 * Zero dependencies: implements the MCP stdio transport (newline-delimited
 * JSON-RPC 2.0) directly on stdin/stdout. Logs go to stderr only.
 *
 * Data comes from ./data (produced by scripts/sync.mjs). Re-run sync to refresh.
 *
 * Tools:
 *   coss_list_components  – cheap catalog of components/hooks/overview docs
 *   coss_search           – rank components/hooks by name, keyword, or use case
 *   coss_get_component     – full docs for one component/hook (install, props, examples, tokens)
 *   coss_get_doc          – overview guides (introduction, get-started, styling, roadmap)
 *   coss_theme            – design-token + font conventions and setup commands
 *   coss_plan             – map a screen/feature description -> recommended components + setup
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname);
const DATA_DIR = join(ROOT, "data");
const DOCS_DIR = join(DATA_DIR, "docs");

const VERSION = safeJson(join(ROOT, "package.json"))?.version || "0.0.0";
const DEFAULT_PROTOCOL = "2025-06-18";

function log(...a) { console.error("[coss-ui-mcp]", ...a); }
function safeJson(p) { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } }

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------
let INDEX = null;
function loadIndex() {
  if (INDEX) return INDEX;
  const p = join(DATA_DIR, "index.json");
  if (!existsSync(p)) {
    throw new Error("data/index.json not found. Run the sync script (`node scripts/sync.mjs`, or your package manager's `sync` script) to snapshot the coss ui docs first.");
  }
  INDEX = JSON.parse(readFileSync(p, "utf8"));
  return INDEX;
}
function findItem(slug, sections = ["components", "hooks", "overview"]) {
  const idx = loadIndex();
  const s = String(slug || "").trim().toLowerCase();
  // exact slug match within the allowed sections, then loose name match
  return (
    idx.items.find((i) => sections.includes(i.section) && i.slug === s) ||
    idx.items.find((i) => sections.includes(i.section) && i.slug.replace(/-/g, "") === s.replace(/-/g, "")) ||
    idx.items.find((i) => sections.includes(i.section) && i.name.toLowerCase() === s) ||
    null
  );
}
function readDoc(item) { return readFileSync(join(DOCS_DIR, item.docPath), "utf8"); }

// ---------------------------------------------------------------------------
// Parsing helpers (run at serve-time on the local markdown)
// ---------------------------------------------------------------------------
function parseDeps(md) {
  const deps = new Set();
  for (const m of md.matchAll(/(?:npm i(?:nstall)?|pnpm add|yarn add|bun add)\s+([^\n`]+)/g)) {
    for (const tok of m[1].trim().split(/\s+/)) {
      if (tok.startsWith("-")) continue;              // skip flags
      if (tok.startsWith("@coss/")) continue;         // registry entries, not npm deps
      if (/^[@a-z0-9][\w./@-]+$/i.test(tok)) deps.add(tok);
    }
  }
  return [...deps];
}
function firstSection(md, heading) {
  // return the text of a `## heading` section (until the next `##`)
  const re = new RegExp(`^##\\s+${heading}\\s*$([\\s\\S]*?)(?=^##\\s|\\Z)`, "im");
  const m = md.match(re);
  return m ? m[1].trim() : "";
}

// ---------------------------------------------------------------------------
// Search / ranking
// ---------------------------------------------------------------------------
function tokenize(s) { return String(s || "").toLowerCase().match(/[a-z0-9]+/g) || []; }
function scoreItem(item, qTokens, qRaw) {
  const name = item.name.toLowerCase();
  const slug = item.slug.toLowerCase();
  const desc = (item.description || "").toLowerCase();
  const kw = item.keywords || [];
  let score = 0;
  if (name === qRaw || slug === qRaw) score += 100;
  if (name.startsWith(qRaw) || slug.startsWith(qRaw)) score += 40;
  if (qRaw.length > 2 && (name.includes(qRaw) || desc.includes(qRaw))) score += 20;
  for (const t of qTokens) {
    if (!t || t.length < 2) continue;
    if (slug.includes(t)) score += 12;
    if (name.includes(t)) score += 10;
    if (kw.includes(t)) score += 6;
    if (desc.includes(t)) score += 4;
  }
  return score;
}
function search(query, { limit = 8, section } = {}) {
  const idx = loadIndex();
  const qRaw = String(query || "").trim().toLowerCase();
  const qTokens = tokenize(query);
  let pool = idx.items.filter((i) => i.section !== "overview");
  if (section && section !== "all") pool = idx.items.filter((i) => i.section === section);
  return pool
    .map((i) => ({ item: i, score: scoreItem(i, qTokens, qRaw) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => r.item);
}

// ---------------------------------------------------------------------------
// Tool implementations -> return a plain string (markdown/text)
// ---------------------------------------------------------------------------
function toolListComponents({ section = "components" } = {}) {
  const idx = loadIndex();
  const sections = section === "all" ? ["components", "hooks", "overview"] : [section];
  const lines = [`# coss ui catalog (source: ${idx.source}, synced ${idx.generatedAt})`];
  for (const sec of sections) {
    const items = idx.items.filter((i) => i.section === sec);
    if (!items.length) continue;
    lines.push(`\n## ${sec} (${items.length})`);
    for (const i of items) lines.push(`- \`${i.slug}\` — ${i.name}: ${i.description || ""}`.trimEnd());
  }
  lines.push(`\n> Fetch full docs with coss_get_component (components/hooks) or coss_get_doc (overview).`);
  return lines.join("\n");
}

function toolSearch({ query, limit = 8, section } = {}) {
  if (!query) return "Error: `query` is required.";
  const hits = search(query, { limit, section });
  if (!hits.length) return `No matches for "${query}". Try coss_list_components to browse the catalog.`;
  const lines = [`# coss ui — results for "${query}"`];
  for (const i of hits) {
    lines.push(`\n## ${i.name} \`${i.slug}\` (${i.section})`);
    if (i.description) lines.push(i.description);
    if (i.install) lines.push(`Install: \`${i.install}\``);
  }
  lines.push(`\n> Next: coss_get_component({ slug }) for install + props + examples.`);
  return lines.join("\n");
}

function toolGetComponent({ slug } = {}) {
  if (!slug) return "Error: `slug` is required (e.g. \"button\", \"dialog\", \"use-media-query\").";
  const item = findItem(slug, ["components", "hooks"]);
  if (!item) {
    const near = search(slug, { limit: 5 }).map((i) => i.slug);
    return `No component/hook "${slug}".${near.length ? " Did you mean: " + near.join(", ") + "?" : ""} Use coss_list_components to browse.`;
  }
  const md = readDoc(item);
  const deps = parseDeps(md);
  const header = [
    `> coss ui ${item.section.slice(0, -1)}: ${item.name} (\`${item.slug}\`)`,
    item.install ? `> Install (CLI): ${item.install}` : null,
    deps.length ? `> npm deps (manual install): ${deps.join(", ")}` : null,
    item.tokens && item.tokens.length ? `> CSS tokens used: ${item.tokens.join(", ")}` : null,
    `> Source: ${item.url}`,
    "",
  ].filter((x) => x !== null).join("\n");
  return header + "\n" + md;
}

function toolGetDoc({ slug } = {}) {
  if (!slug) return "Error: `slug` is required. One of: introduction, get-started, styling, roadmap.";
  const item = findItem(slug, ["overview"]);
  if (!item) {
    const avail = loadIndex().items.filter((i) => i.section === "overview").map((i) => i.slug).join(", ");
    return `No overview doc "${slug}". Available: ${avail}.`;
  }
  return `> coss ui guide: ${item.name}\n> Source: ${item.url}\n\n` + readDoc(item);
}

function toolTheme({ format = "summary" } = {}) {
  const styling = findItem("styling", ["overview"]);
  const getStarted = findItem("get-started", ["overview"]);
  const stylingMd = styling ? readDoc(styling) : "";
  const getStartedMd = getStarted ? readDoc(getStarted) : "";

  if (format === "full") {
    return `> coss ui — full styling guide\n> Source: ${styling?.url || "coss.com/ui/docs/styling"}\n\n` + stylingMd;
  }

  // distilled: setup commands + extra tokens + font tokens + the @theme block
  const themeBlock = (stylingMd.match(/@theme[\s\S]*?\}\s*```/) || [""])[0].replace(/```$/, "").trim();
  const extraTokens = firstSection(getStartedMd, "Styling");
  const fonts = firstSection(getStartedMd, "Fonts");

  return [
    "# coss ui — design tokens & theming",
    "",
    "coss ui uses **shadcn/ui-style CSS variables** on top of **Tailwind CSS v4**. Tokens are defined in your global stylesheet (e.g. `app/globals.css`) and are fully customizable — override them to make the system match YOUR brand.",
    "",
    "## Setup commands",
    "```bash",
    "# New project (everything: components, neutral colors, sidebar vars, base styles, fonts)",
    "npx shadcn@latest init @coss/style",
    "",
    "# Existing project — primitives only",
    "npx shadcn@latest add @coss/ui",
    "# Existing project — full theme (colors, sidebar, fonts)",
    "npx shadcn@latest add @coss/style",
    "# Just the color tokens",
    "npx shadcn@latest add @coss/ui @coss/colors-neutral",
    "```",
    "",
    "## Extra semantic tokens (beyond stock shadcn/ui)",
    extraTokens || "- --destructive-foreground, --info(+ -foreground), --success(+ -foreground), --warning(+ -foreground)",
    "",
    "## Fonts",
    fonts || "- --font-sans (body/UI), --font-mono (code/kbd), --font-heading (titles; aliases to --font-sans by default).",
    "",
    "## Full @theme token block (paste into globals.css)",
    themeBlock ? "```css\n" + themeBlock + "\n```" : "(run the sync script, then call coss_get_doc({ slug: \"styling\" }) for the full block)",
    "",
    "> To rebrand: change the CSS variable VALUES (colors, radius, fonts) in globals.css; keep the token NAMES so every component updates at once.",
    "> Full guide: coss_get_doc({ slug: \"styling\" }) or coss_theme({ format: \"full\" }).",
  ].join("\n");
}

function toolPlan({ task, limit = 10 } = {}) {
  if (!task) return "Error: `task` is required — describe the screen or feature you're building.";
  const hits = search(task, { limit });
  const lines = [
    `# coss ui plan for: "${task}"`,
    "",
    "## 1. Base setup (once per project)",
    "```bash",
    "npx shadcn@latest init @coss/style   # new project",
    "# or, existing project:",
    "npx shadcn@latest add @coss/ui @coss/colors-neutral",
    "```",
    "",
    "## 2. Recommended components",
  ];
  if (!hits.length) {
    lines.push("_No direct matches — browse with coss_list_components._");
  } else {
    for (const i of hits) {
      lines.push(`- **${i.name}** \`${i.slug}\` — ${i.description || ""}`);
      if (i.install) lines.push(`  - \`${i.install}\``);
    }
  }
  lines.push(
    "",
    "## 3. Next steps",
    "- Call `coss_get_component({ slug })` for props, usage, and examples of each component above.",
    "- Call `coss_theme()` to wire tokens/fonts to your brand.",
    "- coss ui is Base UI + Tailwind v4, copy-paste-and-own: generated files live in your repo (e.g. `components/ui/*`)."
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Tool registry (name -> { schema, handler })
// ---------------------------------------------------------------------------
const TOOLS = [
  {
    name: "coss_list_components",
    description:
      "List the coss ui catalog (components, hooks, or overview docs) with one-line descriptions. Cheap overview — call before fetching full docs.",
    inputSchema: {
      type: "object",
      properties: {
        section: { type: "string", enum: ["components", "hooks", "overview", "all"], description: "Which catalog section to list. Default: components." },
      },
    },
    handler: toolListComponents,
  },
  {
    name: "coss_search",
    description:
      "Search coss ui components/hooks by name, keyword, or use case (e.g. \"date range picker\", \"toast notification\"). Returns ranked matches with install commands. Use first to find the right component.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What you're looking for." },
        limit: { type: "number", description: "Max results (default 8)." },
        section: { type: "string", enum: ["components", "hooks", "all"], description: "Restrict to a section." },
      },
      required: ["query"],
    },
    handler: toolSearch,
  },
  {
    name: "coss_get_component",
    description:
      "Get the full docs for ONE coss ui component or hook: install (shadcn CLI + manual npm deps + CSS tokens), usage, full API/props reference, and examples. Fetch on demand after search/plan.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string", description: "Component/hook slug, e.g. \"button\", \"dialog\", \"use-media-query\"." } },
      required: ["slug"],
    },
    handler: toolGetComponent,
  },
  {
    name: "coss_get_doc",
    description: "Get an overview/guide doc: introduction, get-started, styling, or roadmap.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string", enum: ["introduction", "get-started", "styling", "roadmap"], description: "Which guide." } },
      required: ["slug"],
    },
    handler: toolGetDoc,
  },
  {
    name: "coss_theme",
    description:
      "Get coss ui's design-token + font conventions and setup commands — the shadcn-style CSS variables (colors, sidebar, --info/--success/--warning/--destructive-foreground), font tokens, and the full @theme block. Use when setting up a project or rebranding the look. Pass format:\"full\" for the complete styling guide.",
    inputSchema: {
      type: "object",
      properties: { format: { type: "string", enum: ["summary", "full"], description: "\"summary\" (default) or \"full\" styling doc." } },
    },
    handler: toolTheme,
  },
  {
    name: "coss_plan",
    description:
      "Given a natural-language description of a screen or feature, return the recommended coss ui components (ranked, with install commands) plus base project setup. The token-efficient starting point — call this first, then coss_get_component for the ones you'll build with.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Describe the screen/feature, e.g. \"a settings page with tabs, a profile form, and a danger-zone delete dialog\"." },
        limit: { type: "number", description: "Max components to suggest (default 10)." },
      },
      required: ["task"],
    },
    handler: toolPlan,
  },
];
const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

// ---------------------------------------------------------------------------
// JSON-RPC over stdio
// ---------------------------------------------------------------------------
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\n"); }
function result(id, res) { send({ jsonrpc: "2.0", id, result: res }); }
function error(id, code, message) { send({ jsonrpc: "2.0", id, error: { code, message } }); }

function handleRequest(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    switch (method) {
      case "initialize": {
        const protocolVersion = params?.protocolVersion || DEFAULT_PROTOCOL;
        return result(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "coss-ui-mcp", version: VERSION },
          instructions:
            "coss ui design-context server. Call coss_plan with a screen description to get a component shortlist, coss_search to find a component, coss_get_component for full props/usage, and coss_theme for tokens/fonts. Prefer these tools over guessing coss ui APIs.",
        });
      }
      case "notifications/initialized":
      case "initialized":
        return; // notification, no response
      case "ping":
        return result(id, {});
      case "tools/list":
        return result(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case "tools/call": {
        const tool = TOOL_MAP.get(params?.name);
        if (!tool) return error(id, -32602, `Unknown tool: ${params?.name}`);
        let text;
        try {
          text = tool.handler(params?.arguments || {});
        } catch (e) {
          return result(id, { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true });
        }
        return result(id, { content: [{ type: "text", text: String(text) }] });
      }
      // Advertise none of these, but answer politely if a client probes them.
      case "resources/list":
        return result(id, { resources: [] });
      case "resources/templates/list":
        return result(id, { resourceTemplates: [] });
      case "prompts/list":
        return result(id, { prompts: [] });
      default:
        if (isNotification) return; // ignore unknown notifications
        return error(id, -32601, `Method not found: ${method}`);
    }
  } catch (e) {
    if (!isNotification) error(id, -32603, `Internal error: ${e.message}`);
    else log("notification error:", e.message);
  }
}

// stdin reader: newline-delimited JSON, tolerant of partial chunks
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log("failed to parse line:", line.slice(0, 200));
      continue;
    }
    if (Array.isArray(msg)) msg.forEach(handleRequest); // JSON-RPC batch
    else handleRequest(msg);
  }
});
process.stdin.on("end", () => process.exit(0));

// Fail fast with a clear message if the snapshot is missing.
try {
  const idx = loadIndex();
  log(`ready — ${idx.counts.components} components, ${idx.counts.hooks} hooks, ${idx.counts.overview} guides (synced ${idx.generatedAt}). ${TOOLS.length} tools.`);
} catch (e) {
  log("WARNING:", e.message);
}
