import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerUser, type RegisterResult } from "../helpers";

/**
 * 真库约束测试：agent_executions.status 的 CHECK 必须允许 planning。
 *
 * 单元测试全部 mock Prisma，无法发现迁移链里的 CHECK 约束拒绝新状态。
 * 本文件走真实 PostgreSQL + 真实 RLS 事务，插入/推进/删除一条 planning 占位，
 * 防止「代码已改、迁移没改」再次以 CI 全绿的形式漏过去。
 */
const DB_URL = process.env.DATABASE_URL ?? process.env.RLS_SMOKE_OWNER_URL;
if (DB_URL && !process.env.DATABASE_URL) process.env.DATABASE_URL = DB_URL;
const describeDb = DB_URL ? describe : describe.skip;

describeDb("agent_executions planning 占位（真库约束）", () => {
  let owner: RegisterResult;
  let executionId: string | null = null;

  beforeAll(async () => {
    owner = await registerUser({
      prefix: "planning-status",
      workspaceName: "planning 约束工作区",
    });
  });

  afterAll(async () => {
    if (!executionId) return;
    const { prisma } = await import("@/lib/prisma");
    await prisma.agentExecution.deleteMany({ where: { id: executionId } });
  });

  it("planning 可插入并可条件推进到 pending", async () => {
    const { runWithAuthOpTx, runWithWorkspace } = await import("@/lib/auth");
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + 30 * 60 * 1000);
    const delegationId = `planning-status-${Date.now()}`;

    const created = await runWithWorkspace(
      owner.workspace.id,
      (tx) =>
        runWithAuthOpTx(tx, "cron", (tx2) =>
          tx2.agentExecution.create({
            data: {
              workspaceId: owner.workspace.id,
              delegationId,
              actorId: owner.user.id,
              input: "planning status migration probe",
              plan: { summary: "", reasoning: "", actions: [] },
              sources: [],
              status: "planning",
              leaseUntil,
            },
          }),
        ),
      owner.user.id,
    );
    executionId = created.id;
    expect(created.status).toBe("planning");

    const advanced = await runWithWorkspace(
      owner.workspace.id,
      (tx) =>
        runWithAuthOpTx(tx, "cron", (tx2) =>
          tx2.agentExecution.updateMany({
            where: {
              id: created.id,
              workspaceId: owner.workspace.id,
              status: "planning",
              leaseUntil,
            },
            data: { status: "pending", leaseUntil: null, nextAttemptAt: new Date() },
          }),
        ),
      owner.user.id,
    );
    expect(advanced.count).toBe(1);
  });
});
