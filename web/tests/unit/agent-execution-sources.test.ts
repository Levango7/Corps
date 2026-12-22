import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runWithWorkspace: vi.fn(),
  checkDocumentPermission: vi.fn(),
  findMinutes: vi.fn(),
  findDocument: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ runWithWorkspace: mocks.runWithWorkspace }));
vi.mock("@/lib/document-permission-check", () => ({
  checkDocumentPermission: mocks.checkDocumentPermission,
}));

import {
  appendSourceEvidence,
  assertCitationRange,
  assertSourceCitations,
  ExecutionSourceError,
  loadExecutionSources,
  stripReservedEvidenceSection,
  type ExecutionSourceRef,
} from "@/lib/ai/execution/sources";
import { buildDecisionExecutionSystemPrompt } from "@/lib/ai/prompts/orchestration";
import { EXECUTION_MAX_OUTPUT_TOKENS } from "@/lib/ai/execution/plan";

const updatedAt = new Date("2026-11-30T08:00:00.000Z");

const meetingRow = {
  id: "00000000-0000-4000-8000-000000000010",
  title: "季度项目复盘",
  content: "项目延期两周，原因是支付联调阻塞。",
  actionItems: [
    {
      title: "完成支付联调",
      assigneeId: "00000000-0000-4000-8000-000000000001",
      dueDate: "2026-12-05T00:00:00.000Z",
      done: false,
    },
  ],
  attendees: [{ userId: "00000000-0000-4000-8000-000000000001", name: "张三", role: "host" }],
  updatedAt,
};

const workspaceDocument = {
  id: "00000000-0000-4000-8000-000000000020",
  title: "支付项目总结",
  markdown: "草稿内容",
  publishedMarkdown: "已发布结论：先修复阻塞再扩范围。",
  visibility: "workspace",
  authorId: "00000000-0000-4000-8000-000000000099",
  updatedAt,
};

