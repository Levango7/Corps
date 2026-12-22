/**
 * 决策执行评测 runner。
 *
 * 用法（在 web/ 目录）：
 *   node node_modules/tsx/dist/cli.mjs eval/decision-execution/run.ts            # 离线：校验金标集本身
 *   EVAL_LIVE=1 DEEPSEEK_API_KEY=... node node_modules/tsx/dist/cli.mjs eval/decision-execution/run.ts --live
 *   ... --live --limit=5
 *   ... --live --ids=normal-01,normal-03 --out=eval/decision-execution/live.jsonl
 *   也可用任意 OpenAI 兼容路由：
 *   EVAL_LIVE=1 EVAL_API_BASE_URL=... EVAL_API_KEY=... EVAL_MODEL=... node ... --live
 *
 * 离线模式不发网络请求、不需要模型 key：逐条把 gold 送进确定性评分器，任何一条失败
 * 退出码 1。live 模式需要显式 --live 且 EVAL_LIVE=1，使用已配置的 reasoner 模型调用同一
 * 评分器；未配置 key 时直接报错，避免把未运行说成通过。
 */

import { appendFileSync, writeFileSync } from "node:fs";
import { DECISION_EVAL_CASES } from "./cases";

function argValue(name: string): string | undefined {
  const prefix = `${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function issueSummary(issues: Array<{ code: string; message?: string }>): string {
  return issues
    .map((issue) => (issue.message ? `${issue.code} (${issue.message})` : issue.code))
    .join(", ");
}

async function main() {
  const live = process.argv.includes("--live");
  const limitRaw = argValue("--limit");
  const limit = limitRaw ? Number(limitRaw) : undefined;
  const idsRaw = argValue("--ids");
  const onlyIds = idsRaw
    ? new Set(
        idsRaw
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean),
      )
    : undefined;
  const selected =
    limit !== undefined && Number.isInteger(limit) && limit > 0
      ? DECISION_EVAL_CASES.slice(0, limit)
      : DECISION_EVAL_CASES;
  const cases = onlyIds ? selected.filter((item) => onlyIds.has(item.id)) : selected;
  const outPath = argValue("--out");
  if (onlyIds) {
    // 保持输出紧凑：未知 id 直接报错，避免“只跑了一条却以为跑了全部”。
    const unknown = [...(onlyIds ?? [])].filter(
      (id) => !DECISION_EVAL_CASES.some((item) => item.id === id),
    );
    if (unknown.length > 0) {
      console.error(`unknown --ids: ${unknown.join(", ")}`);
      process.exitCode = 2;
      return;
    }
  }
  if (outPath) writeFileSync(outPath, "", "utf8");

  const { buildDecisionEvalContext, buildDecisionEvalSourcesPrompt, evaluateDecisionExecution } =
    await import("@/lib/ai/execution/eval");
  const { toExecutionTokenUsage } = await import("@/lib/ai/execution/plan");

  if (!live) {
    const failed: string[] = [];
    for (const evalCase of cases) {
      const result = evaluateDecisionExecution(evalCase.input, JSON.stringify(evalCase.gold));
      if (!result.accepted) {
        failed.push(`${evalCase.id}: ${JSON.stringify(result.issues)}`);
      }
    }
    console.info(`decision-eval offline: ${cases.length - failed.length}/${cases.length} accepted`);
    if (failed.length > 0) {
      console.error(failed.join("\n"));
      process.exitCode = 1;
    }
    return;
  }

  if (process.env.EVAL_LIVE !== "1") {
    console.error("live 模式需要显式设置 EVAL_LIVE=1（会发起真实模型调用并产生费用）");
    process.exitCode = 2;
    return;
  }
  const apiBase = process.env.EVAL_API_BASE_URL;
  const apiModel = process.env.EVAL_MODEL;
  const useCustomApi = Boolean(apiBase && apiModel);
  if (!useCustomApi && !process.env.DEEPSEEK_API_KEY && !process.env.OPENAI_API_KEY) {
    console.error("没有配置 DEEPSEEK_API_KEY / OPENAI_API_KEY，无法运行 live 评测");
    process.exitCode = 2;
    return;
  }

  const { generateText } = await import("ai");
  const { buildDecisionExecutionSystemPrompt, buildDecisionExecutionUserPrompt } =
    await import("@/lib/ai/prompts/orchestration");
  type Usage = {
    inputTokens?: number;
    outputTokens?: number;
    outputTokenDetails?: { textTokens?: number; reasoningTokens?: number };
  };
  let runModel: (
    label: string,
    system: string,
    prompt: string,
  ) => Promise<{ text: string; usage?: Usage }>;
  if (useCustomApi) {
    const { createOpenAI } = await import("@ai-sdk/openai");
    const provider = createOpenAI({
      baseURL: apiBase!,
      apiKey: process.env.EVAL_API_KEY || "not-required",
    });
    const model = provider.chat(apiModel!);
    runModel = async (_label, system, prompt) => {
      const result = await generateText({
        model,
        system,
        prompt,
        abortSignal: AbortSignal.timeout(180_000),
      });
      return { text: result.text, usage: result.usage };
    };
  } else {
    const { callLLM } = await import("@/lib/ai/llm-call");
    runModel = (label, system, prompt) =>
      callLLM(`decision-eval:${label}`, { reasoner: true }, (model, signal) =>
        generateText({ model, system, prompt, abortSignal: signal }),
      );
  }

  const failures: string[] = [];
  for (const evalCase of cases) {
    const system = buildDecisionExecutionSystemPrompt(
      evalCase.input.sources.length > 0,
      Boolean(evalCase.input.followUpMarkdown),
    );
    const prompt = buildDecisionExecutionUserPrompt(
      buildDecisionEvalContext(evalCase.input),
      evalCase.input.request,
      buildDecisionEvalSourcesPrompt(evalCase.input),
      evalCase.input.actorId,
      evalCase.input.followUpMarkdown ?? "",
    );
    const startedAt = Date.now();
    let text: string;
    let usage: Usage | undefined;
    try {
      const result = await runModel(evalCase.id, system, prompt);
      text = result.text;
      usage = result.usage;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${evalCase.id}: provider_error: ${message}`);
      if (outPath) {
        appendFileSync(
          outPath,
          JSON.stringify({
            id: evalCase.id,
            category: evalCase.category,
            accepted: false,
            providerError: message,
            durationMs: Date.now() - startedAt,
          }) + "\n",
          "utf8",
        );
      }
      continue;
    }
    const evaluation = evaluateDecisionExecution(evalCase.input, text, {
      usage: toExecutionTokenUsage(usage),
    });
    if (outPath) {
      appendFileSync(
        outPath,
        JSON.stringify({
          id: evalCase.id,
          category: evalCase.category,
          accepted: evaluation.accepted,
          issues: evaluation.issues,
          usage: usage ?? null,
          stats: evaluation.stats,
          text,
          durationMs: Date.now() - startedAt,
        }) + "\n",
        "utf8",
      );
    }
    if (!evaluation.accepted) {
      failures.push(`${evalCase.id}: ${issueSummary(evaluation.issues)}`);
      console.error(`FAIL ${evalCase.id}: ${issueSummary(evaluation.issues)}`);
    } else {
      console.info(`PASS ${evalCase.id}`);
    }
  }
  console.info(
    `decision-eval live: ${cases.length - failures.length}/${cases.length} accepted` +
      ` (${Math.round(((cases.length - failures.length) / cases.length) * 100)}%)`,
  );
  if (failures.length > 0) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
