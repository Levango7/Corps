import { describe, it, expect, beforeAll } from "vitest";
import {
  BASE,
  registerUser,
  inviteMember,
  authHeader,
  createTask,
  createDecision,
} from "../helpers";

/**
 * RBAC 权限集成测试
 *
 * 覆盖矩阵：
 * ┌─────────┬──────────┬──────────┬──────────┬─────────┐
 * │ 操作    │ owner    │ admin    │ member   │ outsider│
 * ├─────────┼──────────┼──────────┼──────────┼─────────┤
 * │ 邀请成员 │ ✓        │ ✓        │ ✗ 403    │ 403     │
 * │ 改角色  │ ✓        │ ✓        │ ✗ 403    │ 403     │
 * │ 移除成员 │ ✓        │ ✓        │ ✗ 403    │ 403     │
 * │ 计费    │ ✓        │ ✗ 403    │ ✗ 403    │ 403     │
 * │ 读任务  │ ✓        │ ✓        │ ✓        │ 403     │
 * │ 建任务  │ ✓        │ ✓        │ ✓        │ 403     │
 * └─────────┴──────────┴──────────┴──────────┴─────────┘
 *
 * outsider 列恒 403：outsider 用的是 register 令牌，其 wid 绑的是 outsider 自己的
 * 工作区；访问本工作区 URL 时 getWorkspaceContextV2 的 wid 守卫在成员查询前短路为
 * workspace_mismatch（403）。即便令牌不带 wid 落到成员校验层，也是 not_a_member
 * （403）。两分支同一状态码，故 outsider 列不存在 401。
 *
 * 另有独立的 "RBAC: viewer 只读角色" 用例组。viewer 列是后补的：
 * lib/permissions.ts 的矩阵一直声明 viewer 全只读，但本文件原先只有
 * owner/admin/member/outsider 四列、viewer 零覆盖，于是"只读成员可以建/改任务"
 * 长期无人发现。
 */

interface TestFixture {
  owner: { user: { id: string; email: string }; accessToken: string; workspace: { id: string } };
  admin: { user: { id: string; email: string }; accessToken: string };
  member: { user: { id: string; email: string }; accessToken: string };
  viewer: { user: { id: string; email: string }; accessToken: string };
  outsider: { user: { id: string; email: string }; accessToken: string; workspace: { id: string } };
  wid: string;
  /** 决策锚点（AI 写操作必须绑定一条已存在的决策，2026-12-02） */
  decisionId: string;
}

let fixture: TestFixture;

