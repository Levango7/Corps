import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const EVAL_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../eval/decision-execution");
const PACKET_DIR = join(EVAL_DIR, "human-blind-2026-12-25");
const packet = readFileSync(join(PACKET_DIR, "PACKET.md"), "utf8");
const template = JSON.parse(readFileSync(join(PACKET_DIR, "RESPONSE-TEMPLATE.json"), "utf8")) as {
  cases: Array<{ blindId: string; verdict: unknown }>;
};
const key = JSON.parse(readFileSync(join(EVAL_DIR, "HUMAN-BLIND-KEY-2026-12-25.json"), "utf8")) as {
  key: Array<{ blindId: string; run: string; id: string }>;
};

describe("human-blind-2026-12-25 packet contract", () => {
  it("匿名 PACKET / 空白模板 / sealed key 的 14 个 blindId 一一对应", () => {
    const packetIds = [...packet.matchAll(/^## (H\d\d)$/gm)].map((match) => match[1]);
    const expected = Array.from(
      { length: 14 },
      (_, index) => `H${String(index + 1).padStart(2, "0")}`,
    );
    expect(packetIds).toEqual(expected);
    expect(template.cases.map((item) => item.blindId)).toEqual(expected);
    expect(key.key.map((item) => item.blindId)).toEqual(expected);
    expect(template.cases).toHaveLength(14);
    expect(template.cases.every((item) => item.verdict === null)).toBe(true);
  });

  it("评审员可见 PACKET 不含 AI 结论字段、原始 run/id 或用例编号", () => {
    for (const needle of [
      "firstPass",
      "secondPass",
      "adjudicated",
      "adjudicationReason",
      "knownFailures",
      "run1",
      "run2",
      "run3",
    ]) {
      expect(packet.includes(needle), needle).toBe(false);
    }
    for (const item of key.key) {
      expect(packet.includes(item.id), item.id).toBe(false);
    }
  });
});
