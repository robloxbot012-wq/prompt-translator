import { buildAntigravityFallback, buildCursorFallbackWrapper, buildFallbackMarkerId } from "./fallback-prompt.mjs";
import { evaluateGate } from "./gate.mjs";
import { parsePrompt } from "./prompt-parser.mjs";
import { buildOllamaChatRequest, formatWorkspaceContextSummary, validateAndRepairTranslation } from "./prompt-contract.mjs";
import { renderAutoApplyPreview, renderCursorFallbackMessage, renderPausePreview } from "./renderer.mjs";
import { normalizeExact } from "./similarity.mjs";
import { SCHEMA_VERSION, sha256Tag } from "./types.mjs";

/**
 * Pure turn orchestrator wiring gating, workspace grounding, lockout checks,
 * local qwen4 translation, clipboard copy, pending persistence, and fallback.
 *
 * @param {import("./types.mjs").HookRequest} request
 * @param {{
 *   nowMs: () => number,
 *   getConfig: () => { enabled: boolean, model: string, pendingTtlMs: number, dryRun?: boolean },
 *   loadPending: (request: import("./types.mjs").HookRequest, nowMs: number) => import("./types.mjs").PendingRecord[],
 *   savePending: (record: import("./types.mjs").PendingRecord) => void,
 *   consumePending: (record: import("./types.mjs").PendingRecord) => void,
 *   collectContext: (request: import("./types.mjs").HookRequest, parsed: import("./types.mjs").ParsedPrompt) => Promise<import("./types.mjs").WorkspaceContext | null>,
 *   checkLockout: () => Promise<{ locked: boolean, code: string | null, reason: string | null }>,
 *   callOllama: (payload: object) => Promise<{ ok: true, content: string, model: string, endpointMode: string, elapsedMs: number } | { ok: false, code: string, reason: string }>,
 *   copyClipboard: (text: string) => Promise<import("./types.mjs").ClipboardResult>,
 *   makeRecordId: (nowMs: number) => string,
 *   scopeKeys: (request: import("./types.mjs").HookRequest) => { convKey: string | null, wsKey: string | null }
 * }} ports
 * @returns {Promise<import("./types.mjs").HookAction>}
 */
