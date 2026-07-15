#!/usr/bin/env node
/**
 * smoke.mjs — drive the MCP server over stdio like a real client would.
 * Sends initialize -> initialized -> tools/list -> a few tools/call, prints results.
 * Usage: npm run smoke (or `node scripts/smoke.mjs`, `bun scripts/smoke.mjs`, etc.)
 */
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER = resolve(__dirname, "..", "server.mjs");

// process.execPath so this works under whatever runtime launched smoke.mjs (node, bun, deno, ...)
const child = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "inherit"] });

const pending = new Map();
let buf = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});

let idc = 0;
function rpc(method, params) {
  const id = ++idc;
  return new Promise((res) => {
    pending.set(id, res);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
}
const line = (s) => console.log("\n" + "=".repeat(70) + "\n" + s + "\n" + "=".repeat(70));

const preview = (r, n = 700) => {
  const t = r.result?.content?.[0]?.text ?? JSON.stringify(r.result || r.error);
  return t.length > n ? t.slice(0, n) + `\n… [${t.length} chars total]` : t;
};

const run = async () => {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } });
  line("initialize"); console.log(JSON.stringify(init.result, null, 2));
  notify("notifications/initialized");

  const tools = await rpc("tools/list");
  line("tools/list"); console.log(tools.result.tools.map((t) => `- ${t.name}: ${t.description.slice(0, 70)}…`).join("\n"));

  line("coss_plan (settings page)");
  console.log(preview(await rpc("tools/call", { name: "coss_plan", arguments: { task: "a settings page with tabs, a profile form, and a danger-zone delete confirmation dialog" } }), 1200));

  line("coss_search 'date range picker'");
  console.log(preview(await rpc("tools/call", { name: "coss_search", arguments: { query: "date range picker" } })));

  line("coss_get_component 'button' (header only)");
  console.log(preview(await rpc("tools/call", { name: "coss_get_component", arguments: { slug: "button" } }), 500));

  line("coss_theme (summary)");
  console.log(preview(await rpc("tools/call", { name: "coss_theme", arguments: {} }), 900));

  line("error path: unknown tool + missing slug");
  console.log(preview(await rpc("tools/call", { name: "nope", arguments: {} })));
  console.log(preview(await rpc("tools/call", { name: "coss_get_component", arguments: { slug: "definitely-not-real" } })));

  child.stdin.end();
  process.exit(0);
};
run().catch((e) => { console.error(e); process.exit(1); });
