#!/usr/bin/env python3
"""本地确定性 LLM mock：只服务 #399 全链路集成测试。

暴露 OpenAI 兼容的 POST /v1/chat/completions，固定返回带二级标题的
中文 Markdown。正文不含任何真实模型/密钥信息，测试可断言产物非空。
"""

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import sys


def deterministic_markdown() -> str:
    return (
        "# 全链路集成测试交付物\n\n"
        "这是本地确定性 mock LLM 生成的正文，用于验证 Nexusloom worker\n"
        "真实执行并产出非空交付物。\n\n"
        "## 结论\n\n"
        "- 提交任务成功\n"
        "- worker 执行成功\n"
        "- 产物文件非空\n"
        "- 审批状态回写正确\n"
    )


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length else b""
        try:
            json.loads(raw or b"{}")
        except json.JSONDecodeError:
            self._send(400, {"error": "invalid json"})
            return
        self._send(
            200,
            {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": deterministic_markdown(),
                        },
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1},
            },
        )

    def do_GET(self):
        self._send(200, {"status": "ok"})

    def _send(self, status: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        # 保持失败日志可读但不记录请求体（请求体可能含用户查询）。
        sys.stderr.write(f"[mock-llm] {self.address_string()} {fmt % args}\n")


def main():
    host = os.environ.get("MOCK_LLM_HOST", "127.0.0.1")
    port = int(os.environ.get("MOCK_LLM_PORT", "8912"))
    server = HTTPServer((host, port), Handler)
    print(f"[mock-llm] listening on {host}:{port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