describe("decision execution sources", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.runWithWorkspace.mockImplementation(async (_wid, fn) =>
      fn({
        meetingMinutes: { findFirst: mocks.findMinutes },
        document: { findFirst: mocks.findDocument },
      }),
    );
    mocks.checkDocumentPermission.mockResolvedValue(false);
  });

  it("读取会议纪要正文和行动项，不把参会人名单送第三方模型", async () => {
    mocks.findMinutes.mockResolvedValue(meetingRow);
    const bundle = await loadExecutionSources("wid-1", "user-1", "member", [
      { type: "meeting_minutes", id: meetingRow.id },
    ]);

    expect(mocks.findMinutes).toHaveBeenCalledWith({
      where: { id: meetingRow.id, workspaceId: "wid-1" },
      select: {
        id: true,
        title: true,
        content: true,
        actionItems: true,
        updatedAt: true,
      },
    });
    expect(bundle.refs).toEqual([
      expect.objectContaining({
        type: "meeting_minutes",
        id: meetingRow.id,
        title: "季度项目复盘",
        revision: "meeting_minutes",
        truncated: false,
      }),
    ]);
    expect(bundle.refs[0]?.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(bundle.prompt).toContain("[S1]");
    expect(bundle.prompt).toContain("项目延期两周");
    expect(bundle.prompt).toContain("完成支付联调");
    expect(bundle.prompt).not.toContain("参会人");
    expect(bundle.prompt).not.toContain("张三");
  });

  it("workspace 可见文档无需额外授权，并优先使用已发布正文", async () => {
    mocks.findDocument.mockResolvedValue(workspaceDocument);
    const bundle = await loadExecutionSources("wid-1", "user-1", "member", [
      { type: "document", id: workspaceDocument.id },
    ]);

    expect(mocks.checkDocumentPermission).not.toHaveBeenCalled();
    expect(bundle.refs[0]).toMatchObject({
      type: "document",
      revision: "published",
      title: "支付项目总结",
    });
    expect(bundle.prompt).toContain("已发布结论");
    expect(bundle.prompt).not.toContain("草稿内容");
  });

  it("私有文档必须通过文档权限检查；拒绝时不泄露文档是否存在", async () => {
    mocks.findDocument.mockResolvedValue({
      ...workspaceDocument,
      visibility: "private",
    });
    await expect(
      loadExecutionSources("wid-1", "user-2", "member", [
        { type: "document", id: workspaceDocument.id },
      ]),
    ).rejects.toMatchObject({
      name: "ExecutionSourceError",
      message: "selected material is unavailable",
    });

    mocks.checkDocumentPermission.mockResolvedValue(true);
    await expect(
      loadExecutionSources("wid-1", "user-2", "member", [
        { type: "document", id: workspaceDocument.id },
      ]),
    ).resolves.toMatchObject({ refs: [expect.objectContaining({ id: workspaceDocument.id })] });
  });

  it("跨工作区或已删除材料 fail-closed", async () => {
    mocks.findMinutes.mockResolvedValue(null);
    await expect(
      loadExecutionSources("wid-1", "user-1", "owner", [
        { type: "meeting_minutes", id: "00000000-0000-4000-8000-000000000099" },
      ]),
    ).rejects.toBeInstanceOf(ExecutionSourceError);

    mocks.findDocument.mockResolvedValue(null);
    await expect(
      loadExecutionSources("wid-1", "user-1", "owner", [
        { type: "document", id: "00000000-0000-4000-8000-000000000098" },
      ]),
    ).rejects.toBeInstanceOf(ExecutionSourceError);
  });

  it("重复来源只读取一次；超过三项直接拒绝", async () => {
    mocks.findMinutes.mockResolvedValue(meetingRow);
    const bundle = await loadExecutionSources("wid-1", "user-1", "owner", [
      { type: "meeting_minutes", id: meetingRow.id },
      { type: "meeting_minutes", id: meetingRow.id },
    ]);
    expect(bundle.refs).toHaveLength(1);
    expect(mocks.findMinutes).toHaveBeenCalledTimes(1);

    await expect(
      loadExecutionSources("wid-1", "user-1", "owner", [
        { type: "meeting_minutes", id: "00000000-0000-4000-8000-000000000001" },
        { type: "meeting_minutes", id: "00000000-0000-4000-8000-000000000002" },
        { type: "meeting_minutes", id: "00000000-0000-4000-8000-000000000003" },
        { type: "meeting_minutes", id: "00000000-0000-4000-8000-000000000004" },
      ]),
    ).rejects.toThrow("too many selected materials");
  });

  it("超长材料按总预算截断，并记录完整字符数与截断事实", async () => {
    mocks.findMinutes.mockResolvedValue({
      ...meetingRow,
      content: "甲".repeat(6_500),
      actionItems: [],
      attendees: [],
    });
    const bundle = await loadExecutionSources("wid-1", "user-1", "owner", [
      { type: "meeting_minutes", id: meetingRow.id },
    ]);
    expect(bundle.refs[0]).toMatchObject({
      contentChars: 6_500,
      includedChars: 6_000,
      truncated: true,
    });
    expect(bundle.prompt).toContain("材料已截断");
    expect(bundle.prompt).toContain("前 6000/6500 个字符");
  });

  it("astral 字符按码点截断，截断事实与字符数保持一致", async () => {
    mocks.findMinutes.mockResolvedValue({
      ...meetingRow,
      content: "𠀀".repeat(7_000),
      actionItems: [],
      attendees: [],
    });
    const bundle = await loadExecutionSources("wid-1", "user-1", "owner", [
      { type: "meeting_minutes", id: meetingRow.id },
    ]);
    expect(bundle.refs[0]).toMatchObject({
      contentChars: 7_000,
      includedChars: 6_000,
      truncated: true,
    });
    expect(bundle.refs[0]!.includedChars).toBeLessThanOrEqual(bundle.refs[0]!.contentChars);
  });

  it("无材料时提示词禁止伪造 S 引用，有材料时才要求引用", () => {
    expect(buildDecisionExecutionSystemPrompt(false)).toContain("不得写 [S#]");
    expect(buildDecisionExecutionSystemPrompt(true)).toContain("[S1]「原文摘录」");
  });

  it("提示词明确禁止裸 [S#]、无材料时任何字段都禁 [S#]，并告知输出预算", () => {
    const withSources = buildDecisionExecutionSystemPrompt(true);
    expect(withSources).toContain("只在正文里单独写 [S1]");
    expect(withSources).toContain("重新写 [S1]「同一段原文摘录」");
    expect(withSources).toContain("不要在解释、风险或说明句里单独写“材料 [S1]”或“依据 [S2]”");
    expect(withSources).toContain(`${EXECUTION_MAX_OUTPUT_TOKENS} output tokens`);
    expect(withSources).toContain("可见答案（不含 reasoning）");

    const withoutSources = buildDecisionExecutionSystemPrompt(false);
    expect(withoutSources).toContain("包括 summary、reasoning、文档、任务与通知中的任何位置");
  });

  it("绑定材料时每个 [S#] 后必须紧跟对应材料的原文摘录", () => {
    const sources = ["项目延期两周，原因是支付联调阻塞。"];
    expect(() => assertSourceCitations("# 决策\n无引用", sources)).toThrow(
      "must cite bound materials",
    );
    expect(() => assertSourceCitations("# 决策 [S2]「项目延期两周，原因」", sources)).toThrow(
      "unbound material",
    );
    expect(() => assertSourceCitations("# 决策 [S1]", sources)).toThrow("verbatim quote");
    expect(() => assertSourceCitations("# 决策 [S1]「不是原文而是编造的内容」", sources)).toThrow(
      "does not appear",
    );
    expect(() => assertSourceCitations("# 决策 [S1]「项目延期」", sources)).toThrow("too short");
    expect(() => assertSourceCitations("# 决策 [S1]「项目延期两周，原因」", sources)).not.toThrow();
    expect(() =>
      assertSourceCitations("# 决策 [S1]： “项目延期两周，原因是支付联调阻塞”", sources),
    ).not.toThrow();
    expect(() => assertSourceCitations("纯文本委托", [])).not.toThrow();
    expect(() => assertSourceCitations("伪造 [S1]", [])).toThrow("without bound materials");
    expect(() => assertCitationRange("任务 [S99]", 1)).toThrow("unbound material");
    expect(() => assertCitationRange("任务 [S1]", 1)).not.toThrow();
  });

  it("引文校验做空白 / 大小写 / NFKC 归一化，并拒绝跨来源张冠李戴", () => {
    const sources = ["项目延期\n两周，原因是支付联调阻塞。", "Revenue grew １２％ year over year."];
    expect(() =>
      assertSourceCitations("# 决策 [S1]「项目延期 两周，原因」", sources),
    ).not.toThrow();
    expect(() =>
      assertSourceCitations('# 决策 [S2] "revenue grew 12% year"', sources),
    ).not.toThrow();
    expect(() => assertSourceCitations("# 决策 [S2]「项目延期两周，原因」", sources)).toThrow(
      "does not appear",
    );
    expect(() =>
      assertSourceCitations("# 决策 [S1]「项目延期\n两周，原因」", sources),
    ).not.toThrow();
  });

  it("模型伪造的系统依据段会被剥离，不污染服务端追加段", () => {
    const text =
      "# 决策\n\n## 材料依据（系统生成）\n- [S9] 伪造\n\n## 后续\n真实内容\n\n## 材料依据（系统生成）\n尾巴";
    expect(stripReservedEvidenceSection(text)).toBe("# 决策\n\n## 后续\n真实内容");
  });

  it("系统依据段不接受模型伪造，始终按服务端 refs 生成", () => {
    const refs: ExecutionSourceRef[] = [
      {
        type: "document",
        id: "doc-1",
        title: "<b>支付总结</b>",
        revision: "published",
        updatedAt: updatedAt.toISOString(),
        contentHash: "a".repeat(64),
        contentChars: 10,
        includedChars: 10,
        truncated: true,
      },
    ];
    const result = appendSourceEvidence("# 决策\n\n结论 [S9]", refs);
    expect(result).toContain("## 材料依据（系统生成）");
    expect(result).toContain("[S1] 文档《b支付总结/b》");
    expect(result).toContain("材料已截断");
    expect(result).not.toContain("<b>");
    expect(appendSourceEvidence("正文", [])).toBe("正文");

    const linkTitle = appendSourceEvidence("正文", [
      {
        ...refs[0]!,
        title: "[点击](javascript:alert(1))",
        truncated: false,
      },
    ]);
    expect(linkTitle).not.toContain("](javascript");
    expect(linkTitle).toContain("\\[点击\\]\\(javascript");
  });
});
