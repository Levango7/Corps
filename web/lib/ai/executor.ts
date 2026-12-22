// AI 执行引擎——在 RLS 事务中安全执行 AI 建议的操作。
//
// 设计要点：
// - 所有操作经 runWithWorkspace 包裹，注入 app.workspace_id / app.user_id GUC，受行级安全策略约束
// - createTask：创建任务，workspaceId/createdBy 由引擎强制设置（不接受外部传入，防越权）
// - notify：创建站内通知（矩阵暂无 notifications 模块，orchestrate 层显式拒 viewer）
// - createDocument：创建文档，workspaceId 由引擎强制设置，authorId 默认取当前用户
// - scheduleMeeting：安排会议，roomName 用 crypto.randomUUID 生成保证唯一，可批量创建参与者
// - updateTaskStatus：更新任务状态，RLS 已注入 workspace_id GUC 确保只更新当前工作区任务
// - createDecision：创建决策，关联 taskId，version 由模型默认为 1
// - sendAnnouncement：发送公告，targetAudience 为 JSON 字段，默认 {"type":"all"}
// - 批量执行（executeAiActions）在单个事务内顺序执行，任一操作抛异常则整体回滚（原子性）
// - 审计：RLS 已注入 user_id 作 DB 层审计，此处另用 console.info 记录 AI 操作日志便于追溯

import { createHash, randomUUID } from "crypto";
import type { Prisma } from "@prisma/client";
import { runWithWorkspace } from "@/lib/auth";

/** AI 可执行的操作类型（linkToOkr 已于 2026-11-07 移除：Task 无 keyResultId 字段，executor 一直假成功） */
export type AiAction =
  | {
      type: "createTask";
      title: string;
      description: string;
      priority: string;
      assigneeId?: string;
      dueDate?: string;
    }
  | { type: "notify"; userId: string; message: string }
  | { type: "createDocument"; title: string; markdown: string; authorId?: string }
  | {
      type: "scheduleMeeting";
      title: string;
      description?: string;
      scheduledAt: string;
      participantIds?: string[];
    }
  | { type: "updateTaskStatus"; taskId: string; status: string }
  | { type: "createDecision"; taskId: string; markdown: string }
  | {
      type: "sendAnnouncement";
      title: string;
      content: string;
      announcementType?: string;
      targetAudience?: Prisma.InputJsonValue;
    };

/**
 * 决策锚点——AI 写操作的强制绑定对象（2026-12-02）。
 *
 * 为什么要有：产品承诺是"讨论 → 决策 → 任务"。若 AI 可以不经任何决策直接写业务对象，
 * 这条承诺在实现层就断了——事后无法回答"这个任务是依据哪条决策创建的"。
 * 因此：除 createDecision（决策本身正在产生）外，**所有会写业务对象的 AI 动作都必须
 * 携带一条已存在的决策引用**，否则执行被拒。
 */
export interface AiDecisionBinding {
  /** 决策 ID；缺失时，除 createDecision 外的写动作一律拒绝执行 */
  decisionId?: string | null;
}

/**
 * 决策执行锚点——A1/A2/A3 的服务端持有方案（`agent_executions`）。
 *
 * 为什么需要第二种锚点：决策执行 Agent 的确认态不是「某条 Decision」，而是用户发起的
 * 委托本身——`agent_executions` 记录由发起人创建、只有 pending/processing 会被 worker
 * 认领，方案与产物都在同一行审计链上。这类执行经常先创建决策文档再建任务，此时决策
 * 行尚不存在；若强行要求 Decision 锚点，周决策与通用委托会在 worker 里全部失败。
 *
 * 校验条件：执行行必须属于当前工作区、当前 actor，处于 `processing`（worker 已认领），
 * 且 `leaseUntil` 与 worker 持有的租约一致——过期被接管后旧 worker 不得继续写。
 */
export interface AiExecutionBinding {
  executionId: string;
  /** worker 认领时写入的租约；不带或过期都会被锚点校验拒绝 */
  leaseUntil: Date;
}

