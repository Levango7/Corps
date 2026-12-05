import { describe, expect, it } from "vitest";
import {
  CORRECTION_LOG_MAX,
  appendCorrectionLog,
  buildCorrectionEntry,
  correctionEffects,
  correctionSnapshot,
  normalizeCorrectionReason,
  readCorrections,
} from "@/lib/ai/execution/corrections";

const base = {
  assigneeId: "00000000-0000-4000-8000-000000000001",
  dueDate: new Date("2026-12-10T00:00:00.000Z"),
  status: "todo",
};

describe("execution corrections", () => {
  it("原因清洗控制符并按码点截到 300", () => {
    expect(normalizeCorrectionReason("  指派\u0000错了\n\n人  ")).toBe("指派 错了 人");
    const long = "纠".repeat(320);
    const normalized = normalizeCorrectionReason(long);
    expect(Array.from(normalized)).toHaveLength(300);
  });

  it("改派产出任务字段与前后快照", () => {
    const effects = correctionEffects(
      "reassign",
      {
        assigneeId: "00000000-0000-4000-8000-000000000002",
        assigneeName: "李四",
      },
      { ...base, assigneeName: "张三" },
    );
    expect(effects.data).toEqual({
      assigneeId: "00000000-0000-4000-8000-000000000002",
    });
    expect(effects.to).toEqual({
      assigneeId: "00000000-0000-4000-8000-000000000002",
      assigneeName: "李四",
      dueDate: "2026-12-10T00:00:00.000Z",
      status: "todo",
    });
  });

  it("改期支持清空截止日，关闭把状态置为 done", () => {
    expect(correctionEffects("reschedule", { dueDate: null }, base).to.dueDate).toBeNull();
    expect(
      correctionEffects("reschedule", { dueDate: "2026-12-20T00:00:00.000Z" }, base).to.dueDate,
    ).toBe("2026-12-20T00:00:00.000Z");
    expect(correctionEffects("close", {}, base).to.status).toBe("done");
  });

  it("非法改派输入抛错，不让空白负责人落库", () => {
    expect(() => correctionEffects("reassign", {}, base)).toThrow();
  });

  it("畸形日志项被跳过，只保留白名单字段", () => {
    const entry = buildCorrectionEntry({
      userId: "00000000-0000-4000-8000-000000000003",
      userName: "王五",
      taskId: "00000000-0000-4000-8000-000000000004",
      taskTitle: "复核预算",
      action: "close",
      reason: "预算口径已确认",
      from: correctionSnapshot(base, "张三"),
      to: { ...correctionSnapshot(base, "张三"), status: "done" },
    });
    const rows = readCorrections([
      entry,
      null,
      { ...entry, action: "unknown" },
      { ...entry, at: "not-a-date" },
      { ...entry, secret: "不应透出" },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).not.toHaveProperty("secret");
    expect(rows[0].byName).toBe("王五");
    expect(rows[1].action).toBe("close");
  });

  it("日志只保留最近 50 条", () => {
    const rows = Array.from({ length: CORRECTION_LOG_MAX + 5 }, (_, index) =>
      buildCorrectionEntry({
        userId: "00000000-0000-4000-8000-000000000003",
        userName: null,
        taskId: "00000000-0000-4000-8000-000000000004",
        taskTitle: `任务 ${index}`,
        action: "close",
        reason: "原因",
        from: correctionSnapshot(base),
        to: { ...correctionSnapshot(base), status: "done" },
      }),
    );
    const read = readCorrections(rows);
    expect(read).toHaveLength(CORRECTION_LOG_MAX);
    expect(read[0].taskTitle).toBe("任务 5");
    expect(read.at(-1)?.taskTitle).toBe(`任务 ${CORRECTION_LOG_MAX + 4}`);
  });

  it("非数组日志返回空数组", () => {
    expect(readCorrections(null)).toEqual([]);
    expect(readCorrections({ actions: [] })).toEqual([]);
  });

  it("日志超限时优先驱逐当前操作人自己的旧条目，不挤掉他人审计", () => {
    const make = (by: string, title: string) =>
      buildCorrectionEntry({
        userId: by,
        userName: null,
        taskId: "00000000-0000-4000-8000-000000000004",
        taskTitle: title,
        action: "close",
        reason: "原因",
        from: correctionSnapshot(base),
        to: { ...correctionSnapshot(base), status: "done" },
      });
    const others = Array.from({ length: 40 }, (_, index) => make("user-other", `他人 ${index}`));
    const own = Array.from({ length: 10 }, (_, index) => make("user-self", `自己 ${index}`));
    // 把他人条目放在更旧的位置：若退化为全局 FIFO，会先丢掉“他人 0”，本断言即红。
    const next = appendCorrectionLog([...others, ...own], make("user-self", "新纠偏"));
    expect(next).toHaveLength(CORRECTION_LOG_MAX);
    // 本次超限 1 条，驱逐当前操作人最旧的 1 条；40 条他人审计完整保留。
    expect(next.filter((item) => item.by === "user-self")).toHaveLength(10);
    expect(next.some((item) => item.taskTitle === "自己 0")).toBe(false);
    expect(next.some((item) => item.taskTitle === "他人 0")).toBe(true);
    expect(next.filter((item) => item.by === "user-other")).toHaveLength(40);
    expect(next.filter((item) => item.by === "user-other")[0].taskTitle).toBe("他人 0");
  });
});
