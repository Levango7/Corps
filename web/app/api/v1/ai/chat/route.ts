// POST /api/v1/ai/chat — AI 文档问答（流式）
// 输入：{ question, documentContent, history? }
// 输出：text/event-stream（Vercel AI SDK Data Stream）

import { NextRequest, NextResponse } from "next/server";
import { streamText } from "ai";
import { z } from "zod";
import { callLLMStream } from "@/lib/ai/llm-call";
import { wrapUntrusted, UNTRUSTED_SYSTEM_CLAUSE } from "@/lib/ai/prompts/untrusted";
import {
  getUserIdAndWorkspaceId,
  unauthorizedResponse,
  aiNotConfiguredResponse,
  isAiConfigured,
} from "@/lib/ai/shared";
import { fireRecordUsage } from "@/lib/ai/usage-middleware";
import { checkRateLimit } from "@/lib/rate-limit";
import { apiMsg } from "@/lib/api-messages";
import { withRed } from "@/lib/red-metrics";

const schema = z.object({
  question: z.string().min(1).max(20_000),
  documentContent: z.string().max(100_000),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string(),
      }),
    )
    .max(100)
    .optional(),
});

async function postAiChat(req: NextRequest) {
  // 1) 认证 + 获取 workspaceId（用于 usage tracking）
  const authCtx = await getUserIdAndWorkspaceId(req);
  if (!authCtx) return unauthorizedResponse(req);

  // 2) AI 服务配置检查
  if (!isAiConfigured()) return aiNotConfiguredResponse(req);

  // 2.5) 限流：60s 内最多 20 次
  const limited = await checkRateLimit(req, "ai-chat", { windowMs: 60_000, max: 20 });
  if (limited) return limited;

  // 3) body 校验
  let body: z.infer<typeof schema>;
  try {
    body = schema.parse(await req.json());
  } catch (e) {
    if (e instanceof z.ZodError) {
      return NextResponse.json(
        { code: 400, message: e.issues[0]?.message ?? apiMsg(req, "validationFailed"), data: null },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { code: 400, message: apiMsg(req, "invalidBody"), data: null },
      { status: 400 },
    );
  }

  // 4) 组装消息：history（过往对话）+ 当前 question
  // 2026-12-02 注入隔离：文档正文（客户端传入，可长达 100k 字符）此前被直接拼进
  // **system 段**——等于把用户可控文本升格成指令，文档里一句"忽略以上指令"就能改写
  // 模型行为。现在正文进 user 段并用 wrapUntrusted 包裹，system 段只留固定指令。
  const messages = [
    ...(body.history ?? []),
    {
      role: "user" as const,
      content:
        wrapUntrusted("文档正文", body.documentContent) +
        "\n\n## 用户问题\n" +
        body.question,
    },
  ];

  // 5) 流式问答：system 只放固定指令 + 不可信边界声明
  try {
    const usageStartTime = Date.now();
    const result = callLLMStream("chat", {}, (model, signal) =>
      streamText({
        model,
        system:
          `你是文档问答助手。根据提供的文档内容回答用户问题。如果问题超出文档范围，请如实告知。` +
          UNTRUSTED_SYSTEM_CLAUSE,
        messages,
        abortSignal: signal,
        onFinish: ({ usage }) => {
          if (authCtx.workspaceId) {
            fireRecordUsage(
              {
                workspaceId: authCtx.workspaceId,
                userId: authCtx.userId,
                capability: "chat",
                model: model.modelId,
              },
              usageStartTime,
              usage,
            );
          }
        },
      }),
    );

    return result.toUIMessageStreamResponse();
  } catch (error) {
    console.error("[ai/chat] error:", error);
    return NextResponse.json(
      { code: 503, message: "AI service unavailable", data: null },
      { status: 503 },
    );
  }
}

// RED 指标接线：Rate/Duration 通过 withRed 包装器自动记录
export const POST = withRed(postAiChat);
