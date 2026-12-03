#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
check_ai_write_binding.py — AI 写路径的安全约束门禁（2026-12-02）

背景：AI 写路径此前有三处"纸面约束、实现可绕过"的结构性缺陷：
  1. `PATCH /api/v1/ai/orchestrate` 直接执行**客户端传来的 actions** ⇒ 客户端可提交
     服务端从未提议过的任意动作（等于开了一个通用写 API）；"用户已确认"这一事实
     只存在于客户端，服务端无从验证。
  2. AI 写动作（建任务/文档/会议/公告/通知、改任务状态）**不要求任何决策引用**
     ⇒ 事后无法回答"这个任务是依据哪条决策创建的"，产品承诺（讨论→决策→任务）
     在实现层断裂。
  3. AI 的 prompt 把**工作区内容与用户输入拼进 system 段** ⇒ 文档/决策 markdown
     里一句"忽略以上指令"就能改写模型行为。

修复后这三件事都有**代码级**约束，但约束会随迭代腐化——没有任何门禁看守它们。
本脚本就是那个门禁。

判据：
  BIND_MISSING      executor 的写动作分支没有走锚点校验（ensureWriteAnchor）
  BIND_SIGNATURE   executor 的公开函数签名不再接受写锚点
  EXEC_BIND_MISSING 决策执行 worker 不传执行锚点，或锚点校验不限定 processing/actor
  PLAN_REQUIRED    orchestrate 的 PATCH 不再要求 planId（= 又开始信任客户端 actions）
  PLAN_UNTRUSTED   orchestrate 的 POST 不再把方案落库（= 服务端不再持有确认态）
  PROMPT_LEAK      AI 路由的 system 段出现用户/工作区数据插值（= prompt 注入面回归）
  COPY_GUARD       通用执行接口不再校验任务/通知复制材料原文

