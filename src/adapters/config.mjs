import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import os from "node:os";
import {
  DEFAULT_AUTO_APPLY_MAX_WORDS,
  DEFAULT_CONTEXT_BUDGET_MS,
  DEFAULT_CONTEXT_MAX_CHARS,
  DEFAULT_LAN_HOSTS,
  DEFAULT_MODEL,
  DEFAULT_MONITOR_PORT,
  DEFAULT_OLLAMA_PORT,
  DEFAULT_OLLAMA_TIMEOUT_MS,
  DEFAULT_PENDING_TTL_MS,
  SCHEMA_VERSION,
} from "../core/types.mjs";

const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RETRY_DELAYS_MS = [10, 25, 50];

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

/**
 * Atomically write UTF-8 text via temp file + renameSync with Windows EPERM/EBUSY retry.
 * @param {string} targetPath
 * @param {string} content
 */
export function atomicWriteFileSync(targetPath, content) {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    let lastErr = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        lastErr = err;
        if (!RETRY_CODES.has(err?.code) || attempt === RETRY_DELAYS_MS.length) {
          throw err;
        }
        sleepSync(RETRY_DELAYS_MS[attempt]);
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
  }
}

export function getPromptTranslatorHome() {
  if (process.env.PROMPT_TRANSLATOR_HOME) {
    return resolve(process.env.PROMPT_TRANSLATOR_HOME);
  }
  return join(os.homedir(), ".prompt-translator");
}

export function getConfigPath(homeDir = getPromptTranslatorHome()) {
  return join(homeDir, "config.json");
}

export function getDefaultUserConfig() {
  return {
    schemaVersion: SCHEMA_VERSION,
    enabled: true,
    model: null,
    hosts: null,
    ollamaPort: null,
    monitorPort: null,
    remoteUrl: null,
    remoteToken: null,
    localAideRoot: "C:\\Users\\Jaydon\\local-aide",
    pendingTtlMs: DEFAULT_PENDING_TTL_MS,
    contextBudgetMs: DEFAULT_CONTEXT_BUDGET_MS,
    contextMaxChars: DEFAULT_CONTEXT_MAX_CHARS,
    ollamaTimeoutMs: DEFAULT_OLLAMA_TIMEOUT_MS,
    reviewMode: "never",
    autoApplyMaxWords: DEFAULT_AUTO_APPLY_MAX_WORDS,
    antigravityPauseStepType: "systemMessage",
    clipboardEnabled: true,
  };
}

