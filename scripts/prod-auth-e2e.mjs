#!/usr/bin/env node
/**
 * 生产登录态业务 E2E（一次性/人工触发的只读+受控写入冒烟）。
 *
 * 目的：用真实 HTTPS + 生产 Better Auth / access_token cookie 走一遍新用户注册、登录、
 * 核心业务写入读取与退出。脚本不打印 cookie / 密码 / token；结果 JSON 只留状态码、ID 与
 * 步骤名。**运行前必须确认生产没有别的线在做写操作，并在结束后走 PROD-AUTH-E2E-2026-12-25.md
 * 的清理 SQL 删除该测试账号与工作区。**
 *
 * 用法（在仓库根目录）：
 *   PROD_E2E_EMAIL=... PROD_E2E_PASSWORD=... PROD_E2E_WORKSPACE='...' PROD_E2E_TAG=... \
 *     node scripts/prod-auth-e2e.mjs --phase=register
 *   PROD_E2E_EMAIL=... PROD_E2E_PASSWORD=... PROD_E2E_WORKSPACE='...' PROD_E2E_TAG=... \
 *     node scripts/prod-auth-e2e.mjs --phase=login
 *
 * 可选：PROD_E2E_BASE_URL（默认 https://corps-five.vercel.app）、PROD_E2E_RESULT_FILE。
 * 退出码：0 = 通过 / 等待邮箱验证；1 = 失败。
 */

import { writeFileSync } from "node:fs";
import process from "node:process";

const arg = (name) => process.argv.find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1);
const phase = arg("--phase") ?? process.env.PROD_E2E_PHASE ?? "register";
const baseUrl = (process.env.PROD_E2E_BASE_URL ?? "https://corps-five.vercel.app").replace(/\/+$/, "");
const email = process.env.PROD_E2E_EMAIL ?? "";
const password = process.env.PROD_E2E_PASSWORD ?? "";
const workspaceName = process.env.PROD_E2E_WORKSPACE ?? "";
const tag = process.env.PROD_E2E_TAG ?? "";
const resultFile = process.env.PROD_E2E_RESULT_FILE ?? arg("--out");

const jar = new Map();
const checks = [];
const ids = {};
const failures = [];
const startedAt = new Date().toISOString();