beforeAll(async () => {
  // Arrange - 创建 owner 工作区
  const owner = await registerUser({ prefix: "rbac-owner", workspaceName: "RBAC 工作区" });
  const adminUser = await registerUser({ prefix: "rbac-admin" });
  const memberUser = await registerUser({ prefix: "rbac-member" });
  const outsider = await registerUser({ prefix: "rbac-outsider" });

  // owner 邀请 admin 和 member 加入工作区（默认 role=member）
  const inviteAdmin = await inviteMember(
    owner.accessToken,
    owner.workspace.id,
    adminUser.user.email,
  );
  expect(inviteAdmin.status).toBe(201);
  const inviteMemberRes = await inviteMember(
    owner.accessToken,
    owner.workspace.id,
    memberUser.user.email,
  );
  expect(inviteMemberRes.status).toBe(201);

  // owner 把 adminUser 的角色升级为 admin
  const promoteRes = await fetch(
    `${BASE}/workspaces/${owner.workspace.id}/members/${adminUser.user.id}`,
    {
      method: "PATCH",
      headers: { ...authHeader(owner.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin" }),
    },
  );
  expect(promoteRes.status).toBe(200);

  // admin/member 需要刷新 token 才能拿到新角色的 access_token
  // 用 login 重新登录获取带新角色的 token
  const adminLogin = await fetch(`${BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: adminUser.user.email, password: "Test123456!" }),
  });

  const adminCookies = adminLogin.headers.getSetCookie?.() ?? [];
  const adminToken = adminCookies
    .find((c) => c.startsWith("access_token="))
    ?.split("=")[1]
    ?.split(";")[0];

  // admin 的 access_token 仍指向其自有工作区，需要 refresh 切换到 owner 工作区
  const adminRefresh = await fetch(`${BASE}/auth/refresh`, {
    method: "POST",
    headers: { Cookie: adminCookies.join("; "), "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId: owner.workspace.id }),
  });
  const adminRefreshCookies = adminRefresh.headers.getSetCookie?.() ?? [];
  const adminWidToken = adminRefreshCookies
    .find((c) => c.startsWith("access_token="))
    ?.split("=")[1]
    ?.split(";")[0];

  const memberLogin = await fetch(`${BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: memberUser.user.email, password: "Test123456!" }),
  });

  const memberCookies = memberLogin.headers.getSetCookie?.() ?? [];

  const memberRefresh = await fetch(`${BASE}/auth/refresh`, {
    method: "POST",
    headers: { Cookie: memberCookies.join("; "), "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId: owner.workspace.id }),
  });
  const memberRefreshCookies = memberRefresh.headers.getSetCookie?.() ?? [];
  const memberWidToken = memberRefreshCookies
    .find((c) => c.startsWith("access_token="))
    ?.split("=")[1]
    ?.split(";")[0];

  // viewer 只读成员：矩阵声明 viewer 对 tasks 只有 "r"，此前整条矩阵没有 viewer 用例，
  // 所以"只读成员可写"这个缺陷长期无人发现。
  const viewerUser = await registerUser({ prefix: "rbac-viewer" });
  const inviteViewer = await inviteMember(
    owner.accessToken,
    owner.workspace.id,
    viewerUser.user.email,
  );
  expect(inviteViewer.status).toBe(201);
  const setViewerRes = await fetch(
    `${BASE}/workspaces/${owner.workspace.id}/members/${viewerUser.user.id}`,
    {
      method: "PATCH",
      headers: { ...authHeader(owner.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ role: "viewer" }),
    },
  );
  expect(setViewerRes.status).toBe(200);

  const viewerLogin = await fetch(`${BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: viewerUser.user.email, password: "Test123456!" }),
  });
  const viewerCookies = viewerLogin.headers.getSetCookie?.() ?? [];
  const viewerRefresh = await fetch(`${BASE}/auth/refresh`, {
    method: "POST",
    headers: { Cookie: viewerCookies.join("; "), "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId: owner.workspace.id }),
  });
  const viewerRefreshCookies = viewerRefresh.headers.getSetCookie?.() ?? [];
  const viewerWidToken = viewerRefreshCookies
    .find((c) => c.startsWith("access_token="))
    ?.split("=")[1]
    ?.split(";")[0];

  fixture = {
    owner: {
      user: { id: owner.user.id, email: owner.user.email },
      accessToken: owner.accessToken,
      workspace: owner.workspace,
    },
    admin: {
      user: { id: adminUser.user.id, email: adminUser.user.email },
      accessToken: adminWidToken ?? adminToken ?? "",
    },
    member: {
      user: { id: memberUser.user.id, email: memberUser.user.email },
      accessToken: memberWidToken ?? "",
    },
    viewer: {
      user: { id: viewerUser.user.id, email: viewerUser.user.email },
      accessToken: viewerWidToken ?? "",
    },
    outsider: {
      user: { id: outsider.user.id, email: outsider.user.email },
      accessToken: outsider.accessToken,
      workspace: outsider.workspace,
    },
    wid: owner.workspace.id,
    decisionId: "",
  };

  // 决策锚点（AI 写操作必须绑定一条已存在的决策，2026-12-02）：
  // owner 建一条任务并在任务下建一条决策，作为 fixture 的决策引用。
  const anchorTask = await createTask(owner.accessToken, owner.workspace.id, {
    title: "RBAC 决策锚点任务",
    status: "todo",
    priority: "medium",
  });
  expect(anchorTask.status).toBe(201);
  const anchorDecision = await createDecision(
    owner.accessToken,
    owner.workspace.id,
    anchorTask.body.data!.id,
    "## 决策\n\nRBAC 夹具的决策锚点。",
  );
  expect(anchorDecision.status).toBe(201);
  fixture.decisionId = anchorDecision.body.data!.id;
});

describe("RBAC: 邀请成员权限", () => {
  it("owner 可以邀请成员", async () => {
    const newUser = await registerUser({ prefix: "rbac-invite-by-owner" });
    const res = await inviteMember(fixture.owner.accessToken, fixture.wid, newUser.user.email);
    expect(res.status).toBe(201);
  });

  it("admin 可以邀请成员", async () => {
    const newUser = await registerUser({ prefix: "rbac-invite-by-admin" });
    const res = await inviteMember(fixture.admin.accessToken, fixture.wid, newUser.user.email);
    expect(res.status).toBe(201);
  });

  it("member 邀请成员返回 403", async () => {
    const newUser = await registerUser({ prefix: "rbac-invite-by-member" });
    const res = await inviteMember(fixture.member.accessToken, fixture.wid, newUser.user.email);
    expect(res.status).toBe(403);
  });

  it("外部用户（非成员）邀请返回 403", async () => {
    const newUser = await registerUser({ prefix: "rbac-invite-by-outsider" });
    const res = await inviteMember(fixture.outsider.accessToken, fixture.wid, newUser.user.email);
    // 断言由容错 [401,403] 收紧为 403：outsider 令牌绑其自有工作区，URL wid 与之不符 ⇒
    // getWorkspaceContextV2 短路为 workspace_mismatch（403）；令牌不带 wid 时走成员校验层
    // 得 not_a_member（403）。与 members/invite/route.ts 的 owner/admin 角色门禁同为 403。
    expect(res.status).toBe(403);
  });
});

describe("RBAC: 修改成员角色权限", () => {
  it("owner 可以修改成员角色", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/members/${fixture.member.user.id}`, {
      method: "PATCH",
      headers: { ...authHeader(fixture.owner.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ role: "member" }),
    });
    expect(res.status).toBe(200);
  });

  it("admin 可以修改成员角色", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/members/${fixture.member.user.id}`, {
      method: "PATCH",
      headers: { ...authHeader(fixture.admin.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ role: "member" }),
    });
    expect(res.status).toBe(200);
  });

  it("member 修改他人角色返回 403", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/members/${fixture.admin.user.id}`, {
      method: "PATCH",
      headers: { ...authHeader(fixture.member.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ role: "member" }),
    });
    expect(res.status).toBe(403);
  });

  it("不能修改 owner 的角色", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/members/${fixture.owner.user.id}`, {
      method: "PATCH",
      headers: { ...authHeader(fixture.admin.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ role: "member" }),
    });
    expect(res.status).toBe(403);
  });

  it("角色值非法返回 400", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/members/${fixture.member.user.id}`, {
      method: "PATCH",
      headers: { ...authHeader(fixture.owner.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ role: "superadmin" }),
    });
    expect(res.status).toBe(400);
  });
});

