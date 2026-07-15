#!/usr/bin/env node
/**
 * sync.mjs — Snapshot the coss ui docs into ./data for the MCP server.
 *
 * coss ui publishes LLM-friendly markdown at https://coss.com/ui/llms.txt
 * (an index of every component/hook/overview doc, each available as a `.md`
 * file). This script:
 *   1. Fetches the llms.txt index.
 *   2. Downloads every referenced `.md` doc.
 *   3. Parses frontmatter + install command + component CSS tokens.
 *   4. Writes ./data/docs/**.md, ./data/index.json, ./data/meta.json.
 *
 * Re-run any time coss ui updates: `npm run sync`, `node scripts/sync.mjs`, or
 * equivalent for your package manager/runtime. Zero dependencies.
 */

import { mkdir, writeFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const DATA_DIR = join(ROOT, "data");
const DOCS_DIR = join(DATA_DIR, "docs");

const BASE = "https://coss.com/ui";
const INDEX_URL = `${BASE}/llms.txt`;
const CONCURRENCY = 8;

// Docs referenced by the site but not always listed in llms.txt. We probe for
// them so the theme/token tooling has the full styling guide available.
const EXTRA_DOCS = [
  { section: "overview", slug: "styling", name: "Styling", url: `${BASE}/docs/styling.md`,
    description: "The color-token system (shadcn/ui CSS variables), fonts, opaque borders, and full @theme block." },
];

function log(...a) { console.error("[sync]", ...a); }

async function fetchText(url) {
  const res = await fetch(url, { headers: { "user-agent": "coss-ui-mcp/sync" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return await res.text();
}

/** Parse the llms.txt index into structured entries. */
function parseIndex(md) {
  const lines = md.split(/\r?\n/);
  const entries = [];
  const linkRe = /^- \[(.+?)\]\((https?:\/\/[^)]+\.md)\)(?::\s*(.*))?$/;
  for (const line of lines) {
    const m = line.match(linkRe);
    if (!m) continue;
    const [, name, url, description = ""] = m;
    let section = "overview";
    if (url.includes("/components/")) section = "components";
    else if (url.includes("/hooks/")) section = "hooks";
    // slug = filename without extension; map the overview index -> "introduction"
    let slug = url.split("/").pop().replace(/\.md$/, "");
    if (slug === "index") slug = "introduction";
    entries.push({ section, slug, name, description: description.trim(), url });
  }
  return entries;
}

/** Pull the YAML-ish frontmatter title/description if present. */
function parseFrontmatter(md) {
  const m = md.match(/^---\n([\s\S]*?)\n---/);
  const out = {};
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^(\w[\w-]*):\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  return out;
}

/** Extract the shadcn CLI install command + registry id, if any. */
function parseInstall(md) {
  // e.g. `npx shadcn@latest add @coss/button`
  const cli = md.match(/npx\s+shadcn@?[\w.-]*\s+add\s+(@coss\/[\w-]+)/);
  if (cli) return { install: cli[0].trim(), registry: cli[1] };
  return { install: null, registry: null };
}

/** Extract component-scoped CSS custom properties from `@theme inline {}` blocks. */
function parseTokens(md) {
  const tokens = new Set();
  const themeBlocks = md.matchAll(/@theme[^\{]*\{([\s\S]*?)\}/g);
  for (const b of themeBlocks) {
    for (const v of b[1].matchAll(/(--[\w-]+)\s*:/g)) tokens.add(v[1]);
  }
  // also bare var(--foo) references used in the doc
  for (const v of md.matchAll(/var\((--[\w-]+)/g)) tokens.add(v[1]);
  return [...tokens].sort();
}

/** Build a lightweight keyword bag for search. */
function keywordsFor(entry, md) {
  const bag = new Set();
  const add = (s) => (s || "").toLowerCase().split(/[^a-z0-9]+/).forEach((w) => w.length > 2 && bag.add(w));
  add(entry.name);
  add(entry.slug.replace(/-/g, " "));
  add(entry.description);
  // section-level headings in the doc (## Foo) give useful synonyms
  for (const h of md.matchAll(/^#{2,3}\s+(.+)$/gm)) add(h[1]);
  return [...bag];
}

async function mapLimit(items, limit, fn) {
  const results = [];
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  log(`fetching index: ${INDEX_URL}`);
  const indexMd = await fetchText(INDEX_URL);
  const entries = parseIndex(indexMd);
  // merge in known extras that aren't listed in llms.txt (skip dupes)
  for (const extra of EXTRA_DOCS) {
    if (!entries.some((e) => e.url === extra.url)) entries.push(extra);
  }
  log(`found ${entries.length} docs (incl. ${EXTRA_DOCS.length} probed extras)`);

  // clean docs dir for a fresh snapshot
  await rm(DOCS_DIR, { recursive: true, force: true });
  await mkdir(DOCS_DIR, { recursive: true });

  const items = await mapLimit(entries, CONCURRENCY, async (e) => {
    try {
      const md = await fetchText(e.url);
      const fm = parseFrontmatter(md);
      const { install, registry } = parseInstall(md);
      const docPath = `${e.section}/${e.slug}.md`;
      await mkdir(join(DOCS_DIR, e.section), { recursive: true });
      await writeFile(join(DOCS_DIR, docPath), md, "utf8");
      return {
        section: e.section,
        slug: e.slug,
        name: fm.title || e.name,
        description: e.description || fm.description || "",
        url: e.url,
        docPath,
        install,
        registry,
        tokens: e.section === "components" ? parseTokens(md) : [],
        keywords: keywordsFor(e, md),
        bytes: Buffer.byteLength(md),
      };
    } catch (err) {
      log(`WARN ${e.url}: ${err.message}`);
      return null;
    }
  });

  const ok = items.filter(Boolean);
  const index = {
    source: BASE,
    generatedAt: new Date().toISOString(),
    counts: {
      total: ok.length,
      components: ok.filter((i) => i.section === "components").length,
      hooks: ok.filter((i) => i.section === "hooks").length,
      overview: ok.filter((i) => i.section === "overview").length,
    },
    items: ok.sort((a, b) => (a.section + a.slug).localeCompare(b.section + b.slug)),
  };

  await writeFile(join(DATA_DIR, "index.json"), JSON.stringify(index, null, 2), "utf8");
  await writeFile(
    join(DATA_DIR, "meta.json"),
    JSON.stringify({ source: BASE, generatedAt: index.generatedAt, counts: index.counts }, null, 2),
    "utf8"
  );
  log(`wrote data/index.json (${index.counts.components} components, ${index.counts.hooks} hooks, ${index.counts.overview} overview)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
