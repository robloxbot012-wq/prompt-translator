#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateGate } from "../core/gate.mjs";
import { runTurn } from "../core/orchestrator.mjs";
import { parsePrompt } from "../core/prompt-parser.mjs";
import { copyToClipboard } from "../adapters/clipboard-win.mjs";
import { loadRuntimeConfig, updateUserConfig } from "../adapters/config.mjs";
import {
  inspectInstallStatus,
  installHooks,
  uninstallHooks,
} from "../adapters/installer.mjs";
import { checkLockout, httpJson } from "../adapters/lockout.mjs";
import { callOllamaChat, resolveOllamaEndpoint } from "../adapters/ollama-client.mjs";
import { computeScopeKeys, createPendingStore } from "../adapters/state-store.mjs";
import { collectWorkspaceContext } from "../adapters/workspace-context.mjs";

function parseArgs(argv) {
  const positional = [];
  const flags = new Set();
  const values = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (["node", "cwd", "editor", "simulate-lockout"].includes(key) && i + 1 < argv.length) {
        values.set(key, argv[i + 1]);
        i += 1;
      } else {
        flags.add(key);
      }
    } else {
      positional.push(a);
    }
  }
  return { command: positional[0] || "help", rest: positional.slice(1), flags, values };
}

function testHookCommandViaCmd(command, stdinObj, cwd) {
  return new Promise((resolvePromise) => {
    const child = spawn("cmd.exe", ["/d", "/c", command], {
      cwd,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      resolvePromise({ ok: false, error: "timeout" });
    }, 5000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({ ok: false, error: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(stdout.trim());
        resolvePromise({ ok: code === 0, exitCode: code, parsed, stderr: stderr.trim() });
      } catch (err) {
        resolvePromise({ ok: false, exitCode: code, error: `Invalid stdout JSON: ${err.message}`, stdout, stderr });
      }
    });
    child.stdin.end(JSON.stringify(stdinObj));
  });
}

async function runDoctor({ checkClipboard }) {
  const cfg = loadRuntimeConfig();
  const status = inspectInstallStatus();
  const store = createPendingStore(cfg.homeDir);
  const checks = [];

  const major = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node_version",
    ok: major >= 22,
    detail: `v${process.versions.node} at ${process.execPath}`,
  });

  // Pending directory writability check
  let writable = false;
  try {
    mkdirSync(store.pendingDir, { recursive: true });
    const probe = join(store.pendingDir, `.doctor-probe-${process.pid}.tmp`);
    writeFileSync(probe, "ok", "utf8");
    unlinkSync(probe);
    writable = true;
  } catch {}
  checks.push({ name: "state_dir_writable", ok: writable, detail: store.pendingDir });

  // Antigravity hook check
  if (status.antigravity.installed && status.antigravity.command) {
    const res = await testHookCommandViaCmd(
      status.antigravity.command,
      { invocationNum: 1, lastUserInput: "doctor ping" },
      status.antigravity.pluginDir
    );
    const valid = res.ok && JSON.stringify(res.parsed) === "{}";
    checks.push({
      name: "antigravity_hook_cmd",
      ok: valid,
      detail: valid ? status.antigravity.command : JSON.stringify(res),
    });
  } else {
    checks.push({
      name: "antigravity_hook_cmd",
      ok: false,
      detail: "Antigravity plugin not installed",
    });
  }

  // Cursor hook check + guard-read-hook coexistence
  if (status.cursor.installed && status.cursor.command) {
    const res = await testHookCommandViaCmd(
      status.cursor.command,
      { prompt: "/raw doctor ping" },
      process.cwd()
    );
    const valid = res.ok && res.parsed?.continue === true;
    checks.push({
      name: "cursor_hook_cmd",
      ok: valid,
      detail: valid ? status.cursor.command : JSON.stringify(res),
    });
    checks.push({
      name: "cursor_guard_read_hook_order",
      ok: status.cursor.guardReadHookFirst,
      detail: status.cursor.guardReadHookPresent
        ? "guard-read-hook.mjs present before prompt-translator"
        : "guard-read-hook.mjs not present",
    });
  } else {
    checks.push({
      name: "cursor_hook_cmd",
      ok: false,
      detail: "Cursor beforeSubmitPrompt hook not installed",
    });
  }

  // Lockout check (never calls /api/chat)
  const lockout = await checkLockout(cfg);
  checks.push({
    name: "lockout_check",
    ok: true,
    detail: lockout.locked ? `locked (${lockout.code}): ${lockout.reason}` : "unlocked",
  });

  if (!lockout.locked) {
    const endpoint = await resolveOllamaEndpoint(cfg);
    if (endpoint) {
      const tags = await httpJson(`${endpoint.baseUrl}/api/tags`, {
        headers: endpoint.headers,
        timeoutMs: 1200,
      });
      const models = Array.isArray(tags.json?.models) ? tags.json.models.map((m) => m.name) : [];
      const hasModel = models.some((m) => m === cfg.model || m.startsWith(`${cfg.model}:`));
      checks.push({
        name: "ollama_endpoint",
        ok: tags.ok,
        detail: `${endpoint.mode} (${endpoint.baseUrl}); model=${cfg.model}; found=${hasModel}`,
      });
    } else {
      checks.push({
        name: "ollama_endpoint",
        ok: true,
        detail: "no Ollama endpoint reachable right now (zero-key fallback active)",
      });
    }
  }

  // Clipboard tools check
  const hasClip =
    process.platform !== "win32" ||
    spawnSync("where.exe", ["clip.exe"], { windowsHide: true }).status === 0;
  let clipTestDetail = hasClip ? "clip.exe available" : "clip.exe missing";
  let clipOk = hasClip;
  if (checkClipboard) {
    const testWrite = await copyToClipboard("prompt-translator doctor clipboard test");
    clipOk = testWrite.ok;
    clipTestDetail = `${testWrite.method}: ${testWrite.ok ? "write succeeded" : testWrite.error}`;
  }
  checks.push({ name: "clipboard", ok: clipOk, detail: clipTestDetail });

  // Recent errors
  const errLogPath = join(cfg.homeDir, "logs", "last-errors.jsonl");
  let recentErrors = [];
  if (existsSync(errLogPath)) {
    try {
      recentErrors = readFileSync(errLogPath, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-5)
        .map((line) => JSON.parse(line));
    } catch {}
  }

  return {
    ok: checks.every((c) => c.ok),
    enabled: cfg.enabled,
    activePendingCount: store.countActivePending(),
    checks,
    recentErrors,
  };
}