describe("RBAC: 移除成员权限", () => {
  it("member 移除他人返回 403", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/members/${fixture.admin.user.id}`, {
      method: "DELETE",
      headers: authHeader(fixture.member.accessToken),
    });
    expect(res.status).toBe(403);
  });

  it("不能移除自己", async () => {
    // 用 admin 删自己：admin 有移除权限，才会命中"不能移除自己"守卫返回 400
    // （若用 member，会先被权限检查拦截返回 403，测不到该守卫）
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/members/${fixture.admin.user.id}`, {
      method: "DELETE",
      headers: authHeader(fixture.admin.accessToken),
    });
    expect(res.status).toBe(400);
  });

  it("不能移除 owner", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/members/${fixture.owner.user.id}`, {
      method: "DELETE",
      headers: authHeader(fixture.admin.accessToken),
    });
    expect(res.status).toBe(403);
  });

  it("owner 可以移除普通成员", async () => {
    // Arrange - 先邀请一个临时成员
    const tempUser = await registerUser({ prefix: "rbac-remove-temp" });
    await inviteMember(fixture.owner.accessToken, fixture.wid, tempUser.user.email);

    // Act
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/members/${tempUser.user.id}`, {
      method: "DELETE",
      headers: authHeader(fixture.owner.accessToken),
    });

    // Assert
    expect(res.status).toBe(200);
  });
});

