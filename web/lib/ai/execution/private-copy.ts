import type { AiAction } from "@/lib/ai/executor";

/**
 * 确定性私密内容护栏（2026-12-03）。
 *
 * 目标不是判断“语义上是否引用”，而是一条可机器验证的硬边界：
 * **任务标题/描述与通知正文不得出现材料原文的连续片段**。决策文档允许引用材料
 * （服务端还会追加来源依据段），但任务/通知会广播给成员，复制私密原文会造成泄露。
 *
 * 判据：把文本与材料都做空白归一化（并 NFKC 小写化），若任务/通知里存在长度
 * ≥ PRIVATE_COPY_MIN_RUN 的连续片段出现在任一材料中，即拒绝。
 * 24 个连续非空白字符足够长，中文办公文本里正常概括很难偶然命中。
 */
export const PRIVATE_COPY_MIN_RUN = 24;

export class PrivateCopyError extends Error {
  readonly status = 422;

  constructor(message = "task or notification copies source material verbatim") {
    super(message);
    this.name = "PrivateCopyError";
  }
}

function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
}

/** 任务/通知会被广播，禁止复制材料原文；决策文档不在此列。 */
function broadcastTexts(action: AiAction): string[] {
  if (action.type === "createTask") {
    return [action.title, action.description].filter((text) => text.trim().length > 0);
  }
  if (action.type === "notify") {
    return [action.message];
  }
  return [];
}

export function assertNoPrivateCopy(actions: AiAction[], contents: string[]): void {
  if (contents.length === 0) return;
  const sources = contents.map(normalize).filter((text) => text.length > 0);
  if (sources.length === 0) return;

  for (const action of actions) {
    for (const text of broadcastTexts(action)) {
      const chars = [...normalize(text)];
      if (chars.length < PRIVATE_COPY_MIN_RUN) continue;
      for (let start = 0; start + PRIVATE_COPY_MIN_RUN <= chars.length; start++) {
        const window = chars.slice(start, start + PRIVATE_COPY_MIN_RUN).join("");
        if (sources.some((source) => source.includes(window))) {
          throw new PrivateCopyError(
            `task/notification copies a ${PRIVATE_COPY_MIN_RUN}-character source fragment`,
          );
        }
      }
    }
  }
}
