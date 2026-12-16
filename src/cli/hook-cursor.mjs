import { runTurn } from "../core/orchestrator.mjs";
import { redactSecrets } from "../core/redactor.mjs";
import { copyToClipboard } from "../adapters/clipboard-win.mjs";
import { appendErrorLog, loadRuntimeConfig } from "../adapters/config.mjs";
import { encodeCursorOutput, parseCursorInput } from "../adapters/editor-cursor.mjs";
import { checkLockout } from "../adapters/lockout.mjs";
import { callOllamaChat } from "../adapters/ollama-client.mjs";
import { computeScopeKeys, createPendingStore } from "../adapters/state-store.mjs";
import { collectWorkspaceContext } from "../adapters/workspace-context.mjs";

if (process.argv.includes("--health-check")) {
  process.stdout.write('{"continue":true}\n');
  process.exit(0);
}

let rawStdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rawStdin += chunk;
});

process.stdin.on("end", async () => {
  let homeDir = null;
  try {
    const config = loadRuntimeConfig();
    homeDir = config.homeDir;
    const request = parseCursorInput(rawStdin);
    const store = createPendingStore(config.homeDir);

    const action = await runTurn(request, {
      nowMs: () => Date.now(),
      getConfig: () => config,
      loadPending: (req, nowMs) => store.loadPending(req, nowMs),
      savePending: (rec) => store.savePending(rec),
      consumePending: (rec) => store.consumePending(rec),
      collectContext: (req, parsed) =>
        collectWorkspaceContext(req, parsed, {
          budgetMs: config.contextBudgetMs,
          maxChars: config.contextMaxChars,
        }),
      checkLockout: () => checkLockout(config),
      callOllama: (body) => callOllamaChat(config, body),
      copyClipboard: (text) =>
        config.clipboardEnabled
          ? copyToClipboard(text)
          : Promise.resolve({ ok: false, method: "disabled", error: "clipboard disabled" }),
      makeRecordId: (nowMs) => store.makeRecordId(nowMs),
      scopeKeys: (req) => computeScopeKeys(req),
    });

    // Log non-crash local AI failures
    if (action.kind === "fallback_active_model") {
      appendErrorLog(config.homeDir, {
        hook: "cursor",
        code: action.unavailableCode,
        reason: action.unavailableReason,
        model: config.model,
        promptLen: request.rawPrompt.length,
      });
    }
    if (action.kind === "pass_through" && typeof action.reason === "string" && action.reason.startsWith("fallback_auto_passthrough:")) {
      appendErrorLog(config.homeDir, {
        hook: "cursor",
        code: action.reason.split(":")[1] || "fallback",
        reason: action.reason,
        model: config.model,
        promptLen: request.rawPrompt.length,
      });
    }

    const out = encodeCursorOutput(action);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    if (homeDir) {
      appendErrorLog(homeDir, {
        hook: "cursor",
        error: redactSecrets(err?.stack || err?.message || String(err)),
      });
    }
    process.stdout.write('{"continue":true}\n');
  }
  process.exit(0);
});
