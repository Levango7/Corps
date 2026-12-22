import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserId, unauthorizedResponse } from "@/lib/ai/shared";
import { getWorkspaceContextV2, runWithWorkspace } from "@/lib/auth";
import { authFailure } from "@/lib/auth-response";
import { apiMsg } from "@/lib/api-messages";
import { withRed } from "@/lib/red-metrics";
import { EXECUTION_CLAIM_STATUS } from "@/lib/ai/execution/claim";
import { readPlannedActions, readResultArtifactIds } from "@/lib/ai/execution/runbook";
import {
  OVERVIEW_MAX_EXECUTIONS,
  buildExecutionOverview,
  overviewWindowStart,
} from "@/lib/ai/execution/overview";

function uniqueIds(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

function isUuid(value: string): boolean {
  return z.string().uuid().safeParse(value).success;
}

async function getExecutionOverview(req: NextRequest) {
  const userId = await getUserId(req);
  if (!userId) return unauthorizedResponse(req);
  const wid = new URL(req.url).searchParams.get("wid");
  if (!wid || !z.string().uuid().safeParse(wid).success) {
    return NextResponse.json(
      { code: 400, message: apiMsg(req, "invalidBody"), data: null },
      { status: 400 },
    );
  }
  const ctx = await getWorkspaceContextV2(req, wid);
  if (!ctx) {
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
  if (!ctx.ok) return authFailure(ctx, req);
  const isPrivileged = ctx.member.role === "owner" || ctx.member.role === "admin";
  const now = new Date();
  const windowStart = overviewWindowStart(now);

  const data = await runWithWorkspace(
    wid,
    async (tx) => {
      // 先按 8 周时间窗过滤，再分桶：不能先截最近 N 条，否则窗口内更早周会被静默清零。
      // 多取 1 条用于判定上限截断；普通成员只能聚合自己发起的。
      const rows = await tx.agentExecution.findMany({
        where: {
          workspaceId: wid,
          status: { not: EXECUTION_CLAIM_STATUS },
          createdAt: { gte: windowStart },
          ...(isPrivileged ? {} : { actorId: ctx.payload.sub }),
        },
        orderBy: { createdAt: "desc" },
        take: OVERVIEW_MAX_EXECUTIONS + 1,
        select: {
          id: true,
          delegationId: true,
          status: true,
          plan: true,
          results: true,
          humanNote: true,
          corrections: true,
          createdAt: true,
          finishedAt: true,
        },
      });
      const truncated = rows.length > OVERVIEW_MAX_EXECUTIONS;
      const executions = truncated ? rows.slice(0, OVERVIEW_MAX_EXECUTIONS) : rows;

      const taskIds: string[] = [];
      for (const execution of executions) {
        const actions = readPlannedActions(execution.plan);
        const artifactIds = readResultArtifactIds(execution.results);
        for (let index = 0; index < actions.length; index += 1) {
          if (actions[index]?.type !== "createTask") continue;
          const artifactId = artifactIds[index];
          if (artifactId && isUuid(artifactId)) taskIds.push(artifactId);
        }
      }
      const uniqueTaskIds = uniqueIds(taskIds);
      const tasks = uniqueTaskIds.length
        ? await tx.task.findMany({
            where: { workspaceId: wid, id: { in: uniqueTaskIds } },
            select: {
              id: true,
              title: true,
              status: true,
              priority: true,
              assigneeId: true,
              dueDate: true,
              blocked: true,
              blockedReason: true,
              deletedAt: true,
              updatedAt: true,
            },
          })
        : [];

      const assigneeIds = uniqueIds(tasks.map((task) => task.assigneeId));
      const members = assigneeIds.length
        ? await tx.member.findMany({
            where: { workspaceId: wid, userId: { in: assigneeIds } },
            select: { userId: true, user: { select: { name: true } } },
          })
        : [];

      return buildExecutionOverview({
        executions,
        tasks,
        members: members.map((member) => ({
          userId: member.userId,
          name: member.user?.name ?? null,
        })),
        now,
        truncated,
      });
    },
    userId,
  );

  return NextResponse.json({ code: 200, data, message: apiMsg(req, "ok") });
}

export const GET = withRed(getExecutionOverview);
