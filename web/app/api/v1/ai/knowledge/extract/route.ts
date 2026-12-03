// POST /api/v1/ai/knowledge/extract — 从指定来源提取知识图谱节点与关系（非流式）
// 输入：{ wid, sourceType: "document"|"meeting"|"chat"|"task", sourceId: string }
// 输出：{ code: 200, data: { nodes: KnowledgeNode[], edges: KnowledgeEdge[] } }
//
// 流程：
//   1. 认证 + AI 配置检查 + 限流 + body 校验 + 工作区上下文校验
//   2. 根据 sourceType 在 RLS 事务内读取源内容（文档 markdown / 会议纪要 / 聊天记录 / 任务描述）
//   3. generateText（defaultModel + withCoT）生成 JSON 知识提取结果
//   4. cleanJsonResponse + JSON.parse 解析
//   5. 去重写入 KnowledgeNode + KnowledgeEdge（同 label 更新，新 label 创建）
//   6. withUsageTracking 包装，记录使用量

import { NextRequest, NextResponse } from "next/server";
import { generateText } from "ai";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { requireDefaultModel, withCoT } from "@/lib/ai/deepseek";
import { callLLM } from "@/lib/ai/llm-call";
import {
  getUserId,
  unauthorizedResponse,
  aiNotConfiguredResponse,
  isAiConfigured,
  aiQuotaExceededResponse,
  aiOutputFormatResponse,
} from "@/lib/ai/shared";
import { withUsageTracking } from "@/lib/ai/usage-middleware";
import { cleanJsonResponse } from "@/lib/ai/orchestrator";
import { getWorkspaceContextV2, runWithWorkspace } from "@/lib/auth";
import { checkRateLimit } from "@/lib/rate-limit";
import { buildKnowledgeExtractPrompt } from "@/lib/ai/prompts/knowledge-extract";
import { resolveDecisionAnchor } from "@/lib/ai/decision-binding";
import { apiMsg } from "@/lib/api-messages";
import { authFailure } from "@/lib/auth-response";
import { requirePermission } from "@/lib/permissions";
import { checkDocumentPermission } from "@/lib/document-permission-check";
import { withRed } from "@/lib/red-metrics";

const schema = z.object({
  wid: z.string().uuid(),
  sourceType: z.enum(["document", "meeting", "chat", "task"]),
  sourceId: z.string().uuid(),
  /**
   * 决策锚点（2026-12-02）：知识抽取会**直接写库**（知识节点/边），属 AI 写操作，
   * 必须绑定一条已存在的决策——否则事后无法回答"这条知识依据哪条决策沉淀"。
   */
  decisionId: z.string().uuid(),
});

/** 合法节点类型白名单 */
const VALID_NODE_TYPES = new Set(["concept", "entity", "fact", "procedure"]);
/** 合法关系类型白名单 */
const VALID_RELATIONS = new Set(["depends_on", "relates_to", "part_of", "authored_by"]);

/** 提取结果 JSON 契约 */
interface ExtractedNode {
  type: string;
  label: string;
  content: string;
}
interface ExtractedEdge {
  sourceLabel: string;
  targetLabel: string;
  relation: string;
  weight: number;
}
interface ExtractedResult {
  nodes: ExtractedNode[];
  edges: ExtractedEdge[];
}

/**
 * 根据 sourceType 在 RLS 事务内读取源内容。
 * @returns 源内容字符串；不存在时返回 null
 */
