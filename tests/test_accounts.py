"""R-01 / R-03 / R-02 回归测试（R6 复核 D-03 要求固化）。

全部用临时数据目录，绝不碰真实 var/。跑法：
    python -m unittest discover -s tests -v

覆盖：
- R-01 空兑换码 / 未配置默认关闭 / 正确码仅一次 / 第二人拒绝 / 非字符串不 500
- R-03 并发错密码只允许阈值内真校验 / 锁定后正确密码也拒 / 成功清计数
- R-02 新令牌只存哈希 / 绝对与闲置过期 / 旧明文迁移 / 登出一枚与全部 / 改密清会话
"""

import io
import json
import os
import pathlib
import sys
import tempfile
import types
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "api_server"))

from api_server import server      # noqa: E402
# server.py 内部是平级 `import accounts`，必须补丁同一个模块对象，
# 用 `from api_server import accounts` 会拿到另一份实例，补丁不生效。
import accounts                    # noqa: E402


class TempStoreTest(unittest.TestCase):
    """每个用例一套干净的临时账号库 + 会话库。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        d = pathlib.Path(self._tmp.name)
        self._saved = {k: getattr(accounts, k) for k in
                       ("VAR_DIR", "USERS_FILE", "GUARD_FILE", "BUG_FILE", "SESSIONS_FILE")}
        accounts.VAR_DIR = d
        accounts.USERS_FILE = d / "users.json"
        accounts.GUARD_FILE = d / "login_guard.json"
        accounts.BUG_FILE = d / "bug_hunter.json"
        accounts.SESSIONS_FILE = d / "auth_sessions.json"
        server._redeem_fails.clear()
        # 兑换码模块打桩：不依赖 theme_module 的 codes.json / _salt.txt
        self._old_redeem = sys.modules.get("redeem")
        fake = types.ModuleType("redeem")
        fake.verify = lambda code: (False, "兑换码不对")
        fake.consume = lambda code, uid: (True, "")
        sys.modules["redeem"] = fake
        self.addCleanup(self._restore)

    def _restore(self):
        for k, v in self._saved.items():
            setattr(accounts, k, v)
        if self._old_redeem is None:
            sys.modules.pop("redeem", None)
        else:
            sys.modules["redeem"] = self._old_redeem
        server._redeem_fails.clear()
        self._tmp.cleanup()

    def make_user(self, name="tester", pwd="secret123"):
        res = accounts.register(name, pwd)
        self.assertTrue(res.get("ok"), res)
        return res["id"], res["token"]

    def redeem(self, payload, token):
        """直接调 do_POST 的 /api/redeem 分支，捕获 _json 的返回。"""
        body = json.dumps(payload).encode("utf-8")
        h = object.__new__(server.Handler)
        h.path = "/api/redeem"
        h.headers = {"X-MC-Auth": token or "", "Content-Length": str(len(body))}
        h.rfile = io.BytesIO(body)
        h.client_address = ("127.0.0.1", 40000)
        out = {}

        def cap(data, code=200):
            out["data"] = data
            out["code"] = code

        h._json = cap
        h._gate = lambda: True
        h.do_POST()
        return out.get("code"), out.get("data") or {}


class RedeemTest(TempStoreTest):
    """R-01：空码 / 未配置 / 一次性 / 非字符串。"""

    def test_empty_code_rejected(self):
        uid, tok = self.make_user()
        for payload in ({}, {"code": ""}, {"code": "   "}, {"code": None}):
            with self.subTest(payload=payload):
                code, data = self.redeem(payload, tok)
                self.assertEqual(code, 400)
                self.assertEqual(data.get("msg"), "请输入兑换码")
        self.assertFalse(accounts.BUG_FILE.exists())
        self.assertFalse(accounts.is_aura(accounts.find("tester")))

    def test_unconfigured_bug_code_stays_closed(self):
        uid, tok = self.make_user()
        with mock.patch.object(accounts, "BUG_HUNTER_CODE", ""):
            code, data = self.redeem({"code": "ANY-CODE"}, tok)
        self.assertEqual(code, 400)
        self.assertFalse(accounts.BUG_FILE.exists())
        self.assertFalse(accounts.is_aura(accounts.find("tester")))

    def test_non_string_code_no_500(self):
        uid, tok = self.make_user()
        for bad in (123, {"a": 1}, [1], True):
            with self.subTest(bad=bad):
                code, data = self.redeem({"code": bad}, tok)
                self.assertNotEqual(code, 500)
                self.assertEqual(code, 400)

    def test_bug_code_once_and_second_user_rejected(self):
        uid1, tok1 = self.make_user("alice", "secret123")
        uid2, tok2 = self.make_user("bob", "secret456")
        with mock.patch.object(accounts, "BUG_HUNTER_CODE", "TEST-CODE"):
            code, data = self.redeem({"code": "test-code"}, tok1)   # 大小写规范化后命中
            self.assertEqual(code, 200, data)
            self.assertTrue(data.get("ok"))
            self.assertTrue(accounts.BUG_FILE.exists())
            code2, data2 = self.redeem({"code": "TEST-CODE"}, tok2)  # 第二人拒绝
            self.assertEqual(code2, 400)
            self.assertFalse(accounts.is_aura(accounts.find("bob")))
            code3, data3 = self.redeem({"code": "TEST-CODE"}, tok1)  # 本人重复用不算重复消费
            self.assertEqual(code3, 200, data3)

    def test_redeem_requires_login(self):
        self.make_user()
        code, data = self.redeem({"code": "X"}, "")
        self.assertEqual(code, 401)


class LoginConcurrencyTest(TempStoreTest):
    """R-03：登录整段同锁，并发错密码不许放大锁定阈值。"""

    def test_concurrent_wrong_password_capped(self):
        self.make_user("victim", "rightpass1")
        with ThreadPoolExecutor(max_workers=20) as pool:
            results = list(pool.map(
                lambda _: accounts.login("victim", "wrongpass", ip=""), range(20)))
        real = [r for r in results if r.get("msg") == "用户名或密码错误"]
        locked = [r for r in results if r.get("locked")]
        self.assertEqual(len(real), accounts.MAX_FAILS)      # 只有 5 次真进了 PBKDF2
        self.assertEqual(len(locked), 20 - accounts.MAX_FAILS)

    def test_locked_blocks_correct_password(self):
        self.make_user("victim2", "rightpass2")
        for _ in range(accounts.MAX_FAILS):
            accounts.login("victim2", "wrongpass", ip="")
        res = accounts.login("victim2", "rightpass2", ip="")
        self.assertTrue(res.get("locked"))
        self.assertFalse(res.get("ok"))

    def test_success_clears_fail_count(self):
        self.make_user("okuser", "rightpass3")
        for _ in range(3):
            accounts.login("okuser", "wrongpass", ip="")
        res = accounts.login("okuser", "rightpass3", ip="")
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(accounts.guard_left(["u:okuser"]), accounts.MAX_FAILS)


class SessionTest(TempStoreTest):
    """R-02：哈希存储 / 过期 / 迁移 / 撤销。"""

    def test_new_token_hash_only(self):
        uid, tok = self.make_user()
        users_text = accounts.USERS_FILE.read_text(encoding="utf-8")
        self.assertNotIn(tok, users_text)                    # 明文不落盘
        sess = json.loads(accounts.SESSIONS_FILE.read_text(encoding="utf-8"))
        self.assertIn(accounts._tok_hash(tok), sess)         # 只存哈希
        self.assertEqual(sess[accounts._tok_hash(tok)]["uid"], uid)

    def test_absolute_expiry(self):
        uid, tok = self.make_user()
        sess = json.loads(accounts.SESSIONS_FILE.read_text(encoding="utf-8"))
        sess[accounts._tok_hash(tok)]["expires_at"] = 1      # 早已到期
        accounts.SESSIONS_FILE.write_text(json.dumps(sess), encoding="utf-8")
        self.assertIsNone(accounts.verify_token(tok))
        left = json.loads(accounts.SESSIONS_FILE.read_text(encoding="utf-8"))
        self.assertNotIn(accounts._tok_hash(tok), left)      # 过期即清

    def test_idle_expiry(self):
        uid, tok = self.make_user()
        sess = json.loads(accounts.SESSIONS_FILE.read_text(encoding="utf-8"))
        rec = sess[accounts._tok_hash(tok)]
        rec["last_seen"] = rec["created_at"] - accounts.SESSION_IDLE_SECONDS - 10
        accounts.SESSIONS_FILE.write_text(json.dumps(sess), encoding="utf-8")
        self.assertIsNone(accounts.verify_token(tok))

    def test_legacy_plaintext_migrated(self):
        uid, tok = self.make_user()
        legacy = "legacytoken_" + "x" * 30                 # 老式明文，长度够
        data = json.loads(accounts.USERS_FILE.read_text(encoding="utf-8"))
        for u in data["users"]:
            if u["id"] == uid:
                u["tokens"].append(legacy)
        accounts.USERS_FILE.write_text(json.dumps(data), encoding="utf-8")
        user = accounts.verify_token(legacy)                # 第一次命中 → 迁移
        self.assertIsNotNone(user)
        self.assertEqual(user["id"], uid)
        text = accounts.USERS_FILE.read_text(encoding="utf-8")
        self.assertNotIn(legacy, text)                      # 明文已删
        self.assertIsNotNone(accounts.verify_token(legacy)) # 迁移后仍认（走哈希）

    def test_logout_single_token(self):
        uid, tok1 = self.make_user()
        tok2 = accounts.login("tester", "secret123")["token"]
        self.assertTrue(accounts.logout(tok1))
        self.assertIsNone(accounts.verify_token(tok1))
        self.assertIsNotNone(accounts.verify_token(tok2))   # 别的设备不受影响

    def test_logout_all(self):
        uid, tok1 = self.make_user()
        tok2 = accounts.login("tester", "secret123")["token"]
        res = accounts.logout_all(uid)
        self.assertTrue(res["ok"])
        self.assertGreaterEqual(res["revoked"], 2)
        self.assertIsNone(accounts.verify_token(tok1))
        self.assertIsNone(accounts.verify_token(tok2))

    def test_change_password_revokes_sessions(self):
        uid, tok = self.make_user()
        res = accounts.change_password(uid, "secret123", "newsecret456")
        self.assertTrue(res.get("ok"), res)
        self.assertIsNone(accounts.verify_token(tok))       # 旧会话全作废
        self.assertIsNotNone(accounts.verify_token(res["token"]))


if __name__ == "__main__":
    unittest.main()