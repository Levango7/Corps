import http from "node:http";

/**
 * 决策执行 E2E 专用 stub 模型服务（OpenAI 兼容 /v1/chat/completions）。
 *
 * 为什么用真 HTTP 而不是 mock 模块：被测进程是独立启动的 `next start`，
 * 只有把 DEEPSEEK_BASE_URL 指向本机 stub，才能在不花钱、不依赖外网的前提下
 * 走完「POST /ai/execution → AI SDK 解析 → 校验 → pending → cron worker → 文档/任务/通知」
 * 整条生产路径。响应是确定性的，不随工作区/测试数据变化（负责人一律取 prompt
 * 里「委托人 userId」，来源编号固定 [S1]）。
 */

export interface StubLlmServer {
  port: number;
  /** 收到的 /v1/chat/completions 请求数（供用例确认确实走到了 stub） */
  requests: number;
  close(): Promise<void>;
}

const ACTOR_RE =
  /##\s*委托人\s*\n+\s*userId:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const SOURCE_TITLE_RE = /### \[S1\] [^\n]*?：([^\n]+)/;

interface ChatMessage {
  role?: unknown;
  content?: unknown;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const text = (part as { text?: unknown }).text;
      return typeof text === "string" ? text : "";
    })
    .join("\n");
}

function promptOf(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const messages = (body as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return "";
  return (messages as ChatMessage[])
    .filter((message) => message && message.role !== "system")
    .map((message) => textOf(message.content))
    .join("\n");
}

/** 构造一份满足决策执行契约的确定性方案（文档 + 指派任务 + 通知）。 */
export function buildStubDecisionPlan(prompt: string): {
  summary: string;
  reasoning: string;
  actions: Array<Record<string, unknown>>;
} {
  const actorId = prompt.match(ACTOR_RE)?.[1];
  if (!actorId) throw new Error("stub LLM: prompt 缺少委托人 userId");
  const sourceTitle = prompt.match(SOURCE_TITLE_RE)?.[1]?.trim();
  if (!sourceTitle) throw new Error("stub LLM: prompt 缺少 [S1] 来源材料");

  return {
    summary: "支付系统复盘决策已形成并安排后续执行",
    reasoning: "依据会议纪要 [S1] 形成决策结论，并指派后续任务、通知负责人。",
    actions: [
      {
        type: "createDocument",
        title: "支付系统复盘决策",
        markdown: [
          "# 支付系统复盘决策",
          "",
          "## 决策结论",
          "",
          "回滚限流阈值配置，并由负责人验证 24 小时。[S1]「支付网关在 11 月两次出现限流阈值配置错误，导致重试风暴。」",
          "",
          "## 风险与待确认",
          "",
          "材料未覆盖其他风险与后续负责人变更。",
        ].join("\n"),
      },
      {
        type: "createTask",
        title: "验证限流阈值回滚结果",
        description: "按决策安排完成验证并在任务中回报结果。",
        priority: "high",
        assigneeId: actorId,
      },
      {
        type: "notify",
        userId: actorId,
        message: "决策已执行：请查看决策文档并跟进后续任务。",
      },
    ],
  };
}

export function startStubLlmServer(port: number): Promise<StubLlmServer> {
  const state = { requests: 0 };
  const server = http.createServer((req, res) => {
    const fail = (status: number, message: string) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message, type: "invalid_request_error" } }));
    };
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      fail(404, "stub LLM only serves POST /v1/chat/completions");
      return;
    }
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        fail(400, "request body is not JSON");
        return;
      }
      state.requests++;
      let plan: ReturnType<typeof buildStubDecisionPlan>;
      try {
        plan = buildStubDecisionPlan(promptOf(body));
      } catch (error) {
        fail(500, error instanceof Error ? error.message : String(error));
        return;
      }
      const payload = {
        id: `chatcmpl-stub-${state.requests}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: (body as { model?: string }).model ?? "stub-model",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: JSON.stringify(plan) },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 180, total_tokens: 300 },
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve({
        port,
        get requests() {
          return state.requests;
        },
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}