/** 写动作的确认态锚点：Decision（对话/工具路径）或 AgentExecution（决策执行 worker）。 */
export type AiWriteBinding = AiDecisionBinding | AiExecutionBinding;

/** 日志里区分两种锚点，避免把执行行误记为决策。 */
function bindingLabel(binding: AiWriteBinding | undefined): string {
  if (!binding) return "-";
  if ("executionId" in binding) return `execution:${binding.executionId}`;
  return binding.decisionId ?? "-";
}

/**
 * 需要决策锚点的动作类型集合。
 *
 * createDecision 不在其中：它的产物**就是**决策，决策此刻还不存在，锚点由 action 自带的
 * taskId 承担（决策挂在那条任务上）。其余动作写的是任务/文档/会议/公告/通知等业务对象，
 * 必须能回答"依据哪条决策"。
 */
export const AI_WRITE_ACTION_TYPES = [
  "createTask",
  "notify",
  "createDocument",
  "scheduleMeeting",
  "updateTaskStatus",
  "sendAnnouncement",
] as const;

/** 该动作类型是否需要决策锚点 */
export function requiresDecisionAnchor(actionType: AiAction["type"]): boolean {
  return actionType !== "createDecision";
}

/** 执行结果 */
export interface AiActionResult {
  success: boolean;
  result?: unknown;
  error?: string;
}

type Tx = Prisma.TransactionClient;

/**
 * 决策执行产物的确定性 UUID。
 *
 * 为什么不能只靠 `(workspaceId, delegationId)` 唯一键：业务事务提交成功后，若终态
 * `completeAgentExecution` 失败，租约过期后 worker 会再次认领并重放同一 plan。没有
 * 动作级幂等时，文档 / 任务 / 通知会被重复创建。这里用 `(executionId, actionIndex, type)`
 * 生成稳定主键，重放时先找已有产物并直接返回（通知走 ON CONFLICT DO NOTHING），
 * 从而不改表结构也能获得动作级幂等。
 */
export function executionArtifactId(
  executionId: string,
  actionIndex: number,
  actionType: AiAction["type"],
): string {
  const hex = createHash("sha256")
    .update(`corps:execution-artifact:v1:${executionId}:${actionIndex}:${actionType}`)
    .digest("hex")
    .slice(0, 32)
    .split("");
  // 固定为 name-based UUID 形状（version 5、RFC 4122 variant），不依赖外部库。
  hex[12] = "5";
  hex[16] = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}

/** 只有 worker 已认领的决策执行有稳定的动作索引；普通建议通道返回 null，保持原行为。 */
function executionActionArtifactId(
  binding: AiWriteBinding | undefined,
  actionIndex: number | undefined,
  actionType: AiAction["type"],
): string | null {
  if (!binding || !("executionId" in binding) || actionIndex === undefined) return null;
  return executionArtifactId(binding.executionId, actionIndex, actionType);
}

/**
 * 写动作锚点校验（在同一个 RLS 事务内做，纵深防御不依赖调用方）。
 *
 * 两种合法确认态：
 *   1. `{ decisionId }`：对话/工具路径，必须引用当前工作区内已存在的决策；
 *   2. `{ executionId }`：决策执行 worker，必须引用当前工作区、当前 actor 且处于
 *      processing 的 `agent_executions` 行（服务端已持有方案，worker 已认领）。
 *
 * 其余情况（缺锚点、跨租户、他人执行行、已结束的执行）一律拒绝。
 */