function readJsonOptional(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return {};
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Load merged runtime configuration across env, ~/.prompt-translator/config.json,
 * optional C:\Users\Jaydon\local-aide\config.json, and built-in defaults.
 * @param {{ homeDir?: string }} [opts]
 */
export function loadRuntimeConfig(opts = {}) {
  const homeDir = opts.homeDir || getPromptTranslatorHome();
  const cfgPath = getConfigPath(homeDir);
  const defaults = getDefaultUserConfig();
  const userCfg = readJsonOptional(cfgPath);

  const localAideRoot = String(
    process.env.PROMPT_TRANSLATOR_LOCAL_AIDE_ROOT ||
      userCfg.localAideRoot ||
      defaults.localAideRoot
  ).trim();

  const localAideCfg = localAideRoot
    ? readJsonOptional(join(localAideRoot, "config.json"))
    : {};

  const enabled =
    process.env.PROMPT_TRANSLATOR_DISABLED === "1" ||
    process.env.PROMPT_TRANSLATOR_ENABLED === "0"
      ? false
      : userCfg.enabled !== false;

  const model =
    String(
      process.env.PROMPT_TRANSLATOR_MODEL ||
        userCfg.model ||
        process.env.LOCAL_AIDE_MODEL ||
        localAideCfg.model ||
        DEFAULT_MODEL
    ).trim() || DEFAULT_MODEL;

  let hosts;
  if (Array.isArray(userCfg.hosts)) {
    hosts = userCfg.hosts.map((h) => String(h || "").trim()).filter(Boolean);
  } else {
    hosts = [];
    if (Array.isArray(localAideCfg.hosts)) {
      for (const h of localAideCfg.hosts) {
        const s = String(h || "").trim();
        if (s && !hosts.includes(s)) hosts.push(s);
      }
    }
    for (const h of DEFAULT_LAN_HOSTS) {
      if (!hosts.includes(h)) hosts.push(h);
    }
  }

  const ollamaPort = Number(
    userCfg.ollamaPort ?? localAideCfg.ollamaPort ?? DEFAULT_OLLAMA_PORT
  );
  const monitorPort = Number(
    userCfg.monitorPort ?? localAideCfg.monitorPort ?? DEFAULT_MONITOR_PORT
  );

  const rawRemoteUrl = String(
    process.env.PROMPT_TRANSLATOR_OLLAMA_URL ||
      process.env.LOCAL_AIDE_URL ||
      userCfg.remoteUrl ||
      localAideCfg.remoteUrl ||
      ""
  )
    .trim()
    .replace(/\/+$/, "");
  const remoteToken = String(
    process.env.LOCAL_AIDE_TOKEN || userCfg.remoteToken || localAideCfg.remoteToken || ""
  ).trim();
  const remote =
    rawRemoteUrl && /^https?:\/\//i.test(rawRemoteUrl)
      ? { url: rawRemoteUrl, token: remoteToken }
      : null;

  return {
    homeDir,
    configPath: cfgPath,
    localAideRoot,
    enabled,
    model,
    hosts,
    ollamaPort: Number.isFinite(ollamaPort) && ollamaPort > 0 ? ollamaPort : DEFAULT_OLLAMA_PORT,
    monitorPort: Number.isFinite(monitorPort) && monitorPort > 0 ? monitorPort : DEFAULT_MONITOR_PORT,
    remote,
    directOllamaUrl: process.env.PROMPT_TRANSLATOR_OLLAMA_URL
      ? String(process.env.PROMPT_TRANSLATOR_OLLAMA_URL).trim().replace(/\/+$/, "")
      : null,
    pendingTtlMs:
      Number(userCfg.pendingTtlMs) > 0 ? Number(userCfg.pendingTtlMs) : DEFAULT_PENDING_TTL_MS,
    contextBudgetMs:
      Number(userCfg.contextBudgetMs) > 0
        ? Number(userCfg.contextBudgetMs)
        : DEFAULT_CONTEXT_BUDGET_MS,
    contextMaxChars:
      Number(userCfg.contextMaxChars) > 0
        ? Number(userCfg.contextMaxChars)
        : DEFAULT_CONTEXT_MAX_CHARS,
    ollamaTimeoutMs:
      Number(userCfg.ollamaTimeoutMs) > 0
        ? Number(userCfg.ollamaTimeoutMs)
        : DEFAULT_OLLAMA_TIMEOUT_MS,
    reviewMode:
      userCfg.reviewMode === "always" || userCfg.reviewMode === "auto"
        ? userCfg.reviewMode
        : "never",
    autoApplyMaxWords:
      Number(userCfg.autoApplyMaxWords) > 0
        ? Number(userCfg.autoApplyMaxWords)
        : DEFAULT_AUTO_APPLY_MAX_WORDS,
    antigravityPauseStepType:
      userCfg.antigravityPauseStepType === "errorMessage" ? "errorMessage" : "systemMessage",
    clipboardEnabled: userCfg.clipboardEnabled !== false,
    userConfigRaw: { ...defaults, ...userCfg },
  };
}

/**
 * Update specific fields in ~/.prompt-translator/config.json atomically.
 * @param {object} patch
 * @param {{ homeDir?: string }} [opts]
 */
export function updateUserConfig(patch, opts = {}) {
  const homeDir = opts.homeDir || getPromptTranslatorHome();
  const cfgPath = getConfigPath(homeDir);
  const current = { ...getDefaultUserConfig(), ...readJsonOptional(cfgPath) };
  const next = { ...current, ...patch, schemaVersion: SCHEMA_VERSION };
  atomicWriteFileSync(cfgPath, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/**
 * Append a redacted diagnostic error line to logs/last-errors.jsonl (capped at 100KB).
 * @param {string} homeDir
 * @param {object} entry
 */
export function appendErrorLog(homeDir, entry) {
  try {
    const logsDir = join(homeDir, "logs");
    const logPath = join(logsDir, "last-errors.jsonl");
    mkdirSync(logsDir, { recursive: true });
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`;
    let existing = "";
    if (existsSync(logPath)) {
      existing = readFileSync(logPath, "utf8");
      if (Buffer.byteLength(existing, "utf8") > 90 * 1024) {
        const lines = existing.split(/\r?\n/).filter(Boolean);
        existing = `${lines.slice(-100).join("\n")}\n`;
      }
    }
    writeFileSync(logPath, existing + line, "utf8");
  } catch {}
}
