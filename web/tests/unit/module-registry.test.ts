// @vitest-environment node
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

import {
  DEFAULT_VISIBLE_MODULE_IDS,
  MODULE_GROUPS,
  WORKSPACE_MODULES,
  moduleHref,
  modulesForRole,
  modulesInGroup,
  optionalModulesForRole,
  primaryModulesForRole,
  sidebarSectionsForRole,
} from "@/lib/modules/registry";
import { MODULE_ICONS } from "@/lib/modules/icons";

/**
 * 模块注册表契约（2026-10-20 P1-A 地基）。
 *
 * 这张表将成为侧栏、Cmd+K、设置页与计费矩阵的唯一事实源。它最容易坏的方式
 * 不是类型错，而是**表与仓库里的真实页面/词条悄悄漂移**：删了一个页面、改了一个
 * 路由、翻译键没补，界面才会在运行时炸。所以这里把四件事钉成机械断言：
 *   1. 每个模块都能在磁盘上找到对应 page.tsx（没有指向空路由的入口）；
 *   2. 每个 labelKey 在 zh/en 两个 messages 里都存在（不会显示原始 key）；
 *   3. 每个 icon 键都在图标表里（编译期已保证，这里再钉一次防绕过）；
 *   4. **组内顺序与改造前侧栏逐项一致**——本阶段是像素不变的纯重构，顺序一变
 *      dashboard 的 Playwright 视觉基线就会红（基线是 linux 产物，本机无法重生成）。
 *      P1-B 改默认可见性时，这一条会作为"有意识的变更"一起改。
 */

const WEB_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const APP_WORKSPACE = join(WEB_ROOT, "app/[locale]/w/[wid]");

function navMessages(locale: "zh" | "en"): Record<string, string> {
  const raw = JSON.parse(readFileSync(join(WEB_ROOT, `messages/${locale}.json`), "utf-8")) as {
    nav: { menu: Record<string, string> };
  };
  return raw.nav.menu;
}