async function ensureWriteAnchor(
  tx: Tx,
  wid: string,
  userId: string,
  binding: AiWriteBinding | undefined,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (binding && "executionId" in binding) {
    if (binding.leaseUntil.getTime() <= Date.now()) {
      return { ok: false, error: "执行租约已过期，拒绝继续写入" };
    }
    // 用条件 UPDATE 触碰执行行：它会在事务内锁住该行，确保校验通过后到
    // 业务写入提交前，不会发生“租约过期→被另一个 worker 接管”的竞争窗口。
    // 条件同时钉住 workspace/actor/processing/精确租约；count=0 即非本次持有。
    const touched = await tx.agentExecution.updateMany({
      where: {
        id: binding.executionId,
        workspaceId: wid,
        actorId: userId,
        status: "processing",
        // 精确租约：过期后被接管的执行行不能用旧 worker 的租约继续写
        leaseUntil: {
          gte: binding.leaseUntil,
          lt: new Date(binding.leaseUntil.getTime() + 1),
        },
      },
      // 写回同一个租约值：不改变语义，只用于取得行锁并让条件更新生效。
      data: { leaseUntil: binding.leaseUntil },
    });
    if (touched.count !== 1) {
      return {
        ok: false,
        error: "执行计划不存在、不属于当前工作区，或已不在执行态",
      };
    }
    return { ok: true };
  }
  const decisionId = binding?.decisionId;
  if (!decisionId) {
    return { ok: false, error: "AI 写操作必须绑定一条决策（缺少 decisionId）" };
  }
  const decision = await tx.decision.findFirst({
    where: { id: decisionId, workspaceId: wid },
    select: { id: true },
  });
  if (!decision) {
    return { ok: false, error: "决策不存在或不属于当前工作区" };
  }
  return { ok: true };
}

/**
 * 在事务中安全执行 AI 建议的操作。
 *
 * 执行前通过 runWithWorkspace 注入 RLS 上下文校验权限，执行后记录审计日志。
 * 失败返回 { success: false, error }，不抛异常（方便调用方逐一处理）。
 *
 * @param wid 工作区 ID
 * @param userId 操作发起人 ID（RLS 上下文 + 任务 createdBy）
 * @param action 待执行的操作
 * @param binding 写锚点（决策 ID 或已认领的执行 ID，AI 写操作必填）
 */