function record(name, ok, detail = {}) {
  checks.push({ name, ok: Boolean(ok), ...detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${Object.keys(detail).length ? " " + JSON.stringify(detail) : ""}`);
  if (!ok) failures.push(name);
  return Boolean(ok);
}

function requireCheck(name, ok, detail = {}) {
  if (!record(name, ok, detail)) throw new Error(`check failed: ${name}`);
}

function cookieHeader() {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

function absorbCookies(headers) {
  const raw = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  for (const cookie of raw) {
    const pair = cookie.split(";", 1)[0];
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!value || /;\s*Max-Age=0(?:\s*;|$)/i.test(cookie)) jar.delete(name);
    else jar.set(name, value);
  }
  return raw.map((cookie) => cookie.split("=", 1)[0].trim());
}

async function request(method, pathname, options = {}) {
  const { body, noCookies = false } = options;
  const headers = { accept: "application/json", "user-agent": "corps-prod-auth-e2e/1.0" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (!noCookies && jar.size > 0) headers.cookie = cookieHeader();
  let response;
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      response = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
      });
      break;
    } catch (error) {
      lastError = error;
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
  if (!response) throw new Error(`network error: ${method} ${pathname}: ${lastError?.message ?? "unknown"}`);
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 非 JSON 响应只留长度，不把 HTML 原文倒进日志。
  }
  const setCookieNames = absorbCookies(response.headers);
  return {
    status: response.status,
    body: parsed,
    textLength: text.length,
    message: parsed && typeof parsed === "object" ? String(parsed.message ?? "").slice(0, 200) : "",
    setCookieNames,
  };
}

function detailFor(res) {
  return { http: res.status, message: res.message || undefined };
}

async function loginAndBusinessFlow(expectedWorkspaceName) {
  const login = await request("POST", "/api/v1/auth/login", { body: { email, password } });
  const loginData = login.body?.data;
  const workspaces = Array.isArray(loginData?.workspaces) ? loginData.workspaces : [];
  const ws = workspaces.find((item) => item.name === expectedWorkspaceName) ?? (workspaces.length === 1 ? workspaces[0] : null);
  requireCheck("login", login.status === 200 && Boolean(loginData?.user?.id) && Boolean(ws), {
    ...detailFor(login),
    workspaceCount: workspaces.length,
    setCookieNames: login.setCookieNames,
  });
  requireCheck("login-sets-access-token-cookie", login.setCookieNames.includes("access_token"), {
    setCookieNames: login.setCookieNames,
  });

  ids.userId = loginData.user.id;
  ids.workspaceId = ws.id;
  ids.workspaceName = ws.name;
  ids.role = ws.role;

  const me = await request("GET", "/api/v1/users/me");
  requireCheck("session-users-me", me.status === 200 && me.body?.data?.id === ids.userId, detailFor(me));

  const listWorkspaces = await request("GET", "/api/v1/workspaces");
  const foundWorkspace = Array.isArray(listWorkspaces.body?.data)
    ? listWorkspaces.body.data.find((item) => item.id === ids.workspaceId)
    : null;
  requireCheck("session-workspaces", listWorkspaces.status === 200 && foundWorkspace?.role === "owner", {
    ...detailFor(listWorkspaces),
    workspaceCount: Array.isArray(listWorkspaces.body?.data) ? listWorkspaces.body.data.length : 0,
  });

  const taskTitle = `[prod-e2e ${tag}] 登录态业务验证任务`;
  const taskCreate = await request("POST", `/api/v1/workspaces/${ids.workspaceId}/tasks`, {
    body: {
      title: taskTitle,
      description: "生产登录态 E2E：注册 → 登录 → 创建任务 → 更新任务 → 创建决策记录 → 读回 → 退出。",
      status: "todo",
      priority: "medium",
      assigneeId: ids.userId,
    },
  });
  ids.taskId = taskCreate.body?.data?.id;
  requireCheck("business-task-create", taskCreate.status === 201 && Boolean(ids.taskId), detailFor(taskCreate));

  const taskPatch = await request("PATCH", `/api/v1/workspaces/${ids.workspaceId}/tasks/${ids.taskId}`, {
    body: { status: "in_progress" },
  });
  requireCheck("business-task-update", taskPatch.status === 200 && taskPatch.body?.data?.status === "in_progress", detailFor(taskPatch));

  const taskRead = await request("GET", `/api/v1/workspaces/${ids.workspaceId}/tasks/${ids.taskId}`);
  requireCheck("business-task-read", taskRead.status === 200 && taskRead.body?.data?.id === ids.taskId && taskRead.body?.data?.status === "in_progress", detailFor(taskRead));

  const decisionMarkdown = `# 生产登录态 E2E 决策记录 ${tag}\n\n这是一条通过真实登录会话创建的 E2E 决策记录，用于验证写入、读回与租户上下文。\n`;
  const decisionCreate = await request(
    "POST",
    `/api/v1/workspaces/${ids.workspaceId}/tasks/${ids.taskId}/decisions`,
    { body: { markdown: decisionMarkdown } },
  );
  ids.decisionId = decisionCreate.body?.data?.id;
  requireCheck("business-decision-create", decisionCreate.status === 201 && Boolean(ids.decisionId), detailFor(decisionCreate));

  const decisionList = await request(
    "GET",
    `/api/v1/workspaces/${ids.workspaceId}/decisions?q=${encodeURIComponent(`生产登录态 E2E 决策记录 ${tag}`)}`,
  );
  const decisionItems = Array.isArray(decisionList.body?.data?.items) ? decisionList.body.data.items : [];
  requireCheck(
    "business-decision-read",
    decisionList.status === 200 && decisionItems.some((item) => item.id === ids.decisionId && item.taskId === ids.taskId),
    { ...detailFor(decisionList), total: decisionList.body?.data?.total ?? null },
  );

  const overview = await request("GET", `/api/v1/ai/execution/overview?wid=${ids.workspaceId}`);
  requireCheck("session-execution-overview", overview.status === 200 && overview.body?.code === 200, detailFor(overview));

  const usage = await request("GET", `/api/v1/ai/usage/stats?workspaceId=${ids.workspaceId}`);
  requireCheck("session-usage-stats", usage.status === 200 && usage.body?.code === 200, detailFor(usage));

  const logout = await request("POST", "/api/v1/auth/logout");
  requireCheck(
    "logout",
    logout.status === 200 && logout.setCookieNames.includes("access_token") && !jar.has("access_token"),
    { ...detailFor(logout), setCookieNames: logout.setCookieNames },
  );

  const afterLogout = await request("GET", "/api/v1/workspaces");
  requireCheck("workspaces-after-logout-401", afterLogout.status === 401, detailFor(afterLogout));
}

async function main() {
  const result = {
    schemaVersion: 1,
    startedAt,
    finishedAt: null,
    baseUrl,
    phase,
    tag,
    outcome: "running",
    account: { emailPresent: Boolean(email), workspaceName: workspaceName || null },
    ids,
    checks,
  };

  try {
    if (!email || !password || !workspaceName || !tag) {
      throw new Error("PROD_E2E_EMAIL / PROD_E2E_PASSWORD / PROD_E2E_WORKSPACE / PROD_E2E_TAG 必填（或 --phase 仅做无账号预检时除外）");
    }

    if (phase === "register") {
      const health = await request("GET", "/api/health", { noCookies: true });
      requireCheck("health", health.status === 200 && health.body?.data?.status === "ok" && health.body?.data?.db === "up", detailFor(health));

      const unauth = await request("GET", "/api/v1/workspaces", { noCookies: true });
      requireCheck("workspaces-unauthenticated-401", unauth.status === 401, detailFor(unauth));

      const registration = await request("POST", "/api/v1/auth/register", {
        body: { email, password, name: "Prod E2E Bot", workspaceName },
      });
      const data = registration.body?.data;
      ids.userId = data?.user?.id;
      ids.workspaceId = data?.workspace?.id;
      ids.workspaceName = data?.workspace?.name ?? workspaceName;
      const needsVerification = Boolean(data?.emailVerificationRequired);
      requireCheck(
        "register",
        registration.status === 201 && Boolean(ids.userId) && Boolean(ids.workspaceId),
        { ...detailFor(registration), emailVerificationRequired: needsVerification, setCookieNames: registration.setCookieNames },
      );
      result.emailVerificationRequired = needsVerification;
      if (needsVerification) {
        result.outcome = "needs-email-verification";
        return;
      }
      await loginAndBusinessFlow(ids.workspaceName);
      result.outcome = failures.length === 0 ? "pass" : "fail";
      return;
    }

    if (phase === "login") {
      const health = await request("GET", "/api/health", { noCookies: true });
      requireCheck("health", health.status === 200 && health.body?.data?.status === "ok" && health.body?.data?.db === "up", detailFor(health));
      const unauth = await request("GET", "/api/v1/workspaces", { noCookies: true });
      requireCheck("workspaces-unauthenticated-401", unauth.status === 401, detailFor(unauth));
      await loginAndBusinessFlow(workspaceName);
      result.outcome = failures.length === 0 ? "pass" : "fail";
      return;
    }

    throw new Error(`unknown phase: ${phase}`);
  } catch (error) {
    result.outcome = "fail";
    result.error = String(error?.message ?? error).slice(0, 500);
    console.error(`ERROR ${result.error}`);
  } finally {
    result.finishedAt = new Date().toISOString();
    if (resultFile) {
      try {
        writeFileSync(resultFile, JSON.stringify(result, null, 2) + "\n", "utf8");
        console.log(`WROTE_RESULT ${resultFile}`);
      } catch (error) {
        console.error(`failed to write result: ${String(error?.message ?? error)}`);
      }
    }
    console.log(`PROD_AUTH_E2E_RESULT ${JSON.stringify(result)}`);
    process.exitCode = result.outcome === "pass" || result.outcome === "needs-email-verification" ? 0 : 1;
  }
}

await main();
