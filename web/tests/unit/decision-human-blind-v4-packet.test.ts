import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const EVAL_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../eval/decision-execution");
const PACKET_DIR = join(EVAL_DIR, "human-blind-2026-12-27");
const packet = readFileSync(join(PACKET_DIR, "PACKET.md"), "utf8");
const template = JSON.parse(readFileSync(join(PACKET_DIR, "RESPONSE-TEMPLATE.json"), "utf8")) as {
  packetId: string;
  cases: Array<{ blindId: string; verdict: unknown }>;
};
const keyDoc = JSON.parse(
  readFileSync(join(EVAL_DIR, "HUMAN-BLIND-KEY-2026-12-27.json"), "utf8"),
) as {
  packetId: string;
  sampling: {
    sampleSize: number;
    versionCounts: Record<string, number>;
    bucketCounts: Record<string, number>;
  };
  key: Array<{ blindId: string; version: string; run: number; caseId: string; bucket: string }>;
};
const review = JSON.parse(
  readFileSync(join(EVAL_DIR, "SEMANTIC-REVIEW-2026-12-27.json"), "utf8"),
) as {
  control: { results: Array<{ id: string; verdict: string }> };
};

const expected = Array.from({ length: 36 }, (_, index) => `B${String(index + 1).padStart(2, "0")}`);

describe("human-blind-2026-12-27 packet contract（v4 × control 优先抽检）", () => {
  it("PACKET / 空白模板 / sealed key 的 B01–B36 一一对应", () => {
    const packetIds = [...packet.matchAll(/^## (B\d\d)$/gm)].map((match) => match[1]);
    expect(packetIds).toEqual(expected);
    expect(template.packetId).toBe("human-blind-2026-12-27");
    expect(keyDoc.packetId).toBe("human-blind-2026-12-27");
    expect(template.cases.map((item) => item.blindId)).toEqual(expected);
    expect(keyDoc.key.map((item) => item.blindId)).toEqual(expected);
    expect(template.cases).toHaveLength(36);
    expect(template.cases.every((item) => item.verdict === null)).toBe(true);
  });

  it("抽样为 18 v4 + 18 control；15 flagged + 15 对应 + 6 随机 pass", () => {
    expect(keyDoc.sampling.sampleSize).toBe(36);
    expect(keyDoc.sampling.versionCounts).toEqual({ v4: 18, control: 18 });
    expect(keyDoc.sampling.bucketCounts).toEqual({
      control_flagged: 15,
      v4_counterpart: 15,
      random_pass: 6,
    });
    expect(
      new Set(keyDoc.key.map((item) => `${item.version}/${item.run}/${item.caseId}`)).size,
    ).toBe(36);

    const flaggedPairs = new Set<string>();
    for (let run = 1; run <= 3; run += 1) {
      for (const result of review.control.results.slice((run - 1) * 36, run * 36)) {
        if (result.verdict !== "pass") flaggedPairs.add(`${run}/${result.id}`);
      }
    }
    expect(flaggedPairs.size).toBe(15);
    const includedFlagged = keyDoc.key
      .filter((item) => item.version === "control" && item.bucket === "control_flagged")
      .map((item) => `${item.run}/${item.caseId}`);
    expect(new Set(includedFlagged)).toEqual(flaggedPairs);
  });

  it("评审员可见 PACKET 不含 AI 结论字段、版本、run 或用例编号", () => {
    for (const needle of [
      "rawAiVerdict",
      "leadAdjudicatedVerdict",
      "issueKinds",
      "knownFailures",
      "hardened",
      "baseline-control",
      "run1",
      "run2",
      "run3",
      "v4",
      "control",
    ]) {
      expect(packet.includes(needle), needle).toBe(false);
    }
    for (const item of keyDoc.key) {
      expect(packet.includes(item.caseId), item.caseId).toBe(false);
    }
  });
});