describe("RBAC: 计费权限（仅 owner）", () => {
  it("member 访问计费返回 403", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/billing/checkout`, {
      method: "POST",
      headers: { ...authHeader(fixture.member.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
  });

  it("admin 访问计费返回 403", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/billing/checkout`, {
      method: "POST",
      headers: { ...authHeader(fixture.admin.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
  });
});

describe("RBAC: 任务读权限（所有成员可读）", () => {
  it("owner 可以读任务列表", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/tasks`, {
      headers: authHeader(fixture.owner.accessToken),
    });
    expect(res.status).toBe(200);
  });

  it("admin 可以读任务列表", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/tasks`, {
      headers: authHeader(fixture.admin.accessToken),
    });
    expect(res.status).toBe(200);
  });

  it("member 可以读任务列表", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/tasks`, {
      headers: authHeader(fixture.member.accessToken),
    });
    expect(res.status).toBe(200);
  });

  it("外部用户读任务返回 401/403/404", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/tasks`, {
      headers: authHeader(fixture.outsider.accessToken),
    });
    // 刻意保持容错（B 类）：当前本端点在 wid 守卫处短路，实际返回 403（workspace_mismatch）。
    // 不收紧为单一状态码的理由是**策略未决**——跨租户究竟应返回 403，还是折叠为 404 以遮蔽
    // 资源存在性，是一个尚未拍板的安全策略问题（遮蔽先例仅见于 ai/templates/[id]/route.ts，
    // 不适用于此处）。收紧等于替该决策拍板，故保留可接受值集合。
    expect([401, 403, 404]).toContain(res.status);
  });
});

