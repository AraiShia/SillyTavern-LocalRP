"""Separate journals. Authoritative user notes and attributed quotes have different lifetimes."""

import hashlib
import json
import math
import re
import sqlite3
import threading
import time
from array import array


def fingerprint(*parts):
    return hashlib.sha256(
        json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()


def compact(s):
    return re.sub(r"[\W_]+", "", s.lower())


def terms(s):
    t = compact(s)
    return {t[i : i + 2] for i in range(len(t) - 1)} or {t}


def cosine(a, b):
    x = array("f", a)
    y = array("f", b)
    return sum(i * j for i, j in zip(x, y)) if len(x) == len(y) else 0


def fact(text):
    hit = re.match(r"^(?:请)?(?:记住|更正|更新设定)[：:，, ]+(.{1,240})$", text.strip(), re.S)
    if hit:
        value = re.split(r"[。！？\n]", hit[1], maxsplit=1)[0].strip()
        pair = re.split(r"[=＝：:]", value, maxsplit=1)
        return (pair[0].strip() if len(pair) > 1 else "", value)
    hit = re.match(
        r'^(?:以后|从现在起|今后)(?:私下)?(?:请)?(?:改)?叫我[「“"]?([^，。！？、”」"\n]{1,12})[”」"。！]*$',
        text.strip(),
    )
    return ("称呼", "称呼=" + hit[1]) if hit else ("", "")


def validate(obj):
    a = str(obj.get("actor", "")).strip()[:240]
    b = str(obj.get("thread", "")).strip()[:360]
    if not a or not b:
        raise ValueError("请先打开角色的一对一对话。")
    return a, b


def messages(s):
    out = []
    for i, msg in enumerate(s.get("history", [])):
        text = msg.get("text", "")
        if not isinstance(text, str) or not text.strip():
            continue
        role = "user" if msg.get("role") == "user" else "assistant"
        out.append((i, role, text, fingerprint(i, role, text)))
    return out


SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA secure_delete=ON;
CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT,thread TEXT,kind TEXT,seq INTEGER,role TEXT,
 body TEXT,tag TEXT,source TEXT,stamp REAL,vec BLOB,hidden INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS ix_items ON items(actor,thread,seq);
CREATE TABLE IF NOT EXISTS session(actor TEXT,thread TEXT,version TEXT,last REAL,answered INTEGER,enabled INTEGER,minutes INTEGER,
 quiet1 INTEGER,quiet2 INTEGER,after REAL DEFAULT 0,PRIMARY KEY(actor,thread));
CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT,thread TEXT,due REAL,subject TEXT,status TEXT);
CREATE TABLE IF NOT EXISTS active(actor TEXT PRIMARY KEY,thread TEXT);
"""


class Store:
    def __init__(self, base, mode, dirty):
        self.mode = mode
        self.db = sqlite3.connect(base / (mode + ".sqlite3"), check_same_thread=False, timeout=8)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        self.dirty = dirty
        self.lock = threading.RLock()

    def rows(self, sql, *args):
        return [dict(r) for r in self.db.execute(sql, args)]

    def session(self, a, b):
        self.db.execute(
            "insert or ignore into session(actor,thread,last,answered,enabled,minutes,quiet1,quiet2) values(?,?,?,0,?,45,23,8)",
            (a, b, time.time(), self.mode == "day"),
        )
        return self.rows("select * from session where actor=? and thread=?", a, b)[0]

    def sync(self, s):
        a, b = validate(s)
        hist = messages(s)
        version = fingerprint([x[3] for x in hist])
        with self.lock, self.db:
            cfg = self.session(a, b)
            self.db.execute("insert or replace into active(actor,thread) values(?,?)", (a, b))
            if cfg["version"] == version:
                return version
            before = {
                r["seq"]: r["source"]
                for r in self.rows(
                    "select seq,source from items where actor=? and thread=? and kind='quote'", a, b
                )
            }
            now = {i: h for i, r, t, h in hist}
            for i, h in before.items():
                if now.get(i) != h:
                    self.db.execute(
                        "delete from items where actor=? and thread=? and seq=? and kind in ('quote','fact')",
                        (a, b, i),
                    )
            batch = []
            for i, r, t, h in hist:
                if before.get(i) == h:
                    continue
                batch.append((a, b, "quote", i, r, t, "", h, time.time()))
                key, value = fact(t) if r == "user" else ("", "")
                if value:
                    batch.append((a, b, "fact", i, r, value, key, h, time.time()))
            self.db.executemany(
                "insert into items(actor,thread,kind,seq,role,body,tag,source,stamp) values(?,?,?,?,?,?,?,?,?)",
                batch,
            )
            tail = next((x[3] for x in reversed(hist) if x[1] == "user"), None)
            answered = cfg["answered"]
            if not tail:
                answered = 0
            elif tail not in before.values():
                answered = 1
            elif s.get("proactive"):
                answered = 0
            self.db.execute(
                "update session set version=?,last=?,answered=?,after=0 where actor=? and thread=?",
                (version, time.time(), answered, a, b),
            )
            self.dirty.set()
            return version

    def save(self, a, b, data):
        body = str(data.get("body", "")).strip()
        if not 1 <= len(body) <= 500:
            raise ValueError("记忆需要 1 到 500 个字。")
        kind = "scene" if data.get("scene") else "note"
        tag = str(data.get("tag", "")).strip()[:60]
        if not tag and "=" in body:
            tag = body.split("=", 1)[0].strip()[:60]
        with self.lock, self.db:
            scope = b if kind == "scene" else ""
            if tag:
                self.db.execute(
                    "delete from items where actor=? and thread=? and kind=? and tag=?",
                    (a, scope, kind, tag),
                )
            self.db.execute(
                "insert into items(actor,thread,kind,seq,role,body,tag,source,stamp) values(?,?,?,-1,'user',?,?,?,?)",
                (a, scope, kind, body, tag, fingerprint(body), time.time()),
            )
            self.dirty.set()

    def erase(self, a, b, key):
        with self.lock, self.db:
            hits = self.rows(
                "select * from items where id=? and actor=? and thread in ('',?)", key, a, b
            )
            if not hits:
                raise ValueError("记忆不存在或属于另一个分支。")
            item = hits[0]
            if item["seq"] < 0:
                self.db.execute("delete from items where id=?", (key,))
            else:
                self.db.execute(
                    "update items set body='',tag='',vec=null,hidden=1 where actor=? and thread=? and seq=?",
                    (a, b, item["seq"]),
                )

    def index_one(self, embed):
        with self.lock:
            rows = self.rows(
                "select id,body from items where hidden=0 and vec is null order by id desc limit 1"
            )
        if not rows:
            return False
        d = rows[0]
        vector = embed(d["body"][:600])
        with self.lock, self.db:
            self.db.execute("update items set vec=? where id=? and hidden=0", (vector, d["id"]))
        return True

    def retrieve(self, a, b, query, vec, shared=False, inspect=False, history=None):
        # Day data is read only in private mode. Never cross into a sibling chat.
        with self.lock:
            if shared:
                values = self.rows(
                    """select * from items where actor=? and hidden=0 and
                    ((thread='' and kind='note') or (kind='fact' and thread=(select thread from active where actor=?))) order by id desc""",
                    a,
                    a,
                )
            else:
                values = self.rows(
                    "select * from items where actor=? and thread in ('',?) and hidden=0 order by seq desc,id desc",
                    a,
                    b,
                )
        q = terms(query)
        candidates = []
        seen = set()
        superseded = set()
        speaker_only = bool(re.search("我(之前|以前|当时|有)?(说|提|告诉)过", query))
        for r in sorted(
            values,
            key=lambda x: (
                x["kind"] != "quote",
                x["kind"] in ("note", "scene"),
                x["stamp"] if x["seq"] < 0 else x["seq"],
            ),
            reverse=True,
        ):
            quote = r["kind"] == "quote"
            if history is not None and r["seq"] >= 0 and r["source"] not in history:
                continue
            if r["seq"] in superseded:
                continue
            if not quote and r["tag"]:
                if r["tag"] in seen:
                    if r["seq"] >= 0:
                        superseded.add(r["seq"])
                    continue
                seen.add(r["tag"])
            if quote and (speaker_only and r["role"] != "user" or (not inspect and not query)):
                continue
            if quote and r["role"] == "user" and fact(r["body"])[1]:
                continue
            body = r["body"]
            t = terms(body[:1600])
            common = len(q & t)
            lex = common / math.sqrt(max(len(q) * len(t), 1))
            semantic = cosine(vec, r["vec"]) if vec and r["vec"] else 0
            score = semantic * 0.64 + lex * 0.6 + (0.26 if r["tag"] and r["tag"] in query else 0)
            if quote and query and not common and semantic < 0.47:
                continue
            if quote and not inspect and (body.strip() == query.strip() or score < 0.16):
                continue
            if not quote:
                score += 0.32
            if quote and not inspect and history and r["seq"] >= len(history) - 3:
                continue
            label = {"note": "长期", "fact": "设定", "scene": "本场", "quote": "原话"}[r["kind"]]
            if r["seq"] >= 0:
                label += (" · 你" if r["role"] == "user" else " · 角色") + " #" + str(r["seq"] + 1)
            if shared:
                label = "日常 · " + label
            candidates.append(
                dict(
                    id=r["id"],
                    label=label,
                    kind=r["kind"],
                    body=body[:550],
                    tag=r["tag"],
                    score=round(score, 4),
                    vector=r["vec"] is not None,
                    readonly=shared,
                    seq=r["seq"],
                )
            )
        if query:
            candidates.sort(key=lambda x: x["score"], reverse=True)
        if inspect:
            return candidates[:50]
        top = candidates[:7]
        if not shared:
            # Fetch the other speaker's original line as evidence when an episode matches.
            for hit in list(top):
                if hit["kind"] != "quote" or speaker_only:
                    continue
                neighbor = next(
                    (
                        r
                        for r in values
                        if r["kind"] == "quote"
                        and r["seq"] == hit["seq"] + 1
                        and (history is None or r["source"] in history)
                    ),
                    None,
                )
                if (
                    neighbor
                    and neighbor["seq"] not in superseded
                    and not any(x["seq"] == neighbor["seq"] for x in top)
                    and not fact(neighbor["body"])[1]
                ):
                    hit["body"] += (
                        " ｜ 下一句"
                        + ("（你）" if neighbor["role"] == "user" else "（角色）")
                        + neighbor["body"][:180]
                    )
                    break
        return top

    def panel(self, a, b):
        with self.lock, self.db:
            self.db.execute(
                "update tasks set status='expired' where status='open' and due<?",
                (time.time() - 3600,),
            )
            cfg = self.session(a, b)
            return dict(
                config={k: cfg[k] for k in ("minutes", "enabled", "quiet1", "quiet2")},
                tasks=self.rows(
                    "select id,subject,due from tasks where actor=? and thread=? and status='open' order by due",
                    a,
                    b,
                ),
                counts=self.rows(
                    "select count(*) as total,count(vec) as vectors from items where actor=? and thread in (?,?) and hidden=0",
                    a,
                    "",
                    b,
                )[0],
            )

    def manage(self, a, b, act, d):
        with self.lock, self.db:
            self.session(a, b)
            if act == "config":
                self.db.execute(
                    "update session set enabled=?,minutes=?,quiet1=?,quiet2=? where actor=? and thread=?",
                    (
                        bool(d["enabled"]),
                        max(1, min(1440, int(d["minutes"]))),
                        int(d["quiet1"]) % 24,
                        int(d["quiet2"]) % 24,
                        a,
                        b,
                    ),
                )
            elif act == "plan":
                due = float(d["due"])
                sub = str(d["subject"]).strip()
                if not time.time() < due < time.time() + 366 * 86400 or not 1 <= len(sub) <= 180:
                    raise ValueError("请填写一年内的未来时间和提醒内容。")
                if not self.rows(
                    "select id from tasks where actor=? and thread=? and subject=? and status='open' and abs(due-?)<60",
                    a,
                    b,
                    sub,
                    due,
                ):
                    self.db.execute(
                        "insert into tasks(actor,thread,due,subject,status) values(?,?,?,?,'open')",
                        (a, b, due, sub),
                    )
            elif act == "cancel":
                self.db.execute(
                    "update tasks set status='cancelled' where actor=? and thread=? and id=?",
                    (a, b, int(d["id"])),
                )
            elif act == "reset":
                self.db.execute(
                    "delete from items where actor=? and thread=? and kind='scene'", (a, b)
                )
