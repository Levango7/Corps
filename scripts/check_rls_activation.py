#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
check_rls_activation.py — RLS 激活通道与回滚通道的形态门禁

背景（2026-12-02）：
    `db/rls-activate.sql` 此前含 psql 元命令（\\gexec）与 psql 变量（:'app_password'），
    只能由 psql 执行。而 Vercel/Neon 的 serverless 部署没有 entrypoint、也通常没有 psql
    ⇒ 引擎层租户隔离在生产长期"未激活"（#51），文档口径与实际长期不一致。
    修复方式是把激活脚本改造成**纯 SQL**，使同一份文件既能由 psql 执行，也能由
    `prisma db execute --file` 执行；口令拆到独立一步（唯一含凭据的文件）。

    但"纯 SQL"是一种会悄悄退化的性质：哪天有人为了图方便加回一行 \\gexec，
    serverless 通道就又断了，而且**没有任何现有门禁会响**——因为
    check_rls_coverage / check_rls_exemptions 只解析表名与策略名，不看执行通道。

本脚本守护四件事：
    NO_PSQL_META   激活脚本不得含 psql 元命令（\\gexec / \\set / \\ir / \\copy …）
    NO_PSQL_VAR    激活脚本不得含 psql 变量插值（:'x' / :"x"）——凭据不进激活通道
    PASSWORD_STEP  必须存在独立的口令步骤文件且确实设置口令
    ROLLBACK_STEP  必须存在可执行的回滚脚本，且是"按库现状发现表"而非维护表清单
    FORCE_MISMATCH ENABLE 集合与 FORCE 集合必须一致
    POLICY_GAP     开了 RLS 的表必须同时有策略；反之有策略的表必须开了 RLS

运行：python scripts/check_rls_activation.py [--self-test]
退出码：0 通过；1 失败。
"""

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ACTIVATE = ROOT / "db" / "rls-activate.sql"
SET_PASSWORD = ROOT / "db" / "rls-set-app-password.sql"
DEACTIVATE = ROOT / "db" / "rls-deactivate.sql"

# psql 元命令：反斜杠开头的内建命令。\gexec 是"把查询结果当 SQL 执行"，
# 只有 psql 认识；prisma db execute 不支持。
PSQL_META_RE = re.compile(r"^\s*\\[a-zA-Z]+", re.MULTILINE)
# psql 变量插值：:'name' 或 :"name"
PSQL_VAR_RE = re.compile(r":'[^']+'|:\"[^\"]+\"")


def strip_sql_comments(sql: str) -> str:
    sql = re.sub(r"/\*.*?\*/", "", sql, flags=re.DOTALL)
    return re.sub(r"--[^\n]*", "", sql)


def enabled_tables(sql_text: str) -> set[str]:
    sql = strip_sql_comments(sql_text)
    out: set[str] = set()
    for batch in re.findall(r"FOREACH\s+\w+\s+IN\s+ARRAY\s+ARRAY\[(.*?)\]\s*LOOP", sql, re.I | re.S):
        out |= set(re.findall(r"'(\w+)'", batch))
    out |= set(re.findall(
        r"ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:\w+\.)?\"?(\w+)\"?\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY",
        sql, re.I))
    return out


def forced_tables(sql_text: str) -> set[str]:
    sql = strip_sql_comments(sql_text)
    out: set[str] = set()
    for batch in re.findall(r"FOREACH\s+\w+\s+IN\s+ARRAY\s+ARRAY\[(.*?)\]\s*LOOP", sql, re.I | re.S):
        out |= set(re.findall(r"'(\w+)'", batch))
    out |= set(re.findall(
        r"ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:\w+\.)?\"?(\w+)\"?\s+FORCE\s+ROW\s+LEVEL\s+SECURITY",
        sql, re.I))
    return out


def policy_tables(sql_text: str) -> set[str]:
    sql = strip_sql_comments(sql_text)
    return set(re.findall(r"CREATE\s+POLICY\s+\S+\s+ON\s+(?:\w+\.)?\"?(\w+)\"?", sql, re.I))


def analyze(activate_sql: str, password_sql: str | None, deactivate_sql: str | None) -> list[tuple[str, str]]:
    """纯函数：返回 (红因码, 说明) 列表。便于自检断言"因正确的红因变红"。"""
    failures: list[tuple[str, str]] = []

    # 只看可执行代码：注释里提到 \gexec / :'app_password' 是说明文字，不是依赖。
    # （脚本头注释里正好举了这两个反例，若不剥注释会把说明当成违规。）
    code = strip_sql_comments(activate_sql)

    metas = sorted(set(m.group(0).strip() for m in PSQL_META_RE.finditer(code)))
    if metas:
        failures.append((
            "NO_PSQL_META",
            "激活脚本含 psql 元命令 " + ", ".join(metas) +
            " ⇒ 只能由 psql 执行，serverless 通道（prisma db execute）会失效。"
            "凭据/脚本化逻辑请拆到 db/rls-set-app-password.sql 等独立文件。",
        ))

    if PSQL_VAR_RE.search(code):
        failures.append((
            "NO_PSQL_VAR",
            "激活脚本含 psql 变量插值 ⇒ 凭据会进入激活通道。"
            "口令请放 db/rls-set-app-password.sql，激活脚本保持无凭据。",
        ))

    if not password_sql or not re.search(
            r"ALTER\s+ROLE\s+\S+\s+WITH\s+PASSWORD", password_sql, re.I):
        failures.append((
            "PASSWORD_STEP",
            "缺少独立的口令设置步骤（db/rls-set-app-password.sql 应执行 ALTER ROLE ... WITH PASSWORD）。"
            "激活脚本纯 SQL 化后，口令是唯一还需 psql 变量的一步，必须显式存在。",
        ))

    if not deactivate_sql:
        failures.append((
            "ROLLBACK_STEP",
            "缺少回滚脚本 db/rls-deactivate.sql ⇒ 激活出问题只能靠人工逆向操作。",
        ))
    else:
        if not re.search(r"DISABLE\s+ROW\s+LEVEL\s+SECURITY", deactivate_sql, re.I):
            failures.append(("ROLLBACK_STEP", "回滚脚本未出现 DISABLE ROW LEVEL SECURITY，不构成回滚。"))
        if "relrowsecurity" not in deactivate_sql:
            failures.append((
                "ROLLBACK_NOT_DYNAMIC",
                "回滚脚本未按库现状（pg_class.relrowsecurity）发现表，"
                "而是维护了一份表清单 ⇒ 与 db/rls-activate.sql 存在清单漂移风险。",
            ))

    enabled = enabled_tables(activate_sql)
    forced = forced_tables(activate_sql)
    policies = policy_tables(activate_sql)

    only_enabled = sorted(enabled - forced)
    only_forced = sorted(forced - enabled)
    if only_enabled or only_forced:
        failures.append((
            "FORCE_MISMATCH",
            "ENABLE 与 FORCE 集合不一致：仅 ENABLE=" + (", ".join(only_enabled) or "-") +
            "；仅 FORCE=" + (", ".join(only_forced) or "-") +
            "。FORCE 才是堵表属主旁路的那一半。",
        ))

    no_policy = sorted(enabled - policies)
    orphan_policy = sorted(policies - enabled)
    if no_policy or orphan_policy:
        failures.append((
            "POLICY_GAP",
            "RLS 三态不齐：开了 RLS 但无策略=" + (", ".join(no_policy) or "-") +
            "（开了就是全表拒绝，业务静默失效）；有策略但未开 RLS=" + (", ".join(orphan_policy) or "-"),
        ))

    return failures


def self_test() -> int:
    clean_activate = """
