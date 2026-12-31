// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";

/**
 * IM WebSocket 默认关闭回归测试（F2 控制台噪音）。
 *
 * 背景：本部署形态（Next.js standalone / Vercel）不处理 WebSocket upgrade，
 * 握手恒失败。原实现挂载即连、失败后还会重连 5 次——即使有上限，每个标签页
 * 仍会在浏览器控制台留下成片的握手失败红字。实时性已由 useIM 的 5s 轮询兜底
 * （ADR-009 §2.1.1），因此实时通道改为**默认关闭**，仅 NEXT_PUBLIC_IM_WS_ENABLED=1
 * 时启用。
 *
 * 本用例锁定：
 *  1. 未设置开关（默认）→ 不创建任何 WebSocket；手动 connect() 也不创建；
 *  2. 未设置开关时 useIM 的 5s 轮询兜底照常工作；
 *  3. 开关为 "1"（容忍首尾空格）→ 照常首次连接（重连上限见 im-ws-reconnect-bound）。
 */

class CountingWebSocket {
  static instances: CountingWebSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor() {
    CountingWebSocket.instances.push(this);
  }
  send(): void {}
  close(): void {
    this.readyState = CountingWebSocket.CLOSED;
  }
}

const ORIGINAL_IM_WS_ENABLED = process.env.NEXT_PUBLIC_IM_WS_ENABLED;

const { apiMock, apiListMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
  apiListMock: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ api: apiMock, apiList: apiListMock }));

function makeMsg(id: string, createdAt: string) {
  return {
    id,
    conversationId: "cid-1",
    authorId: "u-1",
    author: { id: "u-1", name: "甲", email: null, image: null },
    body: id,
    type: "text",
    createdAt,
    editedAt: null,
    revokedAt: null,
    replyToId: null,
    mentions: [],
    attachments: [],
  };
}
const MSG_1 = makeMsg("m1", "2026-10-11T00:00:01.000Z");
const MSG_2 = makeMsg("m2", "2026-10-11T00:00:05.000Z");

beforeEach(() => {
  CountingWebSocket.instances = [];
  delete process.env.NEXT_PUBLIC_IM_WS_ENABLED;
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", CountingWebSocket);
  apiListMock.mockResolvedValue([]);
  apiMock.mockImplementation(async (url: string) => {
    if (url.includes("/read")) return null;
    if (url.includes("/messages")) {
      return url.includes("after=")
        ? { messages: [MSG_2], hasMore: false }
        : { messages: [MSG_1], hasMore: false };
    }
    return { id: "cid-1", name: "会话", unreadCount: 0 };
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  if (ORIGINAL_IM_WS_ENABLED === undefined) delete process.env.NEXT_PUBLIC_IM_WS_ENABLED;
  else process.env.NEXT_PUBLIC_IM_WS_ENABLED = ORIGINAL_IM_WS_ENABLED;
});

describe("isImWsEnabled 开关解析", () => {
  it("默认关闭；仅 trim 后等于 1 才开启（与 envFlag 同口径）", async () => {
    const { isImWsEnabled } = await import("@/lib/im/ws-client");
    expect(isImWsEnabled()).toBe(false);

    for (const [value, expected] of [
      ["", false],
      ["0", false],
      ["true", false],
      ["1", true],
      [" 1 ", true],
    ] as const) {
      process.env.NEXT_PUBLIC_IM_WS_ENABLED = value;
      expect(isImWsEnabled(), `value=${JSON.stringify(value)}`).toBe(expected);
    }
  });
});

describe("IM WebSocket 默认关闭（F2）", () => {
  it("默认不创建 WebSocket：挂载、手动 connect、推进 10 分钟都没有握手", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { useIMWebSocket } = await import("@/lib/im/ws-client");
    const { result } = renderHook(() => useIMWebSocket("ws-1"));
    await act(async () => {});

    expect(CountingWebSocket.instances.length).toBe(0);
    expect(result.current.status).toBe("disconnected");

    // 手动 connect / subscribe 也不应触发握手或抛错
    act(() => {
      result.current.connect();
      result.current.subscribe("cid-1");
      result.current.unsubscribe("cid-1");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_000);
    });

    expect(CountingWebSocket.instances.length).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("默认关闭时 useIM 的 5s 轮询兜底照常工作", async () => {
    const { useIM } = await import("@/components/im/useIM");
    const { result } = renderHook(() => useIM("ws-1"));
    await act(async () => {});
    await act(async () => {
      await result.current.selectConversation("cid-1");
    });
    expect(result.current.messages.map((m) => m.id)).toEqual(["m1"]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });

    expect(CountingWebSocket.instances.length).toBe(0);
    expect(apiMock.mock.calls.some((c) => String(c[0]).includes("after="))).toBe(true);
    expect(result.current.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  it('开关为 "1" 时照常发起首次连接', async () => {
    process.env.NEXT_PUBLIC_IM_WS_ENABLED = "1";
    const { useIMWebSocket } = await import("@/lib/im/ws-client");
    renderHook(() => useIMWebSocket("ws-1"));
    await act(async () => {});
    expect(CountingWebSocket.instances.length).toBe(1);
  });
});
