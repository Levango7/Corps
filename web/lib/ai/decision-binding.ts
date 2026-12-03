// AI 决策锚点（decision binding）——AI 写操作的强制绑定对象（2026-12-02）
//
// 产品承诺是"讨论 → 决策 → 任务"。若 AI 可以不经任何决策直接写业务对象，这条承诺
// 在实现层就断了：事后无法回答"这个任务是依据哪条决策创建的"。
// 本模块提供唯一的判定入口，避免各 AI 写路径各写一套：
//   · 服务端校验决策存在且属于当前工作区（纵深防御，不依赖调用方）；
//   · 判定"这批动作是否必须带决策锚点"（createDecision 豁免——决策正在产生）。
//
// 用法：
//   const anchor = await resolveDecisionAnchor(wid, body.decisionId, tx);
//   if (!anchor.ok) return 403;
//   await executeAiActions(wid, userId, actions, { decisionId: anchor.decisionId });

import type { Prisma } from "@prisma/client";
import { requiresDecisionAnchor, type AiAction } from "@/lib/ai/executor";

type Tx = Prisma.TransactionClient;

export interface DecisionAnchorOk {
  ok: true;
  decisionId: string;
}

/** 失败原因码——由调用方映射到 apiMsg 键（route 内不写裸中文文案） */
export type DecisionAnchorFailure = "missing" | "invalid";

export interface DecisionAnchorFail {
  ok: false;
  /** 原因码：missing=未提供 decisionId；invalid=决策不存在或不属于当前工作区 */
  code: DecisionAnchorFailure;
}

/**
 * 解析决策锚点。
 *
 * @param wid 工作区 ID
 * @param decisionId 客户端声称的决策 id（可为 undefined）
 * @param tx RLS 事务客户端（同一事务内查，跨租户不可见）
 */
export async function resolveDecisionAnchor(
  wid: string,
  decisionId: string | undefined | null,
  tx: Tx,
): Promise<DecisionAnchorOk | DecisionAnchorFail> {
  if (!decisionId) {
    return { ok: false, code: "missing" };
  }
  const decision = await tx.decision.findFirst({
    where: { id: decisionId, workspaceId: wid },
    select: { id: true },
  });
  if (!decision) {
    // 不区分"不存在"与"属于别的租户"：避免把 id 的存在性变成跨租户 oracle
    return { ok: false, code: "invalid" };
  }
  return { ok: true, decisionId: decision.id };
}

/**
 * 这批动作是否必须绑定决策锚点。
 *
 * 例外：全部是 createDecision 时不要求——决策此刻还不存在，其锚点由 action 自带的
 * taskId 承担（决策挂在那条任务上）。
 */
export function actionsRequireDecisionAnchor(actions: AiAction[]): boolean {
  return actions.some((a) => requiresDecisionAnchor(a.type));
}