describe("RBAC: viewer 只读角色（矩阵 tasks=r，此前零覆盖）", () => {
  let taskId: string;

  beforeAll(async () => {
    const created = await createTask(fixture.owner.accessToken, fixture.wid, {
      title: "viewer 权限用例目标任务",
    });
    taskId = created.body?.data?.id ?? "";
    expect(taskId, `owner 建任务应成功，实际 ${created.status}`).toBeTruthy();
  });

  it("viewer 可以读任务列表（r 权限应放行）", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/tasks`, {
      headers: authHeader(fixture.viewer.accessToken),
    });
    expect(res.status).toBe(200);
  });

  it("viewer 创建任务返回 403", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/tasks`, {
      method: "POST",
      headers: { ...authHeader(fixture.viewer.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "viewer 不该建成的任务" }),
    });
    // 断言由容错 [401,403] 收紧为 403：viewer 是本工作区成员且已认证，两种拒绝路径
    // 都唯一指向 403 —— 写策略 choke point 判 write_policy，或 tasks/route.ts POST 内
    // requirePermission("tasks","create") 返回 403。WRITE_POLICY_MODE 取何值都不改变结果。
    expect(res.status).toBe(403);
  });

  it("viewer 修改任务字段返回 403（PATCH 本体，非改指派人）", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/tasks/${taskId}`, {
      method: "PATCH",
      headers: { ...authHeader(fixture.viewer.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "viewer 不该改动的标题" }),
    });
    // 收紧为 403：tasks/[id]/route.ts PATCH 内 requirePermission("tasks","update")（viewer 矩阵仅 "r"）
    // 与写策略 choke point 均为 403，拒绝原因唯一。
    expect(res.status).toBe(403);
  });

  it("viewer 删除任务返回 403", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/tasks/${taskId}`, {
      method: "DELETE",
      headers: authHeader(fixture.viewer.accessToken),
    });
    // 收紧为 403：任务是 owner 建的（非 viewer 创建），tasks/[id]/route.ts DELETE 的
    // "非创建者需 tasks:delete" 分支对 viewer 返回 403；写策略 choke point 亦 403。
    expect(res.status).toBe(403);
  });

  it("member 仍可创建任务（回归锚点：别把 member 一起锁死）", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/tasks`, {
      method: "POST",
      headers: { ...authHeader(fixture.member.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "member 应可创建" }),
    });
    expect([200, 201]).toContain(res.status);
  });
});

describe("RBAC: viewer 对多维表格数据面只读（databaseRecords 矩阵）", () => {
  let dbId = "";
  let recordId = "";

  beforeAll(async () => {
    // owner 建库（容器级 owner/admin 门禁保持原样，未改动）
    const db = await fetch(`${BASE}/workspaces/${fixture.wid}/databases`, {
      method: "POST",
      headers: { ...authHeader(fixture.owner.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "viewer 权限用例库" }),
    });
    expect(db.status, "owner 建多维表格应成功").toBe(201);
    const dbJson = await db.json();
    dbId = dbJson?.data?.id ?? "";
    expect(dbId).toBeTruthy();

    // owner 建一条记录供 viewer 改/删
    const rec = await fetch(`${BASE}/workspaces/${fixture.wid}/databases/${dbId}/records`, {
      method: "POST",
      headers: { ...authHeader(fixture.owner.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ data: { 标题: "owner 的记录" } }),
    });
    expect(rec.status, "owner 建记录应成功").toBe(201);
    const recJson = await rec.json();
    recordId = recJson?.data?.id ?? "";
    expect(recordId).toBeTruthy();
  });

  it("viewer 可读记录（r 权限放行）", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/databases/${dbId}/records`, {
      headers: authHeader(fixture.viewer.accessToken),
    });
    expect(res.status).toBe(200);
  });

  it("viewer 创建记录返回 403（此前仅有成员资格校验，可直接写入）", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/databases/${dbId}/records`, {
      method: "POST",
      headers: { ...authHeader(fixture.viewer.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ data: { 标题: "viewer 不该建成的记录" } }),
    });
    // 收紧为 403：records/route.ts POST 内 requirePermission("databaseRecords","create")
    // （viewer 矩阵仅 "r"）与写策略 choke point 均为 403。
    expect(res.status).toBe(403);
  });

  it("viewer 改记录返回 403", async () => {
    const res = await fetch(
      `${BASE}/workspaces/${fixture.wid}/databases/${dbId}/records/${recordId}`,
      {
        method: "PATCH",
        headers: { ...authHeader(fixture.viewer.accessToken), "Content-Type": "application/json" },
        body: JSON.stringify({ data: { 标题: "viewer 不该改动的记录" } }),
      },
    );
    // 收紧为 403：records/[rid]/route.ts PATCH 内 requirePermission("databaseRecords","update")。
    expect(res.status).toBe(403);
  });

  it("viewer 删记录返回 403", async () => {
    const res = await fetch(
      `${BASE}/workspaces/${fixture.wid}/databases/${dbId}/records/${recordId}`,
      { method: "DELETE", headers: authHeader(fixture.viewer.accessToken) },
    );
    // 收紧为 403：records/[rid]/route.ts DELETE 内 requirePermission("databaseRecords","delete")。
    expect(res.status).toBe(403);
  });

  it("member 仍可创建记录（回归锚点：矩阵给 member 的是 crud，别一并锁死）", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/databases/${dbId}/records`, {
      method: "POST",
      headers: { ...authHeader(fixture.member.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ data: { 标题: "member 应可写入" } }),
    });
    expect([200, 201]).toContain(res.status);
  });

  it("viewer 仍不能建多维表格（容器级 owner/admin 门禁未被放宽）", async () => {
    const res = await fetch(`${BASE}/workspaces/${fixture.wid}/databases`, {
      method: "POST",
      headers: { ...authHeader(fixture.viewer.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "viewer 不该建成的库" }),
    });
    // 收紧为 403：databases/route.ts POST 内显式 `!["owner","admin"].includes(role)` 门禁
    // 与写策略 choke point 均为 403。
    expect(res.status).toBe(403);
  });
});