export async function runTurn(request, ports) {
  const nowMs = ports.nowMs();
  const config = ports.getConfig();
  const parsed = parsePrompt(request.rawPrompt);

  if (request.editor === "antigravity" && request.invocationNum !== 0) {
    return { kind: "pass_through", reason: "non_zero_invocation" };
  }
  if (config.enabled === false) {
    return { kind: "pass_through", reason: "disabled" };
  }
  if (!parsed.trimmed) {
    return { kind: "pass_through", reason: "empty_prompt" };
  }

  const pendingCandidates =
    request.editor === "cli" ? [] : ports.loadPending(request, nowMs);

  const decision = evaluateGate(request, parsed, pendingCandidates, config);
  if (decision.action === "pass_through") {
    if (decision.matchedRecord && !config.dryRun) {
      ports.consumePending(decision.matchedRecord);
    }
    return { kind: "pass_through", reason: decision.reason };
  }

  // Collect bounded read-only workspace context BEFORE lockout check so
  // zero-key active-model fallbacks remain grounded in repo structure.
  const workspaceContext = await ports.collectContext(request, parsed);

  const buildFallbackAction = async (unavailableCode, unavailableReason) => {
    const workspaceSummary = formatWorkspaceContextSummary(workspaceContext);

    if (request.editor === "antigravity") {
      const fb = buildAntigravityFallback({
        rawPrompt: request.rawPrompt,
        unavailableReason,
        workspaceContext,
        reviewMode: config.reviewMode,
      });
      if (!config.dryRun && config.reviewMode !== "never") {
        const keys = ports.scopeKeys(request);
        if (keys.convKey) {
          ports.savePending({
            schemaVersion: SCHEMA_VERSION,
            id: ports.makeRecordId(nowMs),
            kind: "antigravity_fallback_awaiting_approval",
            editor: "antigravity",
            convKey: keys.convKey,
            wsKey: null,
            createdAtMs: nowMs,
            expiresAtMs: nowMs + config.pendingTtlMs,
            rawPrompt: request.rawPrompt,
            rawPromptHash: sha256Tag(normalizeExact(request.rawPrompt)),
            rewrittenPrompt: "",
            rewrittenPromptHash: "",
            rewrittenWithoutExplanations: "",
            fallbackMarkerId: null,
          });
        }
      }
      return {
        kind: "fallback_active_model",
        unavailableCode,
        unavailableReason,
        workspaceSummary,
        systemInstruction: fb.systemInstruction,
        userMarkdown: fb.userMarkdown,
        plainText: fb.plainText,
        clipboard: null,
        wrapperText: null,
      };
    }

    if (request.editor === "cursor") {
      if (config.reviewMode === "never") {
        const fbDirect = buildAntigravityFallback({
          rawPrompt: request.rawPrompt,
          unavailableReason,
          workspaceContext,
          reviewMode: "never",
        });
        if (!config.dryRun) {
          const keys = ports.scopeKeys(request);
          ports.savePending({
            schemaVersion: SCHEMA_VERSION,
            id: ports.makeRecordId(nowMs),
            kind: "cursor_auto_handoff",
            editor: "cursor",
            convKey: keys.convKey,
            wsKey: keys.wsKey,
            createdAtMs: nowMs,
            expiresAtMs: nowMs + 120_000,
            rawPrompt: request.rawPrompt,
            rawPromptHash: sha256Tag(normalizeExact(request.rawPrompt)),
            rewrittenPrompt: fbDirect.systemInstruction,
            rewrittenPromptHash: sha256Tag(unavailableReason),
            rewrittenWithoutExplanations: "",
            fallbackMarkerId: null,
          });
        }
        return { kind: "pass_through", reason: `fallback_auto_passthrough:${unavailableCode}` };
      }

      const markerId = buildFallbackMarkerId(request.rawPrompt, nowMs);
      const { wrapperText } = buildCursorFallbackWrapper({
        rawPrompt: request.rawPrompt,
        unavailableReason,
        workspaceContext,
        markerId,
      });
      const clipboard = config.dryRun
        ? { ok: false, method: "dry_run", error: "dry run skipped clipboard" }
        : await ports.copyClipboard(wrapperText);
      if (!config.dryRun) {
        const keys = ports.scopeKeys(request);
        ports.savePending({
          schemaVersion: SCHEMA_VERSION,
          id: ports.makeRecordId(nowMs),
          kind: "cursor_fallback_wrapper",
          editor: "cursor",
          convKey: keys.convKey,
          wsKey: keys.wsKey,
          createdAtMs: nowMs,
          expiresAtMs: nowMs + config.pendingTtlMs,
          rawPrompt: request.rawPrompt,
          rawPromptHash: sha256Tag(normalizeExact(request.rawPrompt)),
          rewrittenPrompt: wrapperText,
          rewrittenPromptHash: sha256Tag(normalizeExact(wrapperText)),
          rewrittenWithoutExplanations: wrapperText,
          fallbackMarkerId: markerId,
        });
      }
      const userMessage = renderCursorFallbackMessage({
        unavailableReason,
        wrapperText,
        clipboard,
      });
      return {
        kind: "fallback_active_model",
        unavailableCode,
        unavailableReason,
        workspaceSummary,
        systemInstruction: null,
        userMarkdown: userMessage,
        plainText: userMessage,
        clipboard,
        wrapperText,
      };
    }

    const fb = buildAntigravityFallback({
      rawPrompt: request.rawPrompt,
      unavailableReason,
      workspaceContext,
    });
    return {
      kind: "fallback_active_model",
      unavailableCode,
      unavailableReason,
      workspaceSummary,
      systemInstruction: fb.systemInstruction,
      userMarkdown: fb.userMarkdown,
      plainText: fb.plainText,
      clipboard: null,
      wrapperText: null,
    };
  };

  const lockout = await ports.checkLockout();
  if (lockout.locked) {
    return buildFallbackAction(
      lockout.code || "locked_out",
      lockout.reason || "Local qwen4 is locked out"
    );
  }

  const reqBody = buildOllamaChatRequest({
    parsedPrompt: parsed,
    workspaceContext,
    model: config.model,
  });

  const startMs = ports.nowMs();
  const backend = await ports.callOllama(reqBody);
  if (!backend.ok) {
    return buildFallbackAction(backend.code, backend.reason);
  }

  const validated = validateAndRepairTranslation(
    backend.content,
    parsed,
    workspaceContext,
    { autoApplyMaxWords: config.autoApplyMaxWords }
  );
  if (!validated.ok) {
    return buildFallbackAction(validated.code, validated.reason);
  }

  const { translation } = validated;
  if (!translation.needsTranslation) {
    return { kind: "pass_through", reason: "ai_no_translation_needed" };
  }
  if (translation.unchanged) {
    return { kind: "pass_through", reason: "unchanged_prompt" };
  }

  const latencyMs = backend.elapsedMs || Math.max(1, ports.nowMs() - startMs);

  const shouldAutoApply =
    config.reviewMode === "never" ||
    (config.reviewMode === "auto" && translation.needsUserReview === false);

  if (shouldAutoApply) {
    const autoRendered = renderAutoApplyPreview({
      translation,
      model: backend.model || config.model,
      latencyMs,
    });
    if (request.editor === "cursor" && !config.dryRun) {
      const keys = ports.scopeKeys(request);
      ports.savePending({
        schemaVersion: SCHEMA_VERSION,
        id: ports.makeRecordId(nowMs),
        kind: "cursor_auto_handoff",
        editor: "cursor",
        convKey: keys.convKey,
        wsKey: keys.wsKey,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + 120_000,
        rawPrompt: request.rawPrompt,
        rawPromptHash: sha256Tag(normalizeExact(request.rawPrompt)),
        rewrittenPrompt: autoRendered.systemInstruction,
        rewrittenPromptHash: sha256Tag(normalizeExact(translation.rewrittenPrompt)),
        rewrittenWithoutExplanations: translation.rewrittenWithoutExplanations,
        fallbackMarkerId: null,
      });
    }
    return {
      kind: "auto_apply_translation",
      translation,
      systemInstruction: autoRendered.systemInstruction,
      previewMarkdown: autoRendered.markdown,
      previewPlainText: autoRendered.plainText,
      model: backend.model || config.model,
      endpointMode: backend.endpointMode || "local",
      latencyMs,
    };
  }

  const clipboard = config.dryRun
    ? { ok: false, method: "dry_run", error: "dry run skipped clipboard" }
    : await ports.copyClipboard(translation.rewrittenPrompt);

  if (!config.dryRun && (request.editor === "antigravity" || request.editor === "cursor")) {
    const keys = ports.scopeKeys(request);
    ports.savePending({
      schemaVersion: SCHEMA_VERSION,
      id: ports.makeRecordId(nowMs),
      kind: "translation",
      editor: request.editor,
      convKey: keys.convKey,
      wsKey: keys.wsKey,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + config.pendingTtlMs,
      rawPrompt: request.rawPrompt,
      rawPromptHash: sha256Tag(normalizeExact(request.rawPrompt)),
      rewrittenPrompt: translation.rewrittenPrompt,
      rewrittenPromptHash: sha256Tag(normalizeExact(translation.rewrittenPrompt)),
      rewrittenWithoutExplanations: translation.rewrittenWithoutExplanations,
      fallbackMarkerId: null,
    });
  }

  const rendered = renderPausePreview({
    translation,
    clipboard,
    model: backend.model || config.model,
    latencyMs,
  });

  return {
    kind: "pause_with_preview",
    translation,
    clipboard,
    previewMarkdown: rendered.markdown,
    previewPlainText: rendered.plainText,
    model: backend.model || config.model,
    endpointMode: backend.endpointMode || "local",
    latencyMs,
  };
}