describe("模块注册表：结构与秩序", () => {
  it("36 个静态模块，id 与 path 均唯一", () => {
    expect(WORKSPACE_MODULES).toHaveLength(36);
    expect(new Set(WORKSPACE_MODULES.map((m) => m.id)).size).toBe(36);
    expect(new Set(WORKSPACE_MODULES.map((m) => m.path)).size).toBe(36);
  });

  it("组内顺序与改造前侧栏逐项一致（本阶段像素不变的契约）", () => {
    expect(MODULE_GROUPS.map((g) => g.id)).toEqual([
      "core",
      "collaboration",
      "knowledge",
      "planning",
      "ai",
      "admin",
    ]);
    expect(modulesInGroup("core").map((m) => m.id)).toEqual([
      "overview",
      "assistant",
      "board",
      "my-tasks",
      "im",
      "decisions",
    ]);
    expect(modulesInGroup("collaboration").map((m) => m.id)).toEqual([
      "meetings",
      "meeting-minutes",
      "approvals",
      "announcements",
      "calendar",
      "contacts",
      "gov-doc",
      "mail",
      "deliverables",
      "remote-control",
    ]);
    expect(modulesInGroup("knowledge").map((m) => m.id)).toEqual([
      "documents",
      "files",
      "wiki",
      "whiteboards",
      "databases",
      "forms",
      "recycle-bin",
    ]);
    expect(modulesInGroup("planning").map((m) => m.id)).toEqual([
      "okr",
      "workflows",
      "templates",
      "time-tracking",
    ]);
    expect(modulesInGroup("ai").map((m) => m.id)).toEqual([
      "ai-tools",
      "insight",
      "knowledge-qa",
      "daily-report",
      "announcement-draft",
    ]);
    expect(modulesInGroup("admin").map((m) => m.id)).toEqual([
      "members",
      "billing",
      "analytics",
      "settings",
    ]);
  });

  it("分组表覆盖每个模块，且每个分组非空", () => {
    const groupIds = new Set(MODULE_GROUPS.map((g) => g.id));
    for (const m of WORKSPACE_MODULES) {
      expect(groupIds.has(m.group), `模块 ${m.id} 的分组 ${m.group} 不在 MODULE_GROUPS 里`).toBe(
        true,
      );
    }
    for (const g of MODULE_GROUPS) {
      expect(modulesInGroup(g.id).length, `分组 ${g.id} 为空`).toBeGreaterThan(0);
    }
  });

  it("viewer 隐藏成员/计费/分析三项，其余 33 项可见", () => {
    const hidden = WORKSPACE_MODULES.filter((m) => m.viewerHidden).map((m) => m.id);
    expect(hidden.sort()).toEqual(["analytics", "billing", "members"]);
    expect(modulesForRole("viewer")).toHaveLength(33);
    expect(modulesForRole("member")).toHaveLength(36);
  });

  /**
   * P1-B 默认可见性：首屏 = 核心 5 + 文档 + 管理 4，其余 26 项进「更多」。
   * 这里钉三件事：数量、**不丢不重**（两边并集恰好 36）、以及「可选 ≠ 删除」——
   * 26 项仍全部在更多里、仍各自有页（上面那条 page.tsx 断言对全表生效）。
   */
  it("首屏 10 项 / 「更多」26 项，两边并集恰好 36、互不重叠", () => {
    const primary = primaryModulesForRole("member");
    const optional = optionalModulesForRole("member");
    expect(primary).toHaveLength(10);
    expect(optional).toHaveLength(26);
    // 顺序不重要（注册表顺序 ≠ 清单书写顺序），集合必须等于声明的首屏清单
    expect(primary.map((m) => m.id).sort()).toEqual([...DEFAULT_VISIBLE_MODULE_IDS].sort());

    const ids = [...primary, ...optional].map((m) => m.id);
    expect(ids).toHaveLength(36);
    expect(new Set(ids).size, "有模块同时出现在首屏与「更多」，或两处都缺席").toBe(36);

    // 管理组固定压在首屏末尾（documents 属于知识组但默认可见，不能按 group 推导）
    expect(primary.slice(-4).map((m) => m.id)).toEqual([
      "members",
      "billing",
      "analytics",
      "settings",
    ]);
    // 「可选 ≠ 删除」：文档虽在知识组，仍必须出现在首屏
    expect(primary.map((m) => m.id)).toContain("documents");
  });

  it("viewer 的首屏少 3 项（成员/计费/分析），「更多」不变", () => {
    expect(primaryModulesForRole("viewer")).toHaveLength(7);
    expect(primaryModulesForRole("viewer").map((m) => m.id)).not.toContain("members");
    expect(optionalModulesForRole("viewer")).toHaveLength(26);
  });

  /**
   * 侧栏分区守卫（P1-B 首版真踩过）：布局曾按 `group === "core"` 切首屏，而 `documents`
   * 属于知识组却默认可见 ⇒ 它既不在首屏、也不在「更多」，**整项从侧栏消失**。
   * 当时的单测只验了注册表的并集，没验**分区**，所以没拦住。
   * 现在分区是注册表里的纯函数，这里钉「三段并集 == 该角色全部可见模块、且不重复」。
   */
  it("侧栏分区：primary+more+admin 的并集恰好等于该角色全部模块（不丢不重）", () => {
    for (const role of ["member", "viewer"]) {
      const { primary, more, admin } = sidebarSectionsForRole(role);
      const ids = [...primary, ...more, ...admin].map((m) => m.id);
      expect(ids).toHaveLength(modulesForRole(role).length);
      expect(new Set(ids).size, `${role} 的分区出现重复或遗漏`).toBe(ids.length);
      // 知识组但默认可见的 documents 必须在首屏
      expect(primary.map((m) => m.id)).toContain("documents");
      // 管理组只出现在 admin 段
      expect(admin.every((m) => m.group === "admin")).toBe(true);
      expect(primary.some((m) => m.group === "admin")).toBe(false);
      expect(more.some((m) => m.group === "admin")).toBe(false);
    }
    expect(sidebarSectionsForRole("member").primary).toHaveLength(6);
    expect(sidebarSectionsForRole("member").admin).toHaveLength(4);
    expect(sidebarSectionsForRole("member").more).toHaveLength(26);
  });

  it("moduleHref 拼出工作区路径（根模块不带多余斜杠）", () => {
    const overview = WORKSPACE_MODULES.find((m) => m.id === "overview")!;
    const board = WORKSPACE_MODULES.find((m) => m.id === "board")!;
    expect(moduleHref(overview, "w1")).toBe("/w/w1");
    expect(moduleHref(board, "w1")).toBe("/w/w1/board");
  });

  /**
   * 根因守卫：Cmd+K 的第二份手写清单已删除（2026-11-14），导航项改为从
   * WORKSPACE_MODULES 派生。这里钉住三件事，防止它悄悄长回来：
   * 1. 必须直接 map 全量注册表；
   * 2. 不得在注册表上 slice/filter 截断（那会真的漏入口）；
   * 3. navItems 段内不得再出现 href 字面量模板（第二份清单的形态特征）。
   *
   * 与 scripts/check_registry_cmdk.py 是两层防线：门禁在 CI 里判红，
   * 这条断言在单测里更早暴露（本地 `vitest` 就能看到）。
   */
  it("Cmd+K 导航项由 registry 派生（不存在第二份手写清单）", () => {
    const src = readFileSync(join(WEB_ROOT, "components/CommandPalette.tsx"), "utf-8");
    expect(src, "Cmd+K 应直接 map 全量注册表").toMatch(/WORKSPACE_MODULES\s*\.\s*map\s*\(/);
    expect(src, "派生时不得截断注册表（会漏入口）").not.toMatch(
      /WORKSPACE_MODULES\s*\.\s*(slice|filter)\s*\(/,
    );
    const start = src.indexOf("const navItems");
    const end = src.lastIndexOf("const q = query");
    expect(start, "找不到 navItems 声明").toBeGreaterThan(-1);
    expect(end, "找不到 navItems 之后的锚点").toBeGreaterThan(start);
    expect(
      src.slice(start, end),
      "navItems 里重新出现 href 字面量模板 = 第二份清单复活",
    ).not.toMatch(/href:\s*`\/w\/\$\{wid\}(?=[/`])/);
  });
});

