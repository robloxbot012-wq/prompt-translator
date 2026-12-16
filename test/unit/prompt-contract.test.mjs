import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildOllamaChatRequest,
  validateAndRepairTranslation,
} from "../../src/core/prompt-contract.mjs";
import { parsePrompt } from "../../src/core/prompt-parser.mjs";

describe("prompt-contract", () => {
  it("builds streaming think=false request with code block previews and strict schema", () => {
    const parsed = parsePrompt("/plan check @train.py\n```python\nprint('hi')\n```");
    const req = buildOllamaChatRequest({
      parsedPrompt: parsed,
      workspaceContext: {
        workspaceRoot: "c:\\repo",
        repoName: "repo",
        gitBranch: "main",
        gitStatusShort: [" M train.py"],
        topLevelEntries: ["train.py"],
        manifestHint: null,
        overviewSource: null,
        overviewExcerpt: null,
        referencedFiles: [],
        observedPaths: ["train.py"],
        elapsedMs: 12,
        budgetTruncated: false,
      },
      model: "qwen4-35b-a3b:iq4xs",
    });

    assert.equal(req.think, false);
    assert.equal(req.stream, true);
    assert.equal(req.format.additionalProperties, false);
    assert.ok(req.messages[1].content.includes("[[CODE_BLOCK_1]]"));
    assert.ok(req.messages[1].content.includes('<code_block_preview id="[[CODE_BLOCK_1]]">'));
  });

  it("restores code blocks, leading slash commands, @ mentions, and splices missing inline explanations", () => {
    const raw = "/plan fix generalization in @train.py\n```py\nx = 1\n```";
    const parsed = parsePrompt(raw);
    const ctx = {
      workspaceRoot: "c:\\repo",
      repoName: "repo",
      gitBranch: "main",
      gitStatusShort: [],
      topLevelEntries: ["train.py"],
      manifestHint: null,
      overviewSource: null,
      overviewExcerpt: null,
      referencedFiles: [],
      observedPaths: ["train.py"],
      elapsedMs: 5,
      budgetTruncated: false,
    };

    const rawModelOutput = JSON.stringify({
      style: "concise",
      rewrittenPrompt:
        "Reduce overfitting in train.py and apply weight decay.\n[[CODE_BLOCK_1]]\n[Ambiguity] Which dataset split should validate early stopping?",
      introducedTerms: [
        { term: "overfitting", explanation: "memorizing training data instead of learning general patterns" },
        { term: "weight decay", explanation: "a penalty that keeps model weights small" },
      ],
      ambiguities: [],
    });

    const res = validateAndRepairTranslation(rawModelOutput, parsed, ctx);
    assert.equal(res.ok, true);
    assert.ok(res.translation.rewrittenPrompt.startsWith("/plan "));
    assert.ok(res.translation.rewrittenPrompt.includes("@train.py"));
    assert.ok(res.translation.rewrittenPrompt.includes("```py\nx = 1\n```"));
    assert.ok(
      res.translation.rewrittenPrompt.includes(
        "overfitting (memorizing training data instead of learning general patterns)"
      )
    );
    assert.ok(
      res.translation.rewrittenPrompt.includes(
        "weight decay (a penalty that keeps model weights small)"
      )
    );
    assert.ok(!res.translation.rewrittenPrompt.includes("[Ambiguity]"));
    assert.deepEqual(res.translation.ambiguities, [
      "Which dataset split should validate early stopping?",
    ]);
    assert.ok(!res.translation.rewrittenWithoutExplanations.includes("memorizing training data"));
  });

  it("flags hallucinated paths not present in workspace context", () => {
    const parsed = parsePrompt("update the trainer config");
    const rawOut = JSON.stringify({
      style: "concise",
      rewrittenPrompt: "Update src/nonexistent/ghost.py to add dropout.",
      introducedTerms: [],
      ambiguities: [],
    });
    const res = validateAndRepairTranslation(rawOut, parsed, {
      workspaceRoot: "c:\\repo",
      repoName: "repo",
      gitBranch: "main",
      gitStatusShort: [],
      topLevelEntries: ["train.py"],
      manifestHint: null,
      overviewSource: null,
      overviewExcerpt: null,
      referencedFiles: [],
      observedPaths: ["train.py"],
      elapsedMs: 5,
      budgetTruncated: false,
    });
    assert.equal(res.ok, true);
    assert.ok(res.translation.ambiguities.some((a) => a.includes("src/nonexistent/ghost.py")));
  });

  it("never nests explanations inside existing parenthetical explanations", () => {
    const parsed = parsePrompt("make training generalize better");
    const rawOut = JSON.stringify({
      style: "concise",
      rewrittenPrompt:
        "Apply regularization techniques (methods like dropout or data augmentation that reduce memorization) and tune data augmentation (random input transforms).",
      introducedTerms: [
        { term: "regularization", explanation: "penalties that discourage memorization" },
        { term: "data augmentation", explanation: "random input transforms" },
      ],
      ambiguities: [],
    });
    const res = validateAndRepairTranslation(rawOut, parsed, null);
    assert.equal(res.ok, true);
    assert.ok(!res.translation.rewrittenPrompt.includes("(penalties"));
    assert.equal(res.translation.rewrittenPrompt.match(/\(random input transforms\)/g)?.length, 1);
  });

  it("supports AI-determined needsTranslation=false and short needsUserReview=false while forcing review on ambiguities", () => {
    const parsedQ = parsePrompt("So is it set up to automatically run");
    const skipRes = validateAndRepairTranslation(
      JSON.stringify({
        needsTranslation: false,
        needsUserReview: false,
        reviewReason: "Simple status question",
        style: "concise",
        rewrittenPrompt: parsedQ.raw,
        introducedTerms: [],
        ambiguities: [],
      }),
      parsedQ,
      null
    );
    assert.equal(skipRes.ok, true);
    assert.equal(skipRes.translation.needsTranslation, false);
    assert.equal(skipRes.translation.needsUserReview, false);

    const parsedShort = parsePrompt("make the model have more generalization in training");
    const autoRes = validateAndRepairTranslation(
      JSON.stringify({
        needsTranslation: true,
        needsUserReview: false,
        reviewReason: "Short clear technical rewrite",
        style: "concise",
        rewrittenPrompt: "Reduce overfitting (prevent memorizing training data) during training.",
        introducedTerms: [{ term: "overfitting", explanation: "prevent memorizing training data" }],
        ambiguities: [],
      }),
      parsedShort,
      null
    );
    assert.equal(autoRes.ok, true);
    assert.equal(autoRes.translation.needsUserReview, false);

    const forcedReview = validateAndRepairTranslation(
      JSON.stringify({
        needsTranslation: true,
        needsUserReview: false,
        reviewReason: "Short rewrite",
        style: "concise",
        rewrittenPrompt: "Reduce overfitting (prevent memorizing training data) during training.",
        introducedTerms: [],
        ambiguities: ["Which training script?"],
      }),
      parsedShort,
      null
    );
    assert.equal(forcedReview.ok, true);
    assert.equal(forcedReview.translation.needsUserReview, true);
  });

  it("sets performance budget options num_ctx=4096 and num_predict=512", () => {
    const parsed = parsePrompt("make training generalize better");
    const req = buildOllamaChatRequest({
      parsedPrompt: parsed,
      workspaceContext: null,
      model: "qwen4-35b-a3b:iq4xs",
    });

    assert.equal(req.options.num_ctx, 4096);
    assert.equal(req.options.num_predict, 512);
  });

  it("rejects refusals and invalid JSON", () => {
    const parsed = parsePrompt("make training generalize better");
    assert.equal(validateAndRepairTranslation("not json at all", parsed, null).ok, false);
    assert.equal(
      validateAndRepairTranslation(
        JSON.stringify({
          style: "concise",
          rewrittenPrompt: "I cannot assist with that request.",
          introducedTerms: [],
          ambiguities: [],
        }),
        parsed,
        null
      ).ok,
      false
    );
  });
});