ALTER TABLE "tasks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tasks" FORCE  ROW LEVEL SECURITY;
CREATE POLICY p_tasks_select ON tasks FOR SELECT USING (true);
"""
    clean_password = "ALTER ROLE corps_app WITH PASSWORD :'app_password';"
    clean_deactivate = """
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT c.relname FROM pg_class c WHERE c.relrowsecurity LOOP
    EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', r.relname);
  END LOOP;
END $$;
"""
    cases = [
        ("干净基线", clean_activate, clean_password, clean_deactivate, None),
        ("激活脚本混入 psql 元命令", clean_activate.replace(
            "ALTER TABLE", "\\gexec\nALTER TABLE", 1), clean_password, clean_deactivate, "NO_PSQL_META"),
        ("激活脚本混入凭据变量", clean_activate.replace(
            "USING (true)", "USING (current_setting('x')::text = :'app_password')"),
         clean_password, clean_deactivate, "NO_PSQL_VAR"),
        ("口令步骤缺失", clean_activate, None, clean_deactivate, "PASSWORD_STEP"),
        ("回滚脚本缺失", clean_activate, clean_password, None, "ROLLBACK_STEP"),
        ("回滚脚本改用表清单", clean_activate, clean_password,
         clean_deactivate.replace("c.relrowsecurity", "c.relname = 'tasks'"),
         "ROLLBACK_NOT_DYNAMIC"),
        ("只 ENABLE 不 FORCE", clean_activate.replace("FORCE  ROW", "-- FORCE  ROW"),
         clean_password, clean_deactivate, "FORCE_MISMATCH"),
        ("开了 RLS 却没策略", clean_activate.replace(
            "CREATE POLICY p_tasks_select ON tasks FOR SELECT USING (true);", ""),
         clean_password, clean_deactivate, "POLICY_GAP"),
    ]
    bad = 0
    for label, act, pwd, deact, want in cases:
        failures = analyze(act, pwd, deact)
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
        print("== 注入式变异自检（激活通道形态）==")
        return self_test()

    for p, label in ((ACTIVATE, "db/rls-activate.sql"),
                     (SET_PASSWORD, "db/rls-set-app-password.sql"),
                     (DEACTIVATE, "db/rls-deactivate.sql")):
        if not p.exists():
            print("ERROR: 缺少 " + label, file=sys.stderr)
            return 1

    failures = analyze(
        ACTIVATE.read_text(encoding="utf-8"),
        SET_PASSWORD.read_text(encoding="utf-8"),
        DEACTIVATE.read_text(encoding="utf-8"),
    )
    enabled = enabled_tables(ACTIVATE.read_text(encoding="utf-8"))
    policies = policy_tables(ACTIVATE.read_text(encoding="utf-8"))
    print("激活脚本: ENABLE 表=" + str(len(enabled)) + " 有策略表=" + str(len(policies)) +
          "（serverless 通道可用 = 不含 psql 元命令/变量）")
    if failures:
        print("")
        print("FAIL: RLS 激活通道形态不合规，共 " + str(len(failures)) + " 项：")
        for code, msg in failures:
            print("  - [" + code + "] " + msg)
        return 1
    print("PASS: 激活脚本为纯 SQL（可由 prisma db execute 执行），口令与回滚各自独立成步。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
