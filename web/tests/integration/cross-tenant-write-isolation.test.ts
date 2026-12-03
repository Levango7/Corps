import { describe, it, expect, beforeAll } from "vitest";

/**
 * 跨租户写隔离回归（2026-12-02 安全修复）
 *
 * 覆盖三条此前可达的越权路径（均为"应用层缺租户归属校验 + 目标表不在引擎层
 * RLS 保护范围"或"RLS 未通电时兜底不成立"导致）：
 *
 *   ① objectives/[oid]/key-results/[krid] 的 PATCH / DELETE
 *      旧实现只校验 `existing.objectiveId !== oid`（路径一致性），**从不校验该
 *      objective 属于 wid**；key_results 又无租户键、不在 RLS 保护集合内 ⇒
 *      持 A 租户 token 者可改/删 B 租户的关键结果，并连带改写 B 的目标进度。
 *
 *   ② sync 的 POST（task / decision / document 三个模块）
 *      旧实现按 targetId 单键定位，body.workspaceId 只约束"操作声明的租户" ⇒
 *      读面：冲突分支把他人正文（title/markdown）回给调用方；
 *      写面：把 createdAt 造为未来时间戳即跳过冲突分支，直接改写他人行。
 *
 *   ③ ai/assistant/chat 的 conversationId
 *      旧实现不校验会话归属 ⇒ 可读走他人会话历史并把自己的消息注入他人会话。
 *
 * 断言口径说明：跨租户应返回 403 还是 404（是否遮蔽资源存在性）是**尚未拍板的
 * 安全策略**，本文件沿用仓库既有容错写法（接受 401/403/404 集合），
 * 关键断言放在"目标数据确实没被改动"上——那才是越权的实质。
 *
 * 运行前提：TEST_BASE_URL 指向已启动的应用（CI 的 test / test-hardened 两条腿
 * 都会满足）；数据库需已应用 migrations（key_results.workspace_id 列由迁移
 * 20261202000000_add_key_results_workspace_id 引入）。
 */

const BASE = process.env.TEST_BASE_URL ?? "http://localhost:3000/api/v1";

/** 从 Set-Cookie 头提取 access_token（register/login 通过 httpOnly cookie 下发） */
function extractAccessToken(res: Response): string {
  const cookies = res.headers.getSetCookie?.() ?? [];
  const tokenCookie = cookies.find((c) => c.startsWith("access_token="));
  return tokenCookie?.split("=")[1]?.split(";")[0] ?? "";
}

/** 沿点号路径取值（避免 any：响应体形状随路由而异，断言只取需要的字段） */
function dig(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((acc, key) => {
    if (acc === null || typeof acc !== "object") return undefined;
    return (acc as Record<string, unknown>)[key];
  }, value);
}

/** 取数组（找不到时返回空数组，便于断言长度） */
function digArray(value: unknown, path: string): unknown[] {
  const v = dig(value, path);
  return Array.isArray(v) ? v : [];
}

/** 取字符串 */
function digString(value: unknown, path: string): string {
  const v = dig(value, path);
  return typeof v === "string" ? v : "";
}

interface Tenant {
  token: string;
  wid: string;
  userId: string;
}

async function registerTenant(prefix: string): Promise<Tenant> {
  const res = await fetch(`${BASE}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@corps.test`,
      password: "Test123456!",
      workspaceName: `${prefix} WS`,
    }),
  });
  const json: unknown = await res.json();
  return {
    token: extractAccessToken(res),
    wid: digString(json, "data.workspace.id"),
    userId: digString(json, "data.user.id"),
  };
}

