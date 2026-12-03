import { describe, expect, it } from "vitest";
import {
  assertNoPrivateCopy,
  PRIVATE_COPY_MIN_RUN,
  PrivateCopyError,
} from "@/lib/ai/execution/private-copy";

const SOURCE = "本季度支付联调发现回调签名校验存在三个边界问题需要下周修复并补充回归测试与灰度观察";
const LONG = SOURCE.slice(0, PRIVATE_COPY_MIN_RUN);

function task(description: string) {
  return {
    type: "createTask" as const,
    title: "跟进支付联调",
    description,
    priority: "high",
  };
}

describe("确定性私密内容护栏", () => {
  it("任务描述复制材料连续片段 → 拒绝", () => {
    expect(() => assertNoPrivateCopy([task(LONG)], [SOURCE])).toThrow(PrivateCopyError);
  });

  it("只差一个字符（23 个连续字符）→ 放行", () => {
    expect(() =>
      assertNoPrivateCopy([task(SOURCE.slice(0, PRIVATE_COPY_MIN_RUN - 1))], [SOURCE]),
    ).not.toThrow();
  });

  it("空白差异不能绕过（归一化后仍是原文片段）", () => {
    const spaced = [...LONG].join(" ");
    expect(() => assertNoPrivateCopy([task(spaced)], [SOURCE])).toThrow(PrivateCopyError);
  });

  it("通知正文复制材料 → 拒绝", () => {
    expect(() =>
      assertNoPrivateCopy([{ type: "notify", userId: "u-1", message: LONG }], [SOURCE]),
    ).toThrow(PrivateCopyError);
  });

  it("决策文档允许引用材料（不在广播面）", () => {
    expect(() =>
      assertNoPrivateCopy(
        [{ type: "createDocument", title: "决策", markdown: `> ${LONG}` }],
        [SOURCE],
      ),
    ).not.toThrow();
  });

  it("无材料时不做内容比对", () => {
    expect(() => assertNoPrivateCopy([task(SOURCE)], [])).not.toThrow();
  });
});
