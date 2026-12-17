"""MaestroCore 账号（用户名 + 密码，本地 users.json，零依赖）

- 没有短信、没有邮箱、没有验证码，也绝不连任何第三方服务
- 密码用 PBKDF2-HMAC-SHA256（12 万次迭代 + 盐）存成哈希，明文不进文件
- 用户名全站唯一，注册时撞名直接提示“该账号已被使用”
- 内置管理员：MaestroCore（密码从环境变量 MC_ADMIN_PASS 读，未配置时每次启动随机生成并打印在日志里）
  → 只有管理员能看见隐藏主题
- 普通账号想解锁隐藏主题，只能拿爱发电的兑换码来换（/api/redeem）

数据文件：var/users.json
"""

import hashlib
import hmac
import json
import os
import pathlib
import re
import secrets
import sys
import threading
import time

sys.dont_write_bytecode = True

_LOCK = threading.RLock()   # 同一时间只让一个请求改 users.json，杜绝“两个同名同时注册成功”

ROOT = pathlib.Path(__file__).resolve().parent.parent
VAR_DIR = pathlib.Path(os.environ.get("MC_DATA_DIR") or (ROOT / "var"))
USERS_FILE = VAR_DIR / "users.json"

NAME_RE = re.compile(r"^[0-9A-Za-z_\-\u4e00-\u9fa5]{2,20}$")
ADMIN_NAME = "MaestroCore"

# 管理员密码不写死在代码里：优先读环境变量，没配就随机生成（只用于首次初始化）
_ADMIN_PASS_ENV = (os.environ.get("MC_ADMIN_PASS") or "").strip()
if _ADMIN_PASS_ENV:
    ADMIN_PASS = _ADMIN_PASS_ENV
else:
    ADMIN_PASS = secrets.token_urlsafe(12)
    print("[MaestroCore] 未配置 MC_ADMIN_PASS，本次启动使用随机管理员初始化密码：" + ADMIN_PASS,
          file=sys.stderr)

# Bug 猎人专属码：只此一个，一次性（绑定第一个使用者）
BUG_HUNTER_CODE = (os.environ.get("MC_BUG_HUNTER_CODE") or "BUG-HUNTER-2026").strip().upper()
BUG_FILE = VAR_DIR / "bug_hunter.json"
ITER = 120000


# ---------------------------------------------------------------- 存取
def _read(path, default):
    try:
        data = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
        return data if isinstance(data, type(default)) else default
    except (OSError, json.JSONDecodeError):
        return default


def _write(path, data):
    """原子写：先写临时文件再 os.replace，中途断也不会把 users.json 写坏。"""
    p = pathlib.Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        f.write(json.dumps(data, ensure_ascii=False, indent=1))
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, p)


def hash_password(password, salt=None):
    salt = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", (password or "").encode("utf-8"), salt.encode(), ITER).hex()
    return f"pbkdf2${ITER}${salt}${digest}"


def check_password(password, stored):
    try:
        algo, iters, salt, digest = (stored or "").split("$")
        if algo != "pbkdf2":
            return False
        calc = hashlib.pbkdf2_hmac("sha256", (password or "").encode("utf-8"), salt.encode(), int(iters)).hex()
        return hmac.compare_digest(calc, digest)
    except Exception:  # noqa: BLE001
        return False


# ---------------------------------------------------------------- 防爆破
GUARD_FILE = VAR_DIR / "login_guard.json"
MAX_FAILS = 5                 # 同一个用户名连续失败几次就锁
IP_MAX_FAILS = 30             # 同一 IP 累计失败多少才短暂掐一下
FAIL_WINDOW = 10 * 60         # 失败计数窗口
LOCK_SECONDS = 10 * 60        # 账号锁多久
REG_LIMIT = 5                 # 同一 IP 每小时最多注册几个
REG_WINDOW = 60 * 60

# 一个固定盐的假哈希：名字不存在时也走一遍哈希，避免靠响应快慢猜名字
DUMMY_HASH = hash_password("mc-dummy-password", "mc-dummy-salt-0001")


def _guard():
    return _read(GUARD_FILE, {})


def _guard_save(data):
    _write(GUARD_FILE, data)


def guard_wait(keys):
    """返回还要等多少秒（0 表示没锁）"""
    now = int(time.time())
    g = _guard()
    wait = 0
    for k in keys:
        rec = g.get(k) or {}
        if rec.get("locked_until", 0) > now:
            wait = max(wait, int(rec["locked_until"]) - now)
    return wait


def guard_fail(keys, max_fails=MAX_FAILS, lock=LOCK_SECONDS):
    now = int(time.time())
    g = _guard()
    for k in keys:
        rec = g.get(k) or {}
        if not rec.get("first") or now - int(rec["first"]) > FAIL_WINDOW:
            rec = {"first": now, "fails": 0}
        rec["fails"] = int(rec.get("fails", 0)) + 1
        rec["last"] = now
        if rec["fails"] >= max_fails:
            rec["locked_until"] = now + lock
            rec["fails"] = 0
            rec["first"] = now
        g[k] = rec
    # 顺手清掉太老的记录，别让文件无限长
    for k in list(g.keys()):
        if now - int(g[k].get("last") or 0) > 24 * 3600 and not g[k].get("locked_until"):
            g.pop(k, None)
    _guard_save(g)


def guard_left(keys):
    now = int(time.time())
    g = _guard()
    left = MAX_FAILS
    for k in keys:
        rec = g.get(k) or {}
        if rec.get("first") and now - int(rec["first"]) <= FAIL_WINDOW:
            left = min(left, MAX_FAILS - int(rec.get("fails", 0)))
    return max(0, left)


def guard_clear(keys):
    g = _guard()
    hit = False
    for k in keys:
        if k in g:
            g.pop(k, None)
            hit = True
    if hit:
        _guard_save(g)


def reg_limit_hit(ip):
    now = int(time.time())
    g = _guard()
    key = "reg:" + ip
    rec = g.get(key) or {}
    if not rec.get("first") or now - int(rec["first"]) > REG_WINDOW:
        rec = {"first": now, "count": 0}
    if int(rec.get("count", 0)) >= REG_LIMIT:
        g[key] = rec
        _guard_save(g)
        return True
    rec["count"] = int(rec.get("count", 0)) + 1
    rec["last"] = now
    g[key] = rec
    _guard_save(g)
    return False


def _store():
    data = _read(USERS_FILE, {"next_seq": 1, "users": []})
    data.setdefault("next_seq", 1)
    data.setdefault("users", [])
    if not any((u.get("name") or "").lower() == ADMIN_NAME.lower() for u in data["users"]):
        data["users"].append({
            "id": "u_admin",
            "name": ADMIN_NAME,
            "pass": hash_password(ADMIN_PASS),
            "role": "admin",
            "themes_unlocked": True,
            "aura_unlocked": True,
            "theme": "默认",
            "token": "",
            "tokens": [],
            "created": time.strftime("%Y-%m-%d %H:%M:%S"),
            "builtin": True,
        })
    # 老数据迁移：管理员一定带流光权限
    for u in data["users"]:
        if u.get("role") == "admin" and not u.get("aura_unlocked"):
            u["aura_unlocked"] = True
        # 一个账号可以有多个有效令牌（电脑一个、手机一个、本机切号各算一个），
        # 老数据里只有单个 token，这里补成列表，不动原来的值
        if not isinstance(u.get("tokens"), list):
            u["tokens"] = [u["token"]] if u.get("token") else []
    return data


def _save(data):
    _write(USERS_FILE, data)