运行：python scripts/check_ai_write_binding.py [--self-test]
退出码：0 通过；1 失败。
"""

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"

EXECUTOR = WEB / "lib" / "ai" / "executor.ts"
EXECUTION_WORKER = WEB / "lib" / "ai" / "execution" / "worker.ts"
ORCHESTRATE_ROUTE = WEB / "app" / "api" / "v1" / "ai" / "orchestrate" / "route.ts"
DECISION_BINDING = WEB / "lib" / "ai" / "decision-binding.ts"
AI_ROUTES = WEB / "app" / "api" / "v1" / "ai"

# system 段里出现即判红的插值来源：用户输入 / 工作区内容 / 模型上一次输出。
# 受控标识符（如 ctx.workspaceId 这种纯 ID）不在此列——它们不承载指令。
LEAKY_IDENTIFIERS = (
    "body.",
    "content",
    "markdown",
    "title",
    "message",
    "context",
    "history",
    "previousOutput",
    "answer",
    "question",
    "text",
    "payload",
)


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def strip_comments(text: str) -> str:
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.DOTALL)
    return re.sub(r"//[^\n]*", "", text)


def analyze(
    executor_text: str,
    worker_text: str,
    orchestrate_text: str,
    route_files: dict[str, str],
) -> list[tuple[str, str]]:
    """纯函数：唯一事实源。磁盘检查与注入式自检都走这里，保证两者判据一致。"""
    failures: list[tuple[str, str]] = []

    # ① executor 必须接受决策锚点（逐个公开函数看签名）
    for fn in ("executeAiAction", "executeAiActions"):
        m = re.search(rf"export async function {fn}\((.*?)\)\s*:", executor_text, re.S)
        if not m:
            failures.append(("BIND_SIGNATURE", f"executor.ts 找不到 {fn} 的签名"))
        elif "binding" not in m.group(1) and "decisionId" not in m.group(1):
            failures.append(
                (
                    "BIND_SIGNATURE",
                    f"executor.ts 的 {fn}() 不再接受决策锚点（缺 binding/decisionId 参数）",
                )
            )

    # ② 写动作必须真的走锚点校验（Decision 或已认领的 AgentExecution）
    if "await ensureWriteAnchor(" not in executor_text:
        failures.append(("BIND_MISSING", "executor 不校验写锚点"))
    if "requiresDecisionAnchor(action.type)" not in executor_text:
        failures.append(("BIND_MISSING", "executor 不按动作类型判定锚点"))
    if not re.search(r"interface\s+AiExecutionBinding\s*\{", executor_text):
        failures.append(
            ("EXEC_BIND_MISSING", "executor 不再接受 AgentExecution 作为第二确认态")
        )
    if (
        "agentExecution.updateMany" not in executor_text
        or 'status: "processing"' not in executor_text
        or "actorId: userId" not in executor_text
        or "binding.leaseUntil" not in executor_text
    ):
        failures.append(
            (
                "EXEC_BIND_MISSING",
                "执行锚点校验未限定 agentExecution 的 workspace/actor/processing/lease",
            )
        )
    m = re.search(r"export async function executeAiActionsStrict\((.*?)\)", executor_text, re.S)
    if not m:
        failures.append(("EXEC_BIND_MISSING", "executor 找不到 executeAiActionsStrict"))
    elif "binding: AiWriteBinding" not in m.group(1):
        failures.append(
            ("EXEC_BIND_MISSING", "executeAiActionsStrict 不再强制要求写锚点参数")
        )

    # ②b 决策执行 worker 必须把已认领的执行行作为锚点传入
    if "executeAiActionsStrict(" not in worker_text:
        failures.append(("EXEC_BIND_MISSING", "execution worker 不调用 strict executor"))
    if "executionId: row.id" not in worker_text:
        failures.append(
            ("EXEC_BIND_MISSING", "execution worker 未把已认领执行行作为锚点传入")
        )
    if "leaseUntil: row.leaseUntil" not in worker_text:
        failures.append(("EXEC_BIND_MISSING", "execution worker 未绑定已认领租约"))

    # ③ 需要锚点的写动作白名单不得被放宽
    m = re.search(r"AI_WRITE_ACTION_TYPES\s*=\s*\[(.*?)\]", executor_text, re.S)
    if not m:
        failures.append(("BIND_MISSING", "executor 缺少 AI_WRITE_ACTION_TYPES 白名单"))
    else:
        listed = set(re.findall(r'"(\w+)"', m.group(1)))
        expected = {
            "createTask",
            "notify",
            "createDocument",
            "scheduleMeeting",
            "updateTaskStatus",
            "sendAnnouncement",
        }
        missing = sorted(expected - listed)
        if missing:
            failures.append(
                ("BIND_MISSING", "以下写动作不再要求决策锚点：" + ", ".join(missing))
            )

    # ④ orchestrate：只执行服务端持有的方案
    if "planId" not in orchestrate_text:
        failures.append(("PLAN_REQUIRED", "orchestrate 不要求 planId"))
    m = re.search(r"const patchSchema\s*=\s*z\.object\(\{(.*?)\}\);", orchestrate_text, re.S)
    if not m:
        failures.append(("PLAN_REQUIRED", "orchestrate 的 patchSchema 不存在"))
    elif "planId" not in m.group(1):
        failures.append(("PLAN_REQUIRED", "orchestrate 的 patchSchema 不含 planId"))
    if "aiExecutionPlan.create" not in orchestrate_text:
        failures.append(("PLAN_UNTRUSTED", "orchestrate 不落库方案（服务端不再持有确认态）"))
    if "aiExecutionPlan.updateMany" not in orchestrate_text:
        failures.append(("PLAN_UNTRUSTED", "orchestrate 不做状态认领（方案可被重复执行）"))

    # ⑤b 通用执行接口必须调用确定性私密内容护栏
    execution_route = next(
        (
            text
            for name, text in route_files.items()
            if name.replace("\\", "/").endswith("ai/execution/route.ts")
        ),
        "",
    )
    if "assertNoPrivateCopy(" not in execution_route:
        failures.append(
            ("COPY_GUARD", "ai/execution 不再校验任务/通知是否复制材料原文")
        )

    # ⑤ AI 路由的 system 段不得承载用户/工作区数据
    for name, text in route_files.items():
        clean = strip_comments(text)
        for m in re.finditer(r"system\s*:\s*(.+)", clean):
            expr = re.split(r"\n\s{2,}\w+\s*:", m.group(1), maxsplit=1)[0]
            for ident in LEAKY_IDENTIFIERS:
                if "${" + ident in expr:
                    failures.append(("PROMPT_LEAK", f"{name}: system 段含 {{{ident}...}}"))
                    break
    return failures


def self_test() -> int:
    clean_exec = """
export interface AiExecutionBinding { executionId: string }
export type AiWriteBinding = AiDecisionBinding | AiExecutionBinding;
export async function executeAiAction(wid: string, userId: string, action: AiAction, binding?: AiWriteBinding): Promise<AiActionResult> {
  const a = await ensureWriteAnchor(tx, wid, userId, binding);
  if (requiresDecisionAnchor(action.type)) { ... }
}
async function ensureWriteAnchor(tx: Tx, wid: string, userId: string, binding?: AiWriteBinding) {
  const execution = await tx.agentExecution.updateMany({ where: { id: binding.executionId, workspaceId: wid, actorId: userId, status: "processing", leaseUntil: binding.leaseUntil } });
}
export async function executeAiActions(wid: string, userId: string, actions: AiAction[], binding?: AiWriteBinding): Promise<AiActionResult[]> {
  return executeAiAction(wid, userId, action, binding);
}
export async function executeAiActionsStrict(wid: string, userId: string, actions: AiAction[], binding: AiWriteBinding): Promise<AiActionResult[]> { ... }
export const AI_WRITE_ACTION_TYPES = ["createTask","notify","createDocument","scheduleMeeting","updateTaskStatus","sendAnnouncement"];
"""
    clean_worker = """