async function runTranslateCli(promptText, flags, values) {
  const cfg = loadRuntimeConfig();
  if (values.has("simulate-lockout")) {
    process.env.LOCAL_AIDE_FORCE_TRAINING = "1";
  }

  const editor = values.get("editor") || "cli";
  const cwd = values.get("cwd") || process.cwd();
  const store = createPendingStore(cfg.homeDir);

  const request = {
    editor,
    conversationId: "cli-session",
    workspaceRoot: cwd,
    cwd,
    rawPrompt: promptText,
    invocationNum: 0,
    modelName: "cli",
    forceTranslate: flags.has("force"),
  };

  const parsed = parsePrompt(promptText);
  const gateDecision = evaluateGate(request, parsed, [], { enabled: cfg.enabled });

  const cliConfig = {
    ...cfg,
    enabled: true,
    dryRun: !flags.has("copy"),
  };

  const action = await runTurn(request, {
    nowMs: () => Date.now(),
    getConfig: () => cliConfig,
    loadPending: () => [],
    savePending: () => {},
    consumePending: () => {},
    collectContext: (req, p) =>
      collectWorkspaceContext(req, p, {
        budgetMs: cfg.contextBudgetMs,
        maxChars: cfg.contextMaxChars,
      }),
    checkLockout: () => checkLockout(cfg),
    callOllama: (body) => callOllamaChat(cfg, body),
    copyClipboard: (text) =>
      flags.has("copy")
        ? copyToClipboard(text)
        : Promise.resolve({ ok: false, method: "cli_no_copy", error: "pass --copy to copy" }),
    makeRecordId: (nowMs) => store.makeRecordId(nowMs),
    scopeKeys: (req) => computeScopeKeys(req),
  });

  return {
    gateAction: gateDecision.action,
    gateReason: gateDecision.reason,
    naturalWordCount: parsed.naturalWordCount,
    action,
  };
}

async function main() {
  const { command, rest, flags, values } = parseArgs(process.argv.slice(2));
  const jsonOut = flags.has("json");

  if (command === "install") {
    const res = installHooks({
      antigravity: !flags.has("cursor-only"),
      cursor: !flags.has("antigravity-only"),
      nodeExe: values.get("node"),
      dryRun: flags.has("dry-run"),
    });
    console.log(jsonOut ? JSON.stringify(res, null, 2) : `Installed hooks. Antigravity=${res.antigravity.installed} Cursor=${res.cursor.installed}`);
    return;
  }

  if (command === "uninstall") {
    const res = uninstallHooks({
      antigravity: !flags.has("cursor-only"),
      cursor: !flags.has("antigravity-only"),
      purgeState: flags.has("purge-state"),
    });
    console.log(jsonOut ? JSON.stringify(res, null, 2) : `Uninstalled. AntigravityRemoved=${res.antigravityRemoved} CursorRemoved=${res.cursorRemoved}`);
    return;
  }

  if (command === "enable" || command === "disable") {
    const enabled = command === "enable";
    const next = updateUserConfig({ enabled });
    console.log(jsonOut ? JSON.stringify({ enabled: next.enabled }, null, 2) : `Prompt Translator ${enabled ? "enabled" : "disabled"}.`);
    return;
  }

  if (command === "status") {
    const cfg = loadRuntimeConfig();
    const store = createPendingStore(cfg.homeDir);
    const status = inspectInstallStatus();
    const lockout = await checkLockout(cfg);
    const out = { ...status, activePendingCount: store.countActivePending(), lockout };
    console.log(jsonOut ? JSON.stringify(out, null, 2) : JSON.stringify(out, null, 2));
    return;
  }

  if (command === "doctor") {
    const report = await runDoctor({ checkClipboard: flags.has("check-clipboard") });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (command === "translate") {
    const text = rest.join(" ");
    if (!text) {
      console.error("Usage: prompt-translator translate \"<prompt>\" [--cwd <dir>] [--copy] [--json] [--force]");
      process.exitCode = 1;
      return;
    }
    const res = await runTranslateCli(text, flags, values);
    if (jsonOut) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.action.kind === "pause_with_preview" || res.action.kind === "auto_apply_translation") {
      console.log(res.action.previewPlainText);
    } else if (res.action.kind === "fallback_active_model") {
      console.log(res.action.plainText);
      if (res.action.workspaceSummary) console.log(`\n${res.action.workspaceSummary}`);
    } else {
      console.log(`Pass-through (${res.action.reason})`);
    }
    return;
  }

  console.log(
    "Commands: install | uninstall | enable | disable | status | doctor | translate \"<prompt>\""
  );
}

main().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exitCode = 1;
});
