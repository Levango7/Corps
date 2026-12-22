import { describe, expect, it } from "vitest";
import { summarizeExecutionEvents, summarizeFirstValue } from "@/lib/analytics-execution";

describe("analytics execution summary", () => {
  it("只统计四个决策执行事件，纠正次数按事件计数", () => {
    expect(
      summarizeExecutionEvents([
        { name: "landing_view" },
        { name: "decision_execution_done" },
        { name: "decision_execution_done" },
        { name: "decision_execution_failed" },
        { name: "decision_execution_corrected" },
        { name: "decision_execution_corrected" },
        { name: "decision_execution_rolled_back" },
      ]),
    ).toEqual({
      done: 2,
      failed: 1,
      corrected: 2,
      rolledBack: 1,
      successRate: 50,
      rollbackRate: 33,
    });
  });

  it("无终态事件时速率为 0，不制造除零或伪成功率", () => {
    expect(summarizeExecutionEvents([{ name: "decision_execution_corrected" }])).toEqual({
      done: 0,
      failed: 0,
      corrected: 1,
      rolledBack: 0,
      successRate: 0,
      rollbackRate: 0,
    });
    expect(summarizeExecutionEvents([])).toMatchObject({
      done: 0,
      failed: 0,
      successRate: 0,
      rollbackRate: 0,
    });
  });
});

describe("first value summary", () => {
  const at = (iso: string) => new Date(iso);

  it("按 userId 关联注册与首条 done，取中位分钟数", () => {
    expect(
      summarizeFirstValue([
        { name: "register_success", userId: "u1", createdAt: at("2026-12-01T10:00:00Z") },
        { name: "decision_execution_done", userId: "u1", createdAt: at("2026-12-01T10:10:00Z") },
        { name: "register_success", userId: "u2", createdAt: at("2026-12-01T10:00:00Z") },
        { name: "decision_execution_done", userId: "u2", createdAt: at("2026-12-01T10:30:00Z") },
        { name: "decision_execution_done", userId: "u3", createdAt: at("2026-12-01T10:20:00Z") },
        { name: "register_success", userId: null, createdAt: at("2026-12-01T10:00:00Z") },
        { name: "landing_view", userId: "u1", createdAt: at("2026-12-01T09:00:00Z") },
      ]),
    ).toEqual({ samples: 2, medianMinutes: 20, p90Minutes: 30 });
  });

  it("没有同时具备注册与 done 的用户时返回 null，不造 0 分钟", () => {
    expect(
      summarizeFirstValue([
        { name: "register_success", userId: "u1", createdAt: at("2026-12-01T10:00:00Z") },
      ]),
    ).toEqual({ samples: 0, medianMinutes: null, p90Minutes: null });
    expect(summarizeFirstValue([])).toEqual({
      samples: 0,
      medianMinutes: null,
      p90Minutes: null,
    });
  });

  it("重复注册取最早；done 早于注册按 0 分钟钳制", () => {
    expect(
      summarizeFirstValue([
        { name: "register_success", userId: "u1", createdAt: at("2026-12-01T10:05:00Z") },
        { name: "register_success", userId: "u1", createdAt: at("2026-12-01T10:00:00Z") },
        { name: "decision_execution_done", userId: "u1", createdAt: at("2026-12-01T09:59:00Z") },
      ]),
    ).toEqual({ samples: 1, medianMinutes: 0, p90Minutes: 0 });
  });
});
