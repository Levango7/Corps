import { beforeEach, describe, expect, it, vi } from "vitest";
import { actionsRequireDecisionAnchor, resolveDecisionAnchor } from "@/lib/ai/decision-binding";

const findFirst = vi.fn();
const tx = { decision: { findFirst } } as never;

describe("decision-binding：唯一判定入口", () => {
  beforeEach(() => {
    findFirst.mockReset();
  });

  it("缺少 decisionId → missing", async () => {
    await expect(resolveDecisionAnchor("wid-1", undefined, tx)).resolves.toEqual({
      ok: false,
      code: "missing",
    });
    await expect(resolveDecisionAnchor("wid-1", null, tx)).resolves.toEqual({
      ok: false,
      code: "missing",
    });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("决策不存在或不属于当前工作区 → invalid（不暴露存在性差异）", async () => {
    findFirst.mockResolvedValue(null);
    await expect(resolveDecisionAnchor("wid-1", "d-1", tx)).resolves.toEqual({
      ok: false,
      code: "invalid",
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: "d-1", workspaceId: "wid-1" },
      select: { id: true },
    });
  });

  it("决策属于当前工作区 → 返回锚点", async () => {
    findFirst.mockResolvedValue({ id: "d-1" });
    await expect(resolveDecisionAnchor("wid-1", "d-1", tx)).resolves.toEqual({
      ok: true,
      decisionId: "d-1",
    });
  });

  it("全部是 createDecision 时不要求锚点；混入任一写动作则要求", () => {
    expect(
      actionsRequireDecisionAnchor([{ type: "createDecision", taskId: "t", markdown: "#" }]),
    ).toBe(false);
    expect(
      actionsRequireDecisionAnchor([
        { type: "createDecision", taskId: "t", markdown: "#" },
        { type: "createTask", title: "x", description: "", priority: "medium" },
      ]),
    ).toBe(true);
  });
});
