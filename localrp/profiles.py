"""Provision two independent profiles, without changing existing chats or ST defaults."""

import base64
import json
import math
import shutil
import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOST = "127.0.0.1"
MODES = ("day", "private")


def save(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")


def make_card(path):
    name = "简宁"
    profile = dict(
        name=name,
        description="简宁，28岁，做插画工作。和{{user}}是相识多年的朋友，喜欢观察街边的小事。平时说自然简练的简体中文，熟悉后会轻轻打趣。只扮演自己，不替对方行动。尊重用户的设定和更正，不编造双方的往事。",
        personality="好奇、体贴，有自己的兴趣和判断。",
        scenario="",
        first_mes="我刚画完一张明信片，想寄给你。你喜欢海边还是山里的风景？",
        mes_example="",
        creator_notes="LocalRP 的示例角色，可自行替换。",
        system_prompt="",
        post_history_instructions="",
        alternate_greetings=[],
        tags=[],
        creator="LocalRP",
        character_version="1.0",
        extensions={},
    )
    card = {
        **profile,
        "spec": "chara_card_v2",
        "spec_version": "2.0",
        "data": profile,
        "chat": "简宁 - 初次见面",
    }

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    # Original dusk landscape. Encode the same character data in both profiles.
    raw = bytearray()
    for y in range(360):
        raw.append(0)
        for x in range(256):
            c = (47 + y // 2, 63 + y // 3, 121 + y // 5)
            if (x - 161) ** 2 + (y - 135) ** 2 < 43**2:
                c = (255, 231, 182)
            if y > 196 + 17 * math.sin(x / 48 + 1):
                c = (84, 99, 153)
            if y > 228 + 26 * math.sin(x / 56 - 1.6):
                c = (45, 61, 111)
            if y > 273 + 17 * math.cos(x / 54):
                c = (19, 37, 74)
            if y < 110 and ((x * 331 + y * 89) % 1291 == 0):
                c = (231, 216, 180)
            raw.extend(c)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", 256, 360, 8, 2, 0, 0, 0))
        + chunk(
            b"tEXt", b"chara\0" + base64.b64encode(json.dumps(card, ensure_ascii=False).encode())
        )
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


def make_home(base, st):
    if base.is_relative_to(ROOT) or base.is_relative_to(st):
        raise ValueError("数据目录必须位于插件和酒馆目录之外。")
    base.mkdir(parents=True, exist_ok=True, mode=0o700)
    marker = base / ".localrp"
    if not marker.is_file():
        if any(base.iterdir()):
            raise ValueError("请使用一个空目录作为 LocalRP 数据目录。")
        marker.write_text("LocalRP profiles v1", "utf8")
    files = {
        "local-api.json": dict(
            base_url="http://127.0.0.1:8080/v1", api_key="", model="local-model"
        ),
        "daily-api.json": dict(enabled=False, base_url="", api_key="", model=""),
        "embedding-api.json": dict(
            enabled=False, base_url="http://127.0.0.1:8081/v1", api_key="", model="local-embedding"
        ),
    }
    for name, obj in files.items():
        if not (base / name).exists():
            save(base / name, obj)


def provision(st, base):
    for mode in MODES:
        config = base / (mode + ".yaml")
        if not config.exists():
            src = (st / "default/config.yaml").read_text("utf8")
            for opt in [
                "enableAccessLog",
                "autoUpdate",
                "autoDownload",
                "enableDownloadableTokenizers",
                "enableServerPluginsAutoUpdate",
            ]:
                src = src.replace(opt + ": true", opt + ": false")
            config.write_text(src.replace("minLogLevel: 0", "minLogLevel: 2"), encoding="utf8")
        user = base / "data" / mode / "default-user"
        ext = user / "extensions" / "SillyTavern-LocalRP"
        ext.mkdir(exist_ok=True, parents=True)
        for file in ("index.js", "manifest.json", "style.css"):
            source = ROOT / "localrp" / "launcher.js" if file == "index.js" else ROOT / file
            shutil.copyfile(source, ext / file)
        if (user / "settings.json").exists():
            continue
        s = json.loads((st / "default/content/settings.json").read_text("utf-8-sig"))
        s.update(
            firstRun=False,
            username="我",
            active_character="LocalRP-demo.png",
            main_api="openai",
            amount_gen=768,
            max_context=12288,
        )
        s["power_user"].update(auto_connect=True, auto_load_chat=True)
        s["oai_settings"].update(
            chat_completion_source="custom",
            custom_url="http://127.0.0.1:8080/v1",
            custom_model="LocalRP",
            openai_max_context=12288,
            openai_max_tokens=768,
            stream_openai=False,
            temp_openai=0.85,
            top_p_openai=0.95,
            show_external_models=False,
            openai_model="LocalRP",
        )
        card = user / "characters/LocalRP-demo.png"
        if not card.exists():
            make_card(card)
        save(user / "settings.json", s)
