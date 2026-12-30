"""OpenAI-compatible text and vector adapters. Remote routing is opt-in and day-only."""

import http.client
import json
from urllib.parse import urlsplit


def endpoint(base, name):
    try:
        data = json.loads((base / (name + "-api.json")).read_text("utf-8-sig"))
        if not isinstance(data, dict):
            raise ValueError
        if name != "local":
            if data["enabled"] is False:
                return None
            if data["enabled"] is not True:
                raise ValueError
        cfg = {k: data[k].strip() for k in ("base_url", "api_key", "model")}
        u = urlsplit(cfg["base_url"])
        if not u.hostname or not cfg["model"] or u.username or u.password or u.query or u.fragment:
            raise ValueError
        if u.scheme not in ("http", "https") or not 0 < (u.port or 1) < 65536:
            raise ValueError
        if u.hostname != "127.0.0.1" and (name != "daily" or u.scheme != "https"):
            raise ValueError
        return cfg
    except (ValueError, TypeError, KeyError, AttributeError, OSError):
        raise ValueError(f"{name}-api.json 配置错误。请检查模型名称、地址和开关。") from None


def request(cfg, route, payload, timeout=180):
    u = urlsplit(cfg["base_url"])
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if cfg["api_key"]:
        headers["Authorization"] = "Bearer " + cfg["api_key"]
    client = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
    conn = client(u.hostname, u.port, timeout=timeout)
    try:
        conn.request(
            "POST",
            u.path.rstrip("/") + "/" + route,
            json.dumps(payload, ensure_ascii=False).encode(),
            headers,
        )
        reply = conn.getresponse()
        if reply.status != 200:
            raise ValueError("请求失败，HTTP " + str(reply.status) + "。没有切换服务。")
        try:
            return json.loads(reply.read(8 * 1024 * 1024))
        except ValueError:
            raise ValueError("模型服务返回的 JSON 无效。") from None
    except (OSError, http.client.HTTPException, UnicodeError):
        raise ValueError("模型服务连接失败，请检查服务和配置。") from None
    finally:
        conn.close()