async function fetchSourceContent(
  wid: string,
  sourceType: "document" | "meeting" | "chat" | "task",
  sourceId: string,
  userId: string,
  role: string,
  tx: Prisma.TransactionClient,
): Promise<string | null> {
  switch (sourceType) {
    case "document": {
      const doc = await tx.document.findFirst({
        where: { id: sourceId, workspaceId: wid, deletedAt: null },
        select: {
          title: true,
          markdown: true,
          visibility: true,
          authorId: true,
        },
      });
      if (!doc) return null;
      // 2026-12-03 安全修复：workspaceId 只代表同租户，不代表调用者有权读该文档。
      // 私有文档必须复用与执行材料相同的 checkDocumentPermission；
      // 无权限与不存在统一返回 null，避免借 sourceId 探测私有文档。
      const privileged = role === "owner" || role === "admin";
      const directlyAllowed =
        privileged || doc.authorId === userId || doc.visibility === "workspace";
      if (
        !directlyAllowed &&
        !(await checkDocumentPermission(userId, sourceId, "view", wid, role, undefined, tx))
      ) {
        return null;
      }
      return `# ${doc.title}\n\n${doc.markdown ?? ""}`;
    }
    case "meeting": {
      // 会议纪要：优先 MeetingMinutes.content，回退 Meeting.description
      const minutes = await tx.meetingMinutes.findFirst({
        where: { id: sourceId, workspaceId: wid },
        select: { title: true, content: true },
      });
      if (minutes) return `# ${minutes.title}\n\n${minutes.content}`;
      const meeting = await tx.meeting.findFirst({
        where: { id: sourceId, workspaceId: wid },
        select: { title: true, description: true },
      });
      if (!meeting) return null;
      return `# ${meeting.title}\n\n${meeting.description ?? ""}`;
    }
    case "chat": {
      // 聊天记录：先校验调用者是会话成员，再读最近 50 条消息。
      // 2026-12-03 安全修复：此前只按 conversationId+workspaceId 读 message，
      // 任一有 ai:create 的成员可借 sourceId 读取同工作区私聊内容。
      const membership = await tx.conversationMember.findFirst({
        where: { conversationId: sourceId, userId },
        select: { id: true },
      });
      if (!membership) return null;
      const messages = await tx.message.findMany({
        where: { conversationId: sourceId, workspaceId: wid },
        orderBy: { createdAt: "desc" },
        take: 50,
        select: { authorId: true, body: true, createdAt: true },
      });
      if (messages.length === 0) return null;
      return messages
        .slice()
        .reverse()
        .map((m) => `[${m.authorId ?? "unknown"}] ${m.body}`)
        .join("\n");
    }
    case "task": {
      const task = await tx.task.findFirst({
        where: { id: sourceId, workspaceId: wid },
        select: { title: true, description: true },
      });
      if (!task) return null;
      return `# ${task.title}\n\n${task.description ?? ""}`;
    }
    default:
      return null;
  }
}

/**
 * 校验并规范化 LLM 返回的提取结果。
 * - 过滤非法 type/relation
 * - 截断超长 label/content
 * - clamp weight 到 [0, 1]
 */
function normalizeExtractResult(raw: unknown): ExtractedResult {
  if (raw == null || typeof raw !== "object") {
    return { nodes: [], edges: [] };
  }
  const obj = raw as Record<string, unknown>;

  const nodes: ExtractedNode[] = [];
  if (Array.isArray(obj.nodes)) {
    for (const n of obj.nodes) {
      if (n == null || typeof n !== "object") continue;
      const node = n as Record<string, unknown>;
      if (
        typeof node.type !== "string" ||
        !VALID_NODE_TYPES.has(node.type) ||
        typeof node.label !== "string" ||
        node.label.trim() === "" ||
        typeof node.content !== "string"
      ) {
        continue;
      }
      nodes.push({
        type: node.type,
        label: node.label.slice(0, 200),
        content: node.content.slice(0, 2000),
      });
    }
  }

  const edges: ExtractedEdge[] = [];
  if (Array.isArray(obj.edges)) {
    for (const e of obj.edges) {
      if (e == null || typeof e !== "object") continue;
      const edge = e as Record<string, unknown>;
      if (
        typeof edge.sourceLabel !== "string" ||
        edge.sourceLabel.trim() === "" ||
        typeof edge.targetLabel !== "string" ||
        edge.targetLabel.trim() === "" ||
        typeof edge.relation !== "string" ||
        !VALID_RELATIONS.has(edge.relation)
      ) {
        continue;
      }
      const rawWeight = typeof edge.weight === "number" ? edge.weight : 1.0;
      edges.push({
        sourceLabel: edge.sourceLabel.slice(0, 200),
        targetLabel: edge.targetLabel.slice(0, 200),
        relation: edge.relation,
        weight: Math.max(0, Math.min(1, rawWeight)),
      });
    }
  }

  return { nodes, edges };
}