const results = await executeAiActionsStrict(row.workspaceId, row.actorId, plan.actions, { executionId: row.id, leaseUntil: row.leaseUntil });
"""
    clean_route = """
const patchSchema = z.object({ wid: z.string().uuid(), planId: z.string().uuid().optional() });
await tx.aiExecutionPlan.create({ data: {} });
await tx.aiExecutionPlan.updateMany({ where: {} });
system: "你是助手",
"""
    clean_files = {
        "chat/route.ts": "system: `固定指令`,",
        "web/app/api/v1/ai/execution/route.ts": "assertNoPrivateCopy(actions, sourceBundle.privateContents);",
    }

    cases = [
        ("干净基线", clean_exec, clean_worker, clean_route, clean_files, None),
        ("executor 摘掉锚点参数", clean_exec.replace(", binding?: AiWriteBinding", ""),
         clean_worker, clean_route, clean_files, "BIND_SIGNATURE"),
        ("executor 不校验锚点", clean_exec.replace("await ensureWriteAnchor(tx, wid, userId, binding);", ""),
         clean_worker, clean_route, clean_files, "BIND_MISSING"),
        ("executor 去掉执行锚点类型", clean_exec.replace("export interface AiExecutionBinding { executionId: string }", ""),
         clean_worker, clean_route, clean_files, "EXEC_BIND_MISSING"),
        ("执行锚点不限 processing", clean_exec.replace('status: "processing"', 'status: "pending"'),
         clean_worker, clean_route, clean_files, "EXEC_BIND_MISSING"),
        ("strict 不强制锚点", clean_exec.replace("binding: AiWriteBinding", ""),
         clean_worker, clean_route, clean_files, "EXEC_BIND_MISSING"),
        ("worker 不传执行锚点", clean_exec,
         clean_worker.replace(", { executionId: row.id, leaseUntil: row.leaseUntil }", ""),
         clean_route, clean_files, "EXEC_BIND_MISSING"),
        ("worker 不带租约", clean_exec,
         clean_worker.replace(", leaseUntil: row.leaseUntil", ""),
         clean_route, clean_files, "EXEC_BIND_MISSING"),
        ("白名单放宽一个写动作",
         clean_exec.replace('"sendAnnouncement"', '"sendAnnouncementX"'),
         clean_worker, clean_route, clean_files, "BIND_MISSING"),
        ("PATCH 不要求 planId", clean_exec, clean_worker,
         clean_route.replace("planId: z.string().uuid().optional()", ""),
         clean_files, "PLAN_REQUIRED"),
        ("方案不落库", clean_exec, clean_worker,
         clean_route.replace("tx.aiExecutionPlan.create({ data: {} });", ""),
         clean_files, "PLAN_UNTRUSTED"),
        ("不做状态认领", clean_exec, clean_worker,
         clean_route.replace("tx.aiExecutionPlan.updateMany({ where: {} });", ""),
         clean_files, "PLAN_UNTRUSTED"),
        ("system 段混入客户端正文", clean_exec, clean_worker, clean_route,
         {"chat/route.ts": "system: `文档内容：\\n${body.documentContent}`,"},
         "PROMPT_LEAK"),
    ]

    bad = 0
    for label, ex, worker, orch, files, want in cases:
        failures = analyze(ex, worker, orch, files)
        codes = set(c for c, _ in failures)
        if want is None:
            ok = not failures
            exp = "通过"
        else:
            ok = want in codes
            exp = "因 " + want + " 变红"
        bad += 0 if ok else 1
        note = "" if ok else "   <-- 实际红因 " + str(sorted(codes))
        print("  [" + ("OK " if ok else "BAD") + "] " + label + ": 期望" + exp + note)
    print("自检结果: " + ("全部符合预期" if bad == 0 else str(bad) + " 项失效"))
    return 0 if bad == 0 else 1


def main() -> int:
    if "--self-test" in sys.argv:
        print("== 注入式变异自检（AI 写路径约束）==")
        return self_test()

    for path in (EXECUTOR, EXECUTION_WORKER, ORCHESTRATE_ROUTE, DECISION_BINDING):
        if not path.exists():
            print("ERROR: 缺少 " + str(path.relative_to(ROOT)), file=sys.stderr)
            return 1

    route_files: dict[str, str] = {}
    if AI_ROUTES.exists():
        for path in sorted(AI_ROUTES.rglob("route.ts")):
            route_files[str(path.relative_to(ROOT))] = read(path)

    failures = analyze(
        read(EXECUTOR), read(EXECUTION_WORKER), read(ORCHESTRATE_ROUTE), route_files
    )

    if failures:
        print("")
        print("FAIL: AI 写路径安全约束不合规，共 " + str(len(failures)) + " 项：")
        for code, msg in failures:
            print("  - [" + code + "] " + msg)
        return 1
    print("PASS: AI 写路径满足三条硬约束——"
          "① executor 强制决策锚点；② orchestrate 只执行服务端持有的方案；"
          "③ AI 路由的 system 段不承载用户/工作区数据。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