describe("模块注册表：与真实页面 / 词条 / 图标一致", () => {
  it("每个模块都有对应的 page.tsx（不存在指向空路由的导航项）", () => {
    for (const m of WORKSPACE_MODULES) {
      const file = join(APP_WORKSPACE, m.path.replace(/^\//, ""), "page.tsx");
      expect(existsSync(file), `模块 ${m.id} 的页面不存在：${file}`).toBe(true);
    }
  });

  it("每个 labelKey 在 zh/en 的 nav.menu 里都存在（不会显示原始 key）", () => {
    for (const locale of ["zh", "en"] as const) {
      const menu = navMessages(locale);
      for (const m of WORKSPACE_MODULES) {
        const short = m.labelKey.replace(/^menu\./, "");
        expect(menu[short], `${locale} 缺少词条 nav.menu.${short}（模块 ${m.id}）`).toBeTruthy();
      }
      for (const g of MODULE_GROUPS) {
        if (!g.labelKey) continue;
        const short = g.labelKey.replace(/^menu\./, "");
        expect(menu[short], `${locale} 缺少分组词条 nav.menu.${short}`).toBeTruthy();
      }
    }
  });

  it("每个图标键都在 MODULE_ICONS 里（渲染层不会拿到 undefined）", () => {
    for (const m of WORKSPACE_MODULES) {
      expect(MODULE_ICONS[m.icon], `模块 ${m.id} 的图标键 ${m.icon} 不存在`).toBeTruthy();
    }
  });
});

describe("侧栏分区：工作区启用的可选模块（P1-B2）", () => {
  it("启用的模块回到各自分组，「更多」与它互补：并集仍是全部、不重不丢", () => {
    const enabled = ["wiki", "okr"];
    const { primary, groups, more, admin } = sidebarSectionsForRole("member", enabled);
    const pinned = groups.flatMap((g) => g.modules.map((m) => m.id));

    expect(pinned.sort()).toEqual([...enabled].sort());
    expect(more).toHaveLength(24);
    expect(more.map((m) => m.id)).not.toContain("wiki");

    const all = [...primary, ...groups.flatMap((g) => g.modules), ...more, ...admin].map(
      (m) => m.id,
    );
    expect(all).toHaveLength(36);
    expect(new Set(all).size, "启用开关让某个模块重复出现或消失").toBe(36);
  });

  it("归位到原分组：wiki 属知识组、okr 属规划组", () => {
    const { groups } = sidebarSectionsForRole("member", ["wiki", "okr"]);
    expect(groups.find((g) => g.group.id === "knowledge")?.modules.map((m) => m.id)).toEqual([
      "wiki",
    ]);
    expect(groups.find((g) => g.group.id === "planning")?.modules.map((m) => m.id)).toEqual([
      "okr",
    ]);
  });

  it("不传启用列表时与 P1-B1 完全一致（默认全部在「更多」）", () => {
    const { groups, more } = sidebarSectionsForRole("member");
    expect(groups).toEqual([]);
    expect(more).toHaveLength(26);
  });

  it("viewer 启用某项时也生效（角色过滤在前）", () => {
    const { more } = sidebarSectionsForRole("viewer", ["wiki"]);
    expect(more).toHaveLength(25);
  });
});