async function postAiKnowledgeExtract(req: NextRequest) {
  // 1) 认证
  const userId = await getUserId(req);
  if (!userId) return unauthorizedResponse(req);

  // 2) AI 服务配置检查
  //    2026-12-02：挪到 body 校验之后——"服务端有没有配 AI"与"请求本身合不合法"
  //    是两件事。先答后者会让无 key 环境（含 CI）永远看不到参数校验分支，
  //    例如缺 decisionId 只会得到 503 而不是本该有的 400。

  // 3) 速率限制：每分钟 5 次
  const limited = await checkRateLimit(req, "ai-knowledge-extract", {
    windowMs: 60_000,
    max: 5,
  });
  if (limited) return limited;

  // 4) body 校验
  let body: z.infer<typeof schema>;
  try {
    body = schema.parse(await req.json());
    // AI 配置检查放在参数校验之后（见步骤 2 的说明）
    if (!isAiConfigured()) return aiNotConfiguredResponse(req);
  } catch (e) {
    const quotaGuard = aiQuotaExceededResponse(req, e);
    if (quotaGuard) return quotaGuard;
    if (e instanceof z.ZodError) {
      return NextResponse.json(
        {
          code: 400,
          message: e.issues[0]?.message ?? apiMsg(req, "validationFailed"),
          data: null,
        },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { code: 400, message: apiMsg(req, "invalidBody"), data: null },
      { status: 400 },
    );
  }

  // 5) 工作区上下文校验
  const ctx = await getWorkspaceContextV2(req, body.wid);
  if (!ctx)
    // V2 契约上从不返回 null（见 lib/auth.ts 的 WorkspaceContextV2 文档：
    // "调用方遇到 null 应按 500 处理（fail-closed，不可当作 401 重试）"）。
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  if (!ctx.ok) return authFailure(ctx, req);
  // AI 生成面纳入权限矩阵（2026-10-22 用户拍板：viewer 只读 ⇒ 不能触发生成）。
  const denied = await requirePermission(ctx, "ai", "create", req);
  if (denied) return denied;

  // 5.5) 决策锚点校验（2026-12-02）：本端点会把 AI 产物**直接写进知识图谱**，
  //      属 AI 写操作，必须绑定一条属于本工作区的决策（纵深防御：同事务内查，
  //      跨租户不可见）。校验失败 → 403，不写任何图谱。
  const anchor = await runWithWorkspace(
    body.wid,
    (tx) => resolveDecisionAnchor(body.wid, body.decisionId, tx),
    ctx.payload.sub,
  );
  if (!anchor.ok) {
    return NextResponse.json(
      {
        code: 403,
        message: apiMsg(
          req,
          anchor.code === "missing" ? "aiWriteRequiresDecision" : "aiDecisionInvalid",
        ),
        data: null,
      },
      { status: 403 },
    );
  }

  // 6) 读取源内容 + AI 提取 + 写入图谱
  try {
    // 6.1) 在 RLS 事务内读取源内容
    const sourceContent = await runWithWorkspace(
      body.wid,
      (tx) =>
        fetchSourceContent(
          body.wid,
          body.sourceType,
          body.sourceId,
          ctx.payload.sub,
          ctx.member.role,
          tx,
        ),
      ctx.payload.sub,
    );

    if (!sourceContent || sourceContent.trim().length === 0) {
      return NextResponse.json(
        {
          code: 404,
          message: apiMsg(req, "documentNotFound"),
          data: null,
        },
        { status: 404 },
      );
    }

    // 6.2) AI 提取（非流式，withUsageTracking 包装）
    // 2026-12-02：分层——system 只留固定指令与输出契约，源内容进 user 段并包裹为不可信数据
    const promptParts = buildKnowledgeExtractPrompt(body.sourceType, sourceContent);

    const extractResult = await withUsageTracking(
      {
        workspaceId: body.wid,
        userId: ctx.payload.sub,
        capability: "knowledge-extract",
        model: requireDefaultModel().modelId,
      },
      async () => {
        const llmResult = await callLLM("knowledge-extract:generate", {}, (model, signal) =>
          generateText({
            model,
            system: withCoT(promptParts.system, model),
            prompt: promptParts.user,
            abortSignal: signal,
          }),
        );
        return {
          result: llmResult.text,
          usage: {
            inputTokens: llmResult.usage.inputTokens ?? 0,
            outputTokens: llmResult.usage.outputTokens ?? 0,
          },
        };
      },
    );

    // 6.3) 解析 JSON
    const cleaned = cleanJsonResponse(extractResult);
    let parsed: unknown;
    try {
      parsed = JSON.parse(cleaned);
    } catch (e) {
      console.error("[ai/knowledge/extract] JSON.parse 失败:", e, "raw:", cleaned.slice(0, 200));
      return NextResponse.json(
        { code: 500, message: apiMsg(req, "internalError"), data: null },
        { status: 500 },
      );
    }

    const normalized = normalizeExtractResult(parsed);

    // 6.4) 去重写入 KnowledgeNode + KnowledgeEdge
    const result = await runWithWorkspace(
      body.wid,
      async (tx) => {
        // 节点去重：同 workspaceId + label 更新，新 label 创建
        const nodeMap = new Map<string, string>(); // label -> nodeId
        const createdNodes: {
          id: string;
          type: string;
          label: string;
          content: string;
        }[] = [];

        for (const node of normalized.nodes) {
          // 查询是否已存在同 label 节点
          const existing = await tx.knowledgeNode.findFirst({
            where: { workspaceId: body.wid, label: node.label },
            select: { id: true, type: true, label: true, content: true, metadata: true },
          });

          if (existing) {
            // 更新已有节点（合并 type/content）；metadata 与既有值合并，不能整列覆盖。
            const baseMetadata =
              existing.metadata &&
              typeof existing.metadata === "object" &&
              !Array.isArray(existing.metadata)
                ? (existing.metadata as Record<string, unknown>)
                : {};
            const updated = await tx.knowledgeNode.update({
              where: { id: existing.id },
              data: {
                type: node.type,
                content: node.content,
                sourceType: body.sourceType,
                sourceId: body.sourceId,
                metadata: { ...baseMetadata, decisionId: body.decisionId },
              },
              select: { id: true, type: true, label: true, content: true },
            });
            nodeMap.set(updated.label, updated.id);
            createdNodes.push(updated);
          } else {
            // 创建新节点
            const created = await tx.knowledgeNode.create({
              data: {
                workspaceId: body.wid,
                type: node.type,
                label: node.label,
                content: node.content,
                sourceType: body.sourceType,
                sourceId: body.sourceId,
                // 决策锚点：知识节点的产出挂在哪条决策下（可追溯）
                metadata: { decisionId: body.decisionId },
              },
              select: { id: true, type: true, label: true, content: true },
            });
            nodeMap.set(created.label, created.id);
            createdNodes.push(created);
          }
        }

        // 边去重：同 sourceNodeId + targetNodeId + relation 更新，新关系创建
        const createdEdges: {
          id: string;
          sourceNodeId: string;
          targetNodeId: string;
          relation: string;
          weight: number;
        }[] = [];

        for (const edge of normalized.edges) {
          const sourceNodeId = nodeMap.get(edge.sourceLabel);
          const targetNodeId = nodeMap.get(edge.targetLabel);
          if (!sourceNodeId || !targetNodeId) continue;
          if (sourceNodeId === targetNodeId) continue; // 自环跳过

          // 查询是否已存在同 (source, target, relation) 边
          const existingEdge = await tx.knowledgeEdge.findFirst({
            where: {
              workspaceId: body.wid,
              sourceNodeId,
              targetNodeId,
              relation: edge.relation,
            },
            select: {
              id: true,
              sourceNodeId: true,
              targetNodeId: true,
              relation: true,
              weight: true,
            },
          });

          if (existingEdge) {
            // 更新权重（取较大值，保留更强关系）
            const updated = await tx.knowledgeEdge.update({
              where: { id: existingEdge.id },
              data: { weight: Math.max(existingEdge.weight, edge.weight) },
              select: {
                id: true,
                sourceNodeId: true,
                targetNodeId: true,
                relation: true,
                weight: true,
              },
            });
            createdEdges.push(updated);
          } else {
            const created = await tx.knowledgeEdge.create({
              data: {
                workspaceId: body.wid,
                sourceNodeId,
                targetNodeId,
                relation: edge.relation,
                weight: edge.weight,
              },
              select: {
                id: true,
                sourceNodeId: true,
                targetNodeId: true,
                relation: true,
                weight: true,
              },
            });
            createdEdges.push(created);
          }
        }

        return { nodes: createdNodes, edges: createdEdges };
      },
      ctx.payload.sub,
    );

    return NextResponse.json({ code: 200, data: result });
  } catch (error) {
    const quotaGuard = aiQuotaExceededResponse(req, error);
    if (quotaGuard) return quotaGuard;
    const fmtGuard = aiOutputFormatResponse(req, error);
    if (fmtGuard) return fmtGuard;
    console.error("[ai/knowledge/extract] error:", error);
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
}

// RED 指标接线：Rate/Duration 通过 withRed 包装器自动记录
export const POST = withRed(postAiKnowledgeExtract);
