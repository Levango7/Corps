import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { registerUser, type RegisterResult } from "../helpers";

/**
 * key_results 复合租户外键（2026-12-03）：
 * objective_id 与 workspace_id 必须指向同一工作区。应用层写入路径已正确设置，
 * 这里从库层验证任何漏设/写错的路径都会被复合外键拒绝（RLS 只按 workspace_id 判，
 * 发现不了“A 工作区行指向 B 工作区 objective”的错配）。
 */
const DB_URL = process.env.DATABASE_URL ?? process.env.RLS_SMOKE_OWNER_URL;
if (DB_URL && !process.env.DATABASE_URL) process.env.DATABASE_URL = DB_URL;
const describeDb = DB_URL ? describe : describe.skip;

describeDb("key_results 租户一致性（真库约束）", () => {
  let prisma: PrismaClient;
  let a: RegisterResult;
  let b: RegisterResult;

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL! }) });
    a = await registerUser({ prefix: "kr-int-a", workspaceName: "KR 一致性 A" });
    b = await registerUser({ prefix: "kr-int-b", workspaceName: "KR 一致性 B" });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("objective 与 workspace 同属一个工作区 → 允许", async () => {
    const objective = await prisma.objective.create({
      data: { workspaceId: a.workspace.id, title: "A 目标", period: "2026-Q4" },
      select: { id: true },
    });
    const kr = await prisma.keyResult.create({
      data: {
        objectiveId: objective.id,
        workspaceId: a.workspace.id,
        title: "A 关键结果",
        targetValue: 1,
      },
      select: { id: true },
    });
    expect(kr.id).toBeTruthy();
  });

  it("objective 属于 A、workspace_id 写 B → 复合外键拒绝", async () => {
    const objective = await prisma.objective.create({
      data: { workspaceId: a.workspace.id, title: "A 目标（错配源）", period: "2026-Q4" },
      select: { id: true },
    });
    await expect(
      prisma.keyResult.create({
        data: {
          objectiveId: objective.id,
          workspaceId: b.workspace.id,
          title: "跨租户错配",
          targetValue: 1,
        },
      }),
    ).rejects.toThrow();
  });
});
