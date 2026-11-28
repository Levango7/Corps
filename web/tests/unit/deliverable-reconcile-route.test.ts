// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ reconcile: vi.fn() }));
vi.mock("@/lib/delivery/reconcile", () => ({
  reconcileDeliverables: mocks.reconcile,
}));
vi.mock("@/lib/red-metrics", () => ({ withRed: (fn: unknown) => fn }));

import { GET } from "@/app/api/cron/deliverable-reconcile/route";

const previousSecret = process.env.CRON_SECRET;
const secret = `unit-${Math.random().toString(36).slice(2)}`;

function request(token?: string, limit = "3") {
  return new NextRequest(`http://localhost/api/cron/deliverable-reconcile?limit=${limit}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

describe("deliverable reconcile cron route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = secret;
    mocks.reconcile.mockResolvedValue({
      scanned: 2,
      claimed: 1,
      reconciled: 1,
      active: 0,
      retried: 0,
      exhausted: 0,
      skipped: 0,
      auditFailed: 0,
    });
  });

  afterEach(() => {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  });

  it("错误密钥返回 401，且不执行对账", async () => {
    const response = await GET(request("wrong-token"));
    expect(response.status).toBe(401);
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it("正确密钥执行有界对账并透传 limit", async () => {
    const response = await GET(request(secret));
    expect(response.status).toBe(200);
    expect(mocks.reconcile).toHaveBeenCalledWith({ limit: 3 });
    const body = await response.json();
    expect(body.data).toEqual(expect.objectContaining({ scanned: 2, reconciled: 1 }));
  });
});