export async function executeAiAction(
  wid: string,
  userId: string,
  action: AiAction,
  binding?: AiWriteBinding,
): Promise<AiActionResult> {
  try {
    return await runWithWorkspace(
      wid,
      async (tx) => executeAction(tx, wid, userId, action, binding),
      userId,
    );
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 批量执行多个 AI 操作（原子性，任一失败全部回滚）。
 *
 * 所有操作在单个 runWithWorkspace 事务内顺序执行。任一操作抛异常则整个事务回滚，
 * 返回全部操作失败的结果（已执行的操作被回滚，未执行的不再执行）。
 *
 * @param wid 工作区 ID
 * @param userId 操作发起人 ID
 * @param actions 待执行的操作列表
 * @param binding 决策锚点（AI 写操作必填）
 * @returns 与 actions 等长的结果数组（成功时各操作结果；回滚时全部失败）
 */
export async function executeAiActions(
  wid: string,
  userId: string,
  actions: AiAction[],
  binding?: AiWriteBinding,
): Promise<AiActionResult[]> {
  if (actions.length === 0) return [];
  try {
    return await runWithWorkspace(
      wid,
      async (tx) => {
        const results: AiActionResult[] = [];
        for (const [actionIndex, action] of actions.entries()) {
          // executeAction 抛异常会传播出去，使整个事务回滚（原子性保证）
          const result = await executeAction(tx, wid, userId, action, binding, actionIndex);
          results.push(result);
        }
        return results;
      },
      userId,
    );
  } catch (error) {
    // 事务已回滚，所有操作均未生效
    const errorMsg = error instanceof Error ? error.message : String(error);
    return actions.map(() => ({ success: false, error: errorMsg }));
  }
}

/** 决策执行专用：任一动作失败都抛错并回滚整笔，禁止部分成功后伪装完成。
 * 与兼容旧编排的 executeAiActions 分开，避免改变既有 API 的返回语义。
 */
export async function executeAiActionsStrict(
  wid: string,
  userId: string,
  actions: AiAction[],
  binding: AiWriteBinding,
): Promise<AiActionResult[]> {
  if (actions.length === 0) throw new Error("empty execution plan");
  return runWithWorkspace(
    wid,
    async (tx) => {
      const results: AiActionResult[] = [];
      for (const [actionIndex, action] of actions.entries()) {
        const result = await executeAction(tx, wid, userId, action, binding, actionIndex);
        if (!result.success) throw new Error(result.error ?? "execution action failed");
        results.push(result);
      }
      return results;
    },
    userId,
  );
}

/** 单个操作的执行逻辑（在事务 tx 内，可能抛异常） */
async function executeAction(
  tx: Tx,
  wid: string,
  userId: string,
  action: AiAction,
  binding?: AiWriteBinding,
  actionIndex?: number,
): Promise<AiActionResult> {
  // 决策/执行锚点闸口（2026-12-02）：会写业务对象的动作必须挂在一条已存在的决策，
  // 或一条 worker 已认领的 agent_execution 下。
  // createDecision 豁免（决策正在产生，锚点由 taskId 承担）。
  if (requiresDecisionAnchor(action.type)) {
    const anchor = await ensureWriteAnchor(tx, wid, userId, binding);
    if (!anchor.ok) {
      console.warn(
        `[ai-executor] 拒绝执行：缺少有效写锚点 type=${action.type} anchor=${bindingLabel(binding)} wid=${wid}`,
      );
      return { success: false, error: anchor.error };
    }
  }
  const artifactId = executionActionArtifactId(binding, actionIndex, action.type);
  switch (action.type) {
    case "createTask": {
      if (artifactId) {
        const existing = await tx.task.findFirst({
          where: { id: artifactId, workspaceId: wid },
        });
        if (existing) {
          console.info(
            `[ai-executor] createTask idempotent replay: id=${existing.id} anchor=${bindingLabel(binding)}`,
          );
          return { success: true, result: existing };
        }
      }
      // 白名单校验 priority 枚举值，防止非法值写入
      const validPriorities = ["low", "medium", "high", "urgent"];
      if (!validPriorities.includes(action.priority)) {
        return { success: false, error: `无效的优先级: ${action.priority}` };
      }
      // 校验 dueDate 日期有效性，防止非法日期字符串写入
      if (action.dueDate) {
        const d = new Date(action.dueDate);
        if (isNaN(d.getTime())) {
          return { success: false, error: `无效的截止日期: ${action.dueDate}` };
        }
      }
      // 指派对象必须是当前工作区成员：FK 只校验 users.id，不校验租户归属。
      // 与 notify / createDocument.authorId 保持同一纵深防御口径。
      if (action.assigneeId) {
        const assignee = await tx.member.findFirst({
          where: { workspaceId: wid, userId: action.assigneeId },
          select: { userId: true },
        });
        if (!assignee) {
          return { success: false, error: "指派对象不属于当前工作区" };
        }
      }
      // workspaceId / createdBy 由引擎强制设置，不接受外部传入（防越权写其他工作区）
      const created = await tx.task.create({
        data: {
          ...(artifactId ? { id: artifactId } : {}),
          workspaceId: wid,
          title: action.title,
          description: action.description,
          priority: action.priority,
          assigneeId: action.assigneeId,
          dueDate: action.dueDate ? new Date(action.dueDate) : undefined,
          createdBy: userId,
        },
      });
      console.info(
        `[ai-executor] createTask: id=${created.id} title="${created.title.slice(0, 50).replace(/["\n]/g, " ")}" by=${userId} wid=${wid} anchor=${bindingLabel(binding)}`,
      );
      return { success: true, result: created };
    }

    case "notify": {
      // 验证目标用户是否为当前工作区成员（纵深防御，不依赖 RLS）
      const member = await tx.member.findFirst({
        where: { workspaceId: wid, userId: action.userId },
        select: { userId: true },
      });
      if (!member) {
        return { success: false, error: "目标用户不属于当前工作区" };
      }
      // Notification.entityId 为 UUID，通知场景用目标用户 ID 作关联实体。
      //
      // 设计说明：entityId 字段在 Notification 模型中是通用关联实体引用（如关联 Task/Document），
      // 此处复用为"通知接收人"载体——用 action.userId（目标用户）填充。
      // 这是一种设计妥协：Notification 无专用 recipientId 字段，而 userId 字段已用于
      // "通知归属人"（即接收人），entityId 在 ai_notify 场景下无其他业务实体可关联，
      // 故借用目标用户 ID 使前端能通过 entityId 反查通知来源用户。
      // 若未来 Notification 模型新增专用 sourceUserId 字段，应迁移至此字段。
      if (artifactId) {
        // 通知的 SELECT 策略只允许接收者看自己的行；worker 不是接收者时不能先查后插。
        // 用确定性主键 + skipDuplicates 让重放安全地 no-op，同时不需要放宽 RLS。
        const inserted = await tx.notification.createMany({
          data: [
            {
              id: artifactId,
              userId: action.userId,
              workspaceId: wid,
              type: "ai_notify",
              entityId: action.userId,
              entityTitle: action.message.slice(0, 255),
            },
          ],
          skipDuplicates: true,
        });
        console.info(
          `[ai-executor] notify: id=${artifactId} created=${inserted.count} to=${action.userId} wid=${wid} anchor=${bindingLabel(binding)}`,
        );
        return { success: true, result: { id: artifactId } };
      }
      const created = await tx.notification.create({
        data: {
          userId: action.userId,
          workspaceId: wid,
          type: "ai_notify",
          entityId: action.userId,
          // 注：slice 按 UTF-16 code unit 截断，极端情况下可能截断代理对（emoji），影响极小
          entityTitle: action.message.slice(0, 255),
        },
      });
      console.info(
        `[ai-executor] notify: id=${created.id} to=${action.userId} wid=${wid} anchor=${bindingLabel(binding)}`,
      );
      return { success: true, result: created };
    }

    case "createDocument": {
      if (artifactId) {
        const existing = await tx.document.findFirst({
          where: { id: artifactId, workspaceId: wid },
        });
        if (existing) {
          console.info(
            `[ai-executor] createDocument idempotent replay: id=${existing.id} anchor=${bindingLabel(binding)}`,
          );
          return { success: true, result: existing };
        }
      }
      // workspaceId 由引擎强制设置，不接受外部传入（防越权写其他工作区）
      // authorId：若外部传入，须校验为当前工作区成员（纵深防御，与 notify/scheduleMeeting 一致）；
      // 未传入则默认取当前用户（操作发起人），此时无需校验。
      const authorId = action.authorId ?? userId;
      if (action.authorId && action.authorId !== userId) {
        const member = await tx.member.findFirst({
          where: { workspaceId: wid, userId: action.authorId },
          select: { userId: true },
        });
        if (!member) {
          return { success: false, error: "作者不属于当前工作区" };
        }
      }
      const created = await tx.document.create({
        data: {
          ...(artifactId ? { id: artifactId } : {}),
          workspaceId: wid,
          title: action.title,
          markdown: action.markdown,
          authorId,
        },
      });
      console.info(
        `[ai-executor] createDocument: id=${created.id} title="${created.title.slice(0, 50).replace(/["\n]/g, " ")}" by=${userId} wid=${wid} anchor=${bindingLabel(binding)}`,
      );
      return { success: true, result: created };
    }

    case "scheduleMeeting": {
      // roomName 用完整 crypto.randomUUID 生成保证唯一（meeting- 前缀 + 36 字符 UUID = 44 字符，符合 VarChar(100)）
      const roomName = `meeting-${randomUUID()}`;
      const created = await tx.meeting.create({
        data: {
          workspaceId: wid,
          title: action.title,
          description: action.description,
          createdBy: userId,
          roomName,
          status: "scheduled",
          type: "scheduled",
          scheduledAt: new Date(action.scheduledAt),
        },
      });
      // 如果有参与者，先验证是否为工作区成员，再批量创建
      let validParticipantCount = 0;
      if (action.participantIds && action.participantIds.length > 0) {
        // 去重
        const uniqueIds = [...new Set(action.participantIds)];
        // 验证是否为工作区成员（纵深防御，不依赖 RLS）
        const validMembers = await tx.member.findMany({
          where: { workspaceId: wid, userId: { in: uniqueIds } },
          select: { userId: true },
        });
        const validIds = validMembers.map((m) => m.userId);
        if (validIds.length > 0) {
          await tx.meetingParticipant.createMany({
            data: validIds.map((pid) => ({
              meetingId: created.id,
              userId: pid,
              role: "guest",
            })),
          });
        }
        validParticipantCount = validIds.length;
      }
      console.info(
        `[ai-executor] scheduleMeeting: id=${created.id} title="${created.title.slice(0, 50).replace(/["\n]/g, " ")}" participants=${validParticipantCount} by=${userId} wid=${wid} anchor=${bindingLabel(binding)}`,
      );
      return { success: true, result: created };
    }

    case "updateTaskStatus": {
      // 白名单校验 status 枚举值，防止非法值写入
      const validStatuses = ["todo", "in_progress", "review", "done"];
      if (!validStatuses.includes(action.status)) {
        return { success: false, error: `无效的任务状态: ${action.status}` };
      }
      // 先验证任务属于当前工作区（纵深防御，不依赖 RLS）
      const task = await tx.task.findFirst({
        where: { id: action.taskId, workspaceId: wid },
        select: { id: true },
      });
      if (!task) {
        return { success: false, error: "任务不存在或不属于当前工作区" };
      }
      const updated = await tx.task.update({
        where: { id: action.taskId },
        data: { status: action.status },
      });
      console.info(
        `[ai-executor] updateTaskStatus: id=${action.taskId} status="${action.status}" by=${userId} wid=${wid} anchor=${bindingLabel(binding)}`,
      );
      return { success: true, result: updated };
    }

    case "createDecision": {
      // 验证任务属于当前工作区（纵深防御，不依赖 RLS）
      const task = await tx.task.findFirst({
        where: { id: action.taskId, workspaceId: wid },
        select: { id: true },
      });
      if (!task) {
        return { success: false, error: "任务不存在或不属于当前工作区" };
      }
      // workspaceId 由引擎强制设置，version 由模型默认为 1
      const created = await tx.decision.create({
        data: {
          workspaceId: wid,
          taskId: action.taskId,
          markdown: action.markdown,
          authorId: userId,
        },
      });
      console.info(
        `[ai-executor] createDecision: id=${created.id} task=${action.taskId} by=${userId} wid=${wid}`,
      );
      return { success: true, result: created };
    }

    case "sendAnnouncement": {
      // 白名单校验 announcementType 枚举值（仅在传入时校验，未传入则默认 "info"）
      if (action.announcementType) {
        const validTypes = ["info", "warning", "urgent"];
        if (!validTypes.includes(action.announcementType)) {
          return { success: false, error: `无效的公告类型: ${action.announcementType}` };
        }
      }
      // targetAudience 为 JSON 字段，默认 {"type":"all"}；announcementType 默认 "info"
      // 注：业务字段命名为 announcementType 以避免与判别字段 type 冲突
      const created = await tx.announcement.create({
        data: {
          workspaceId: wid,
          title: action.title,
          content: action.content,
          type: action.announcementType ?? "info",
          targetAudience: (action.targetAudience ?? { type: "all" }) as Prisma.InputJsonValue,
          publishedBy: userId,
        },
      });
      console.info(
        `[ai-executor] sendAnnouncement: id=${created.id} title="${created.title.slice(0, 50).replace(/["\n]/g, " ")}" type="${created.type}" by=${userId} wid=${wid} anchor=${bindingLabel(binding)}`,
      );
      return { success: true, result: created };
    }

    default: {
      // 穷尽性检查：新增 action type 时若忘记处理此处会编译报错
      const _exhaustive: never = action;
      return { success: false, error: `未知操作类型: ${String(_exhaustive)}` };
    }
  }
}
