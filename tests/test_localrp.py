"""Isolated regressions without loading real user data or connecting to the internet."""

import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock

from localrp.api import endpoint
from localrp.profiles import make_home
from localrp.service import Backend


class LocalTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        make_home(Path(folder.name), Path(folder.name).parent / "SillyTavern")
        self.b = Backend(Path(folder.name), 18900)
        for st in self.b.stores.values():
            self.addCleanup(st.db.close)
        self.b.embed = Mock(return_value=b"")
        self.b.complete = Mock(return_value="合成回答")
        self.s = {"actor": "sample.png", "thread": "A", "name": "甲", "history": []}

    def call(self, act, **kw):
        return self.b.dispatch(self.b.mode, self.b.epoch, act, dict(session=self.s, **kw))

    def add(self, text, role="user"):
        self.s["history"].append(dict(role=role, text=text))
        self.call("sync")

    def listing(self):
        return " ".join(r["body"] for r in self.call("notes")["rows"])

    def test_versions(self):
        self.add("以后叫我小满")
        self.add("以后叫我小鹿")
        self.assertNotIn("小满", self.listing())
        self.assertIn("小鹿", self.listing())
        self.add("灰外套", "assistant")
        self.s["history"][-1]["text"] = "蓝外套"
        self.call("sync")
        self.assertNotIn("灰外套", self.listing())
        self.assertIn("蓝外套", self.listing())
        self.s["history"].pop()
        self.call("sync")
        self.assertNotIn("蓝外套", self.listing())
        self.s["history"].pop()
        self.call("sync")
        self.assertIn("小满", self.listing())
        self.assertNotIn("小鹿", self.listing())

    def test_forget_branch(self):
        self.add("周末看萤火虫")
        self.call("save", body="日常=一只猫")
        self.call("save", body="场景=花海", scene=True)
        self.s["thread"] = "B"
        self.assertIn("一只猫", self.listing())
        self.assertNotIn("萤火虫", self.listing())
        self.assertNotIn("花海", self.listing())
        self.s["thread"] = "A"
        hit = next(r for r in self.call("notes")["rows"] if "萤火虫" in r["body"])
        self.call("erase", id=hit["id"])
        self.add("好呀", "assistant")
        self.assertNotIn("萤火虫", self.listing())
        self.call("reset")
        self.assertNotIn("花海", self.listing())
        self.s["actor"] = "other.png"
        self.assertNotIn("一只猫", self.listing())

    def test_lock(self):
        self.call("save", body="日常=山茶")
        epoch = self.b.epoch
        self.call("switch")
        self.call("save", body="秘密=糖果")
        self.assertIn("山茶", self.listing())
        self.add("秘密=桃花")
        self.call("share", confirm=True, body="周六出门")
        self.b.complete.side_effect = OSError("fake model offline")
        with self.assertRaises(OSError):
            self.call("generate", messages=[dict(role="user", content="hi")])
        self.assertIsNone(self.b.complete.call_args.args[2])
        self.call("switch")
        with self.assertRaises(PermissionError):
            self.b.dispatch("day", epoch, "notes", {})
        with self.assertRaises(PermissionError):
            self.b.dispatch("private", self.b.epoch, "notes", {})
        self.assertIn("周六出门", self.listing())
        self.assertNotIn("秘密", self.listing())

    def test_alarm(self):
        self.add("明天要出门")
        self.add("明早八点我叫你", "assistant")
        self.assertEqual(self.call("notes")["tasks"], [])
        when = time.time() + 300
        for _ in range(2):
            self.call("plan", due=when, subject="独立提醒")
        tasks = self.call("notes")["tasks"]
        self.assertEqual(len(tasks), 1)
        self.call("cancel", id=tasks[0]["id"])
        self.assertEqual(self.call("notes")["tasks"], [])
        self.call("config", enabled=True, minutes=1, quiet1=0, quiet2=0)
        db = self.b.stores["day"].db
        with db:
            db.execute("update session set last=0")
        wake = self.call("wake")
        self.assertIn("ticket", wake)
        self.assertEqual(self.call("wake"), {})
        self.call("ack", ticket=wake["ticket"])
        with db:
            db.execute("update session set last=0")
        self.assertEqual(self.call("wake"), {})

    def test_wait_does_not_cancel_real_reminder(self):
        self.add("晚安")
        self.call("config", enabled=True, minutes=1, quiet1=0, quiet2=0)
        self.call("plan", due=time.time() + 300, subject="给花浇水")
        db = self.b.stores["day"].db
        with db:
            db.execute("update session set last=0")
        self.b.complete.return_value = "WAIT"
        self.assertEqual(self.call("wake"), {})
        with db:
            db.execute("update tasks set due=?", (time.time() - 1,))
        self.b.complete.return_value = "给花浇水啦。"
        self.assertIn("ticket", self.call("wake"))

    def test_external_filter(self):
        (self.b.base / "daily-api.json").write_text(
            json.dumps(
                dict(enabled=True, model="sim", api_key="", base_url="http://127.0.0.1:1/v1")
            )
        )
        self.add("请说早安")
        self.s.update(mode="day", epoch=self.b.epoch, target="日常 API")
        self.call(
            "generate",
            localrp=self.s,
            messages=[dict(role="user", content="不应外发的合成拼接内容")],
        )
        self.assertNotIn("合成拼接", str(self.b.complete.call_args.args[0]))
        self.add("私密模式")
        with self.assertRaises(ValueError):
            self.call("generate", localrp=self.s)
        self.assertEqual(self.b.complete.call_count, 1)

    def test_local_only_routes(self):
        for name in ["local", "embedding"]:
            (self.b.base / (name + "-api.json")).write_text(
                json.dumps(
                    dict(
                        enabled=True,
                        model="sample",
                        api_key="",
                        base_url="https://example.invalid/v1",
                    )
                )
            )
            with self.assertRaises(ValueError):
                endpoint(self.b.base, name)

    def test_overlapping_roles_and_private_configuration(self):
        self.call("save", body="地点=小巷")
        self.call("switch")
        self.assertIn("小巷", self.listing())
        self.call("save", body="地点=湖边")
        result = self.b.recall("private", self.s, "地点")
        self.assertEqual([x["body"] for x in result], ["地点=湖边"])
        (self.b.base / "daily-api.json").write_text("broken")
        self.call("generate", messages=[dict(role="user", content="hi")])
        self.assertIsNone(self.b.complete.call_args.args[2])

    def test_unapproved_sharing(self):
        self.call("switch")
        with self.assertRaises(ValueError):
            self.call("share", body="禁止同步")
        self.call("switch")
        self.assertNotIn("禁止同步", self.listing())


if __name__ == "__main__":
    unittest.main(verbosity=2)