/**
 * AI 落位面（ai/tools/execute、ai/orchestrate）此前只做成员资格校验，
 * 只读成员可经"AI 建议 → 用户确认"这条链路写任务，绕过矩阵里 tasks=r 的声明。
 * 修法是与手工路由共用同一条规则（requirePermission("tasks","create")），
 * 并把鉴权判定提到"AI 服务是否配置"之前——否则无 key 环境（含 CI）永远测不到这条分支。
 */
describe("RBAC: viewer 不能经 AI 落位绕过只读", () => {
  it("viewer 经 ai/tools/execute 建任务返回 403", async () => {
    const res = await fetch(`${BASE}/ai/tools/execute`, {
      method: "POST",
      headers: { ...authHeader(fixture.viewer.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({
        toolName: "create_task",
        args: { title: "viewer 不该经 AI 建成的任务" },
        workspaceId: fixture.wid,
        // 带合法决策锚点 ⇒ 403 只能来自权限矩阵（而不是缺决策）
        decisionId: fixture.decisionId,
      }),
    });
    // 收紧为 403：ai/tools/execute/route.ts 对 create_task 判 requirePermission("tasks","create")，
    // viewer 仅 "r" → 403；写策略 choke point（POST 非自助路径）同为 403。
    expect(res.status).toBe(403);
  });

  it("member 经 ai/tools/execute 不带决策锚点返回 403（AI 写操作必须绑定决策）", async () => {
    const res = await fetch(`${BASE}/ai/tools/execute`, {
      method: "POST",
      headers: { ...authHeader(fixture.member.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({
        toolName: "create_task",
        args: { title: "不该建成的任务" },
        workspaceId: fixture.wid,
      }),
    });
    // 2026-12-02：AI 写操作无决策引用即被拒（aiWriteRequiresDecision）
    expect(res.status).toBe(403);
  });

  it("member 经 ai/tools/execute 可建任务（回归锚点：别把 member 一起锁死）", async () => {
    const res = await fetch(`${BASE}/ai/tools/execute`, {
      method: "POST",
      headers: { ...authHeader(fixture.member.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({
        toolName: "create_task",
        args: { title: "member 应可经 AI 落位的任务" },
        workspaceId: fixture.wid,
        // 决策锚点（2026-12-02）：AI 写操作必须绑定一条已存在的决策
        decisionId: fixture.decisionId,
      }),
    });
    expect(res.status, "member 不该被 403").toBe(200);
  });

  it("viewer 经 ai/orchestrate 无服务端方案即返回 403（客户端动作不被接受）", async () => {
    const res = await fetch(`${BASE}/ai/orchestrate`, {
      method: "PATCH",
      headers: { ...authHeader(fixture.viewer.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({
        wid: fixture.wid,
        actions: [
          {
            type: "createTask",
            title: "viewer 不该经联动建成的任务",
            description: "",
            priority: "medium",
          },
        ],
      }),
    });
    // 收紧为 403：ai/orchestrate/route.ts PATCH 对 createTask 判 requirePermission("tasks","create")，
    // viewer 仅 "r" → 403（AI 配置检查刻意放在鉴权之后，无 key 环境也走这条）。
    expect(res.status).toBe(403);
  });

  it("member 经 ai/orchestrate 也必须引用服务端持有的方案（无 planId → 403）", async () => {
    // 2026-12-02 契约变更：PATCH 不再接受客户端提交的 actions，必须引用服务端
    // 落库的方案（planId）。因此"member 不被鉴权拦截"这条断言改由
    // tests/integration/ai-write-binding.test.ts 用真实 planId 覆盖。
    const res = await fetch(`${BASE}/ai/orchestrate`, {
      method: "PATCH",
      headers: { ...authHeader(fixture.member.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({
        wid: fixture.wid,
        actions: [
          {
            type: "createTask",
            title: "member 不该能直接提交的动作",
            description: "",
            priority: "medium",
          },
        ],
      }),
    });
    expect(res.status, "无 planId 的执行必须被拒").toBe(403);
  });
});