async function api(
  tenant: Tenant,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${tenant.token}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

/** 租户 B 的目标 + 关键结果（作为"他人私有数据"的被攻击目标） */
let tenantA: Tenant;
let tenantB: Tenant;
let objectiveBId: string;
let keyResultBId: string;
let taskBId: string;
let documentBId: string;

const B_TASK_TITLE = "B租户的机密任务标题-不可泄露";
const B_DOC_TITLE = "B租户的机密文档标题-不可泄露";
const B_DOC_BODY = "B租户机密正文段落";

beforeAll(async () => {
  tenantA = await registerTenant("xtenant-a");
  tenantB = await registerTenant("xtenant-b");

  // B 建一个 OKR 目标 + 关键结果
  const objRes = await api(tenantB, "POST", `/workspaces/${tenantB.wid}/objectives`, {
    title: "B租户目标",
    period: "2026-Q4",
  });
  objectiveBId = digString(objRes.json, "data.id");
  expect(objectiveBId, "创建目标失败：" + JSON.stringify(objRes.json)).toBeTruthy();

  const krRes = await api(
    tenantB,
    "POST",
    `/workspaces/${tenantB.wid}/objectives/${objectiveBId}/key-results`,
    { title: "B租户关键结果", targetValue: 100 },
  );
  keyResultBId = digString(krRes.json, "data.id");
  expect(keyResultBId, "创建关键结果失败：" + JSON.stringify(krRes.json)).toBeTruthy();

  // B 建一个任务 + 一个文档（sync 路径的跨租户目标）
  const taskRes = await api(tenantB, "POST", `/workspaces/${tenantB.wid}/tasks`, {
    title: B_TASK_TITLE,
    status: "todo",
    priority: "high",
  });
  taskBId = digString(taskRes.json, "data.id");
  expect(taskBId, "创建任务失败：" + JSON.stringify(taskRes.json)).toBeTruthy();

  const docRes = await api(tenantB, "POST", `/workspaces/${tenantB.wid}/documents`, {
    title: B_DOC_TITLE,
    markdown: B_DOC_BODY,
  });
  documentBId = digString(docRes.json, "data.id");
  expect(documentBId, "创建文档失败：" + JSON.stringify(docRes.json)).toBeTruthy();
});

describe("跨租户写隔离：OKR 关键结果", () => {
  it("A 跨租户 PATCH B 的关键结果被拒，且 B 的关键结果值未被篡改", async () => {
    const res = await api(
      tenantA,
      "PATCH",
      `/workspaces/${tenantA.wid}/objectives/${objectiveBId}/key-results/${keyResultBId}`,
      { currentValue: 9999 },
    );
    // 跨租户应被拒（403/404 均属可接受集合；401 表示鉴权失败亦不算通过）
    expect([401, 403, 404]).toContain(res.status);

    // 实质断言：B 的关键结果没被改
    const detail = await api(
      tenantB,
      "GET",
      `/workspaces/${tenantB.wid}/objectives/${objectiveBId}`,
    );
    const kr = digArray(detail.json, "data.keyResults").find((k) => dig(k, "id") === keyResultBId);
    expect(kr, "B 的关键结果应仍可读").toBeTruthy();
    expect(dig(kr, "currentValue"), "B 的关键结果 currentValue 被跨租户篡改").toBe(0);
    expect(dig(kr, "targetValue")).toBe(100);
  });

  it("A 跨租户 DELETE B 的关键结果被拒，且 B 的关键结果仍在", async () => {
    const res = await api(
      tenantA,
      "DELETE",
      `/workspaces/${tenantA.wid}/objectives/${objectiveBId}/key-results/${keyResultBId}`,
    );
    expect([401, 403, 404]).toContain(res.status);

    const detail = await api(
      tenantB,
      "GET",
      `/workspaces/${tenantB.wid}/objectives/${objectiveBId}`,
    );
    const ids = digArray(detail.json, "data.keyResults").map((k) => dig(k, "id"));
    expect(ids, "B 的关键结果被跨租户删除").toContain(keyResultBId);
  });
});

describe("跨租户写隔离：sync 批量操作", () => {
  it("A 以 B 的 task/document id 发起 sync 时，不泄露 B 的正文，也不改写 B 的行", async () => {
    const now = Date.now();
    const res = await api(tenantA, "POST", "/sync", {
      workspaceId: tenantA.wid,
      operations: [
        // createdAt 造为过去 → 若跨租户目标可见，会走冲突分支并把 remote（标题/正文）回给调用方
        {
          id: "op-leak-task",
          workspaceId: tenantA.wid,
          module: "task",
          op: "update",
          targetId: taskBId,
          payload: { title: "被篡改的标题" },
          createdAt: 0,
        },
        {
          id: "op-leak-doc",
          workspaceId: tenantA.wid,
          module: "document",
          op: "update",
          targetId: documentBId,
          payload: { title: "被篡改的标题" },
          createdAt: 0,
        },
        // createdAt 造为未来 → 若跨租户目标可见，会跳过冲突分支直接改写 B 的行
        {
          id: "op-write-task",
          workspaceId: tenantA.wid,
          module: "task",
          op: "update",
          targetId: taskBId,
          payload: { title: "被篡改的标题" },
          createdAt: now + 600_000,
        },
      ],
    });

    expect(res.status).toBe(200);
    const serialized = JSON.stringify(res.json ?? {});
    expect(serialized, "sync 响应泄露了 B 租户的任务标题").not.toContain(B_TASK_TITLE);
    expect(serialized, "sync 响应泄露了 B 租户的文档标题").not.toContain(B_DOC_TITLE);
    expect(serialized, "sync 响应泄露了 B 租户的文档正文").not.toContain(B_DOC_BODY);

    // 实质断言：B 的任务未被改写
    const taskB = await api(tenantB, "GET", `/workspaces/${tenantB.wid}/tasks/${taskBId}`);
    expect(digString(taskB.json, "data.title"), "B 的任务标题被跨租户改写").toBe(B_TASK_TITLE);

    // B 的文档也未被改写
    const docB = await api(tenantB, "GET", `/workspaces/${tenantB.wid}/documents/${documentBId}`);
    expect(digString(docB.json, "data.title"), "B 的文档标题被跨租户改写").toBe(B_DOC_TITLE);
  });
});

describe("跨租户写隔离：AI 助理会话", () => {
  it("A 以 B 的 conversationId 发起对话被拒（AI 未配置时该用例不成立）", async () => {
    const aiConfigured = Boolean(process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY);
    if (!aiConfigured) {
      // 未配 AI 密钥时路由在配置检查处即返回，不会走到会话归属校验；
      // 此时该断言无意义，明确跳过而不是假装通过。
      console.warn("[跨租户写隔离] 未配置 AI 密钥，跳过 ai/assistant/chat 会话归属用例");
      return;
    }

    // B 先建一个会话
    const convRes = await api(tenantB, "POST", "/ai/assistant/chat", {
      wid: tenantB.wid,
      message: "B的私有会话消息",
      phase: "created",
    });
    const convId = digString(convRes.json, "data.conversationId");
    expect(convId, "B 建会话失败：" + JSON.stringify(convRes.json)).toBeTruthy();

    // A 拿 B 的 conversationId 发消息 → 必须被拒
    const res = await api(tenantA, "POST", "/ai/assistant/chat", {
      wid: tenantA.wid,
      message: "注入的内容",
      phase: "created",
      conversationId: convId,
    });
    expect([401, 403, 404]).toContain(res.status);
  });
});
