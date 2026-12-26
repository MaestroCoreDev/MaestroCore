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

# 管理员密码不写死在代码里：优先读环境变量；没配就随机生成，
# 只在“第一次真正创建管理员”那一刻打印。以前每次启动都打印一个新随机密码，
# 可库里管理员早就是旧密码了，日志上那串压根登不进去，纯粹误导人。
_ADMIN_PASS_ENV = (os.environ.get("MC_ADMIN_PASS") or "").strip()
ADMIN_PASS_FROM_ENV = bool(_ADMIN_PASS_ENV)
ADMIN_PASS = _ADMIN_PASS_ENV or secrets.token_urlsafe(12)
# 环境变量和库里管理员密码不一致时认谁：默认认库（网页里刚改的密码不能被重启悄悄顶掉），
# 想强制按环境变量重置就设 MC_ADMIN_PASS_FORCE=1。
ADMIN_PASS_FORCE = (os.environ.get("MC_ADMIN_PASS_FORCE") or "").strip().lower() in ("1", "true", "yes", "on")

# Bug 猎人专属码：只此一个，一次性（绑定第一个使用者）。
# 不给默认值：没配就是关着的。码只从环境变量 MC_BUG_HUNTER_CODE 读，
# 源码和注释里都不留真值——以前写死在代码里，公开仓库谁先看到谁就能抢用。
BUG_HUNTER_CODE = (os.environ.get("MC_BUG_HUNTER_CODE") or "").strip().upper()
BUG_FILE = VAR_DIR / "bug_hunter.json"
ITER = 120000

# R-02：认证会话单独存，只存 sha256 哈希，明文令牌不再落盘。
# 注意 var/sessions.json 已经被「历史归属」(_sess_folders) 占用，认证会话另起名。
SESSIONS_FILE = VAR_DIR / "auth_sessions.json"
SESSION_ABS_SECONDS = 30 * 24 * 3600    # 绝对寿命 30 天，到点必须重登
SESSION_IDLE_SECONDS = 7 * 24 * 3600    # 连续 7 天没用过也过期
SESSION_TOUCH_EVERY = 300               # last_seen 写盘节流：同一枚最多 5 分钟写一次
SESSION_MAX_PER_USER = 200              # 一个账号最多留这么多设备会话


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
    """返回还要等多少秒（0 表示没锁）。"""
    with _LOCK:
        return _guard_wait_locked(keys)


def _guard_wait_locked(keys):
    now = int(time.time())
    g = _guard()
    wait = 0
    for k in keys:
        rec = g.get(k) or {}
        if rec.get("locked_until", 0) > now:
            wait = max(wait, int(rec["locked_until"]) - now)
    return wait


def guard_fail(keys, max_fails=MAX_FAILS, lock=LOCK_SECONDS):
    # 读-改-写整段在锁里：以前并发失败请求各自读到旧的 fails 再写回，
    # 等于把「5 次锁定」放大成好多次尝试机会
    with _LOCK:
        _guard_fail_locked(keys, max_fails, lock)


def _guard_fail_locked(keys, max_fails=MAX_FAILS, lock=LOCK_SECONDS):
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
    with _LOCK:
        return _guard_left_locked(keys)


def _guard_left_locked(keys):
    now = int(time.time())
    g = _guard()
    left = MAX_FAILS
    for k in keys:
        rec = g.get(k) or {}
        if rec.get("first") and now - int(rec["first"]) <= FAIL_WINDOW:
            left = min(left, MAX_FAILS - int(rec.get("fails", 0)))
    return max(0, left)


def guard_clear(keys):
    with _LOCK:
        _guard_clear_locked(keys)


def _guard_clear_locked(keys):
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
        if not ADMIN_PASS_FROM_ENV:
            print("[MaestroCore] 首次创建管理员，初始化密码（只显示这一次，登录后请立刻改）：" + ADMIN_PASS,
                  file=sys.stderr)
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


# ---------------------------------------------------------------- 工具
def find(username=None):
    low = (username or "").strip().lower()
    if not low:
        return None
    for u in _store()["users"]:
        if (u.get("name") or "").lower() == low:
            return u
    return None


def is_admin(user):
    return bool(user) and (user.get("role") or "user") == "admin"


def is_unlocked(user):
    """能不能看见/使用隐藏主题：管理员或拿兑换码解锁过的人。"""
    return is_admin(user) or bool(user and user.get("themes_unlocked"))


def is_aura(user):
    """最高级「流光溢彩」：管理员，或拿到过 Bug 猎人码的那个人。"""
    return is_admin(user) or bool(user and user.get("aura_unlocked"))


# ---------------------------------------------------------------- 管理员：用户管理
# 只加函数，不改原有登录/令牌逻辑，别的地方一行没动
def is_banned(user):
    return bool(user) and bool(user.get("banned"))


def list_users():
    """管理员面板用：不给密码、不给令牌，只给面板需要的字段。"""
    out = []
    for u in _store()["users"]:
        out.append({
            "id": u.get("id"),
            "name": u.get("name"),
            "role": u.get("role") or "user",
            "admin": is_admin(u),
            "banned": is_banned(u),
            "created": u.get("created") or "",
            "last_login": u.get("last_login") or "",
            "builtin": bool(u.get("builtin")),
        })
    out.sort(key=lambda r: (r.get("created") or ""), reverse=True)
    return out


def set_banned(user_id, banned):
    """封禁/解封某个账号。管理员账号永远不许封（这里是最后一道保险）。"""
    uid = (user_id or "").strip()
    if not uid:
        return {"ok": False, "msg": "缺少账号 id"}
    with _LOCK:
        data = _store()
        target = None
        for u in data["users"]:
            if u.get("id") == uid:
                target = u
                break
        if target is None:
            return {"ok": False, "msg": "没有这个账号"}
        if is_admin(target):
            return {"ok": False, "msg": "管理员账号不能封禁"}
        target["banned"] = bool(banned)
        target["banned_at"] = time.strftime("%Y-%m-%d %H:%M:%S") if banned else ""
        _save(data)
        return {"ok": True, "id": uid, "banned": bool(banned),
                "name": target.get("name") or ""}


def delete_user(user_id, password, ip=""):
    """账号注销：本人登录着、再输对自己的密码才执行，删完不可恢复。
    管理员账号和内置账号永远不许注销（这里是最后一道保险）。
    动作本身由调用方写进审计日志（只留时间、账号名、来源 IP），
    这样报告里“账号删除后登录与处置记录继续留存”就是真的。"""
    uid = (user_id or "").strip()
    if not uid:
        return {"ok": False, "msg": "缺少账号 id"}
    with _LOCK:
        data = _store()
        idx = -1
        for i, u in enumerate(data["users"]):
            if u.get("id") == uid:
                idx = i
                break
        if idx < 0:
            return {"ok": False, "msg": "没有这个账号"}
        target = data["users"][idx]
        if is_admin(target):
            return {"ok": False, "msg": "管理员账号不能注销"}
        if target.get("builtin"):
            return {"ok": False, "msg": "内置账号不能注销"}
        if not check_password(password or "", target.get("pass") or ""):
            return {"ok": False, "msg": "密码不对"}
        name = target.get("name") or ""
        data["users"].pop(idx)
        _drop_sessions_locked(uid)                # 账号没了，会话也不能留
        _save(data)
        return {"ok": True, "id": uid, "name": name, "msg": "账号已注销"}


def push_notice(user_id, text):
    """给某个账号留一条待展示的提示（管理员巡查时用）。
    只存一条，后来的覆盖前一条——巡查不该给人刷一屏消息。"""
    uid = (user_id or "").strip()
    if not uid:
        return False
    with _LOCK:
        data = _store()
        for u in data["users"]:
            if u.get("id") == uid:
                u["notice"] = {"text": str(text or ""),
                               "at": time.strftime("%Y-%m-%d %H:%M:%S")}
                _save(data)
                return True
    return False


def take_notice(user):
    """取走自己的那条提示：给一次就清掉，别每次刷新都弹。"""
    if not user:
        return None
    uid = user.get("id")
    if not uid:
        return None
    with _LOCK:
        data = _store()
        for u in data["users"]:
            if u.get("id") == uid:
                n = u.pop("notice", None)
                if n:
                    _save(data)
                return n
    return None


def valid_tokens(user):
    """这个账号现在还认的**老式明文**令牌：列表里的都算，老字段 token 也算（兜底）。
    新令牌一律走 auth_sessions.json 的哈希，不再进这里。"""
    ts = user.get("tokens")
    if not isinstance(ts, list):
        ts = []
    out = [t for t in ts if t]
    if user.get("token") and user["token"] not in out:
        out.append(user["token"])
    return out


def _tok_hash(tok):
    return hashlib.sha256((tok or "").encode("utf-8")).hexdigest()


def _sessions():
    return _read(SESSIONS_FILE, {})


def _sessions_save(data):
    _write(SESSIONS_FILE, data)


def _drop_sessions_locked(uid, keep_hash=None):
    """清掉某账号的全部认证会话（可保留当前设备那一枚）。返回清掉的数量。
    调用方必须已持有 _LOCK。"""
    sess = _sessions()
    gone = [h for h, r in sess.items()
            if r.get("uid") == uid and h != keep_hash]
    for h in gone:
        sess.pop(h, None)
    if gone:
        _sessions_save(sess)
    return len(gone)


def issue_token(user):
    """发一个新令牌：只把 sha256 哈希写进 auth_sessions.json，明文不再进 users.json。
    老的明文令牌仍留在 users.json 里，verify_token 第一次认出来时迁移成哈希并删掉明文
    （兼容阶段：新旧都认，谁都不用被迫重登）。
    一个账号最多留 200 枚会话，超了淘汰最旧的；多端同时在线互不挤掉。"""
    tok = secrets.token_hex(24)
    now = int(time.time())
    with _LOCK:
        sess = _sessions()
        uid = user.get("id")
        # 顺手清掉已过期的，免得文件无限膨胀
        sess = {h: r for h, r in sess.items()
                if int(r.get("expires_at", 0)) > now
                and now - int(r.get("last_seen", 0)) <= SESSION_IDLE_SECONDS}
        mine = sorted(((h, r) for h, r in sess.items() if r.get("uid") == uid),
                      key=lambda kv: int(kv[1].get("created_at", 0)))
        for h, _ in mine[:max(0, len(mine) - (SESSION_MAX_PER_USER - 1))]:
            sess.pop(h, None)
        sess[_tok_hash(tok)] = {"uid": uid, "created_at": now, "last_seen": now,
                                "expires_at": now + SESSION_ABS_SECONDS}
        _sessions_save(sess)
    return tok


def change_password(user_id, old, new):
    """改密码：先验原密码，成功后清掉这个账号的所有旧令牌，只发一枚新的给自己用。

    以前根本没有改密入口，管理员那句「登录后请立刻改」是空承诺。
    """
    pwd_old = old or ""
    pwd_new = new or ""
    if len(pwd_new) < 6:
        return {"ok": False, "msg": "新密码至少 6 位"}
    if len(pwd_new) > 60:
        return {"ok": False, "msg": "新密码太长了，60 位以内"}
    if pwd_new == pwd_old:
        return {"ok": False, "msg": "新密码和原密码一样，换一个"}
    with _LOCK:
        data = _store()
        target = None
        for u in data["users"]:
            if u.get("id") == (user_id or "").strip():
                target = u
                break
        if target is None:
            return {"ok": False, "msg": "账号不存在"}
        if not check_password(pwd_old, target.get("pass") or ""):
            return {"ok": False, "msg": "原密码不对"}
        target["pass"] = hash_password(pwd_new)
        target["tokens"] = []
        target["token"] = ""
        _drop_sessions_locked(target.get("id"))   # 改密 = 全部旧会话作废
        tok = issue_token(target)
        _save(data)
        return {"ok": True, "msg": "密码已更新，其它设备需要重新登录", "token": tok}


def sync_admin_password():
    """让 MC_ADMIN_PASS 和管理员密码对账，别再「环境变量改了却一直生交无效」。

    规则（避免两个方向互相打架）：
    - 没配 MC_ADMIN_PASS：沿用 users.json 里的密码，只提示一句，不打印随机密码。
    - 配了且和库里一致：什么也不做。
    - 配了但和库里不一致：默认只告警（可能是你在网页里刚改过密码），
      要按环境变量强制重置，加 MC_ADMIN_PASS_FORCE=1 重启即可。
      强制重置会清空管理员的全部令牌，逼所有设备重新登录。
    """
    with _LOCK:
        data = _store()
        target = None
        for u in data["users"]:
            if (u.get("name") or "").lower() == ADMIN_NAME.lower():
                target = u
                break
    if target is None:
        return False
    if not ADMIN_PASS_FROM_ENV:
        print("[MaestroCore] 未配置 MC_ADMIN_PASS：沿用 users.json 里现有的管理员密码；"
              "要重置就设置该环境变量后重启。", file=sys.stderr)
        return False
    if check_password(ADMIN_PASS, target.get("pass") or ""):
        return False
    if not ADMIN_PASS_FORCE:
        print("[MaestroCore] 警告：MC_ADMIN_PASS 与库里的管理员密码不一致。"
              "（可能你在网页里改过密码。）本次沿用库里的密码；"
              "确实要按环境变量重置，请加 MC_ADMIN_PASS_FORCE=1 再重启。", file=sys.stderr)
        return False
    with _LOCK:
        data = _store()
        for u in data["users"]:
            if u.get("id") == target.get("id"):
                u["pass"] = hash_password(ADMIN_PASS)
                u["tokens"] = []
                u["token"] = ""
                _drop_sessions_locked(u.get("id"))   # 强制重置同样清掉全部会话
                break
        _save(data)
    print("[MaestroCore] 已按 MC_ADMIN_PASS 强制重置管理员密码，旧登录令牌全部失效。", file=sys.stderr)
    return True


def login_as(user_id):
    """管理员「一键进入某人账户」：给目标账号发一枚新令牌交回给管理员用。
    这不是偷密码——密码哈希谁都拿不到，也不改他的密码、不动他已有令牌，
    只是多一枚“管理员巡查用的”令牌，退出时注销这一枚就行。"""
    uid = (user_id or "").strip()
    if not uid:
        return {"ok": False, "msg": "缺少账号 id"}
    with _LOCK:
        data = _store()
        target = None
        for u in data["users"]:
            if u.get("id") == uid:
                target = u
                break
        if target is None:
            return {"ok": False, "msg": "没有这个账号"}
        if is_banned(target):
            return {"ok": False, "msg": "这个账号已被封禁，先解封再进"}
        tok = issue_token(target)
        target["impersonated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
        _save(data)
        return {
            "ok": True,
            "token": tok,
            "id": target.get("id"),
            "name": target.get("name") or "",
            "admin": is_admin(target),
            "theme": target.get("theme") or "默认",
        }


def _public(user, token=None):
    return {
        "ok": True,
        "id": user.get("id"),
        "name": user.get("name"),
        "role": user.get("role") or "user",
        "admin": is_admin(user),
        "unlocked": is_unlocked(user),
        "aura": is_aura(user),
        "theme": user.get("theme") or "默认",
        "created": user.get("created"),
        "token": token if token else (user.get("token") or ""),
    }


# ---------------------------------------------------------------- 注册 / 登录
def register(username, password, ip=""):
    name = (username or "").strip()
    if not NAME_RE.match(name):
        return {"ok": False, "msg": "用户名 2–20 个字符，只能用中英文、数字、下划线、横杠"}
    pwd = password or ""
    if len(pwd) < 6:
        return {"ok": False, "msg": "密码至少 6 位"}
    if len(pwd) > 60:
        return {"ok": False, "msg": "密码太长了，60 位以内"}
    with _LOCK:
        if ip and reg_limit_hit(ip):
            return {"ok": False, "msg": "注册太频繁了，过一会儿再试"}

        data = _store()
        if any((u.get("name") or "").lower() == name.lower() for u in data["users"]):
            return {"ok": False, "msg": "该账号已被使用"}

        user = {
            "id": "u" + secrets.token_hex(4),
            "name": name,
            "pass": hash_password(pwd),
            "role": "user",
            "themes_unlocked": False,
            "theme": "默认",
            "token": "",
            "tokens": [],
            "created": time.strftime("%Y-%m-%d %H:%M:%S"),
        }
        data["users"].append(user)
        tok = issue_token(user)
        seq = int(data["next_seq"])
        data["next_seq"] = seq + 1
        _save(data)
        out = _public(user, tok)
        out["first_login"] = True
        return out


def login(username, password, ip=""):
    """登录：用户名和密码必须严格配对，错一个都进不去。
    - 不告诉对方“是名字错还是密码错”，统一一句“用户名或密码错误”，
      这样坏人没法靠试名字来摸底（这是防爆破的关键）
    - 同一个用户名 / 同一个 IP 连续失败 5 次 → 锁 10 分钟
    - 名字不存在时也照样算一遍哈希，响应时间一致，防时序探测
    """
    name = (username or "").strip()
    if not name:
        return {"ok": False, "msg": "先填用户名"}
    keys = ["u:" + name.lower()] + (["ip:" + ip] if ip else [])
    # 查锁定 → 验密码 → 记失败/清锁定 整段都在同一把锁里。
    # 以前这三步各自加锁，并发请求能一起通过「没被锁」的检查，再各自去试密码，
    # 等于把「5 次锁定」放大成一批。PBKDF2 在锁内会串行化登录，登录本来就少，不心疼。
    with _LOCK:
        wait = _guard_wait_locked(keys)
        if wait > 0:
            return {"ok": False, "msg": f"尝试次数太多，{wait} 秒后再来", "wait": wait, "locked": True}

        data = _store()
        target = None
        for u in data["users"]:
            if (u.get("name") or "").lower() == name.lower():
                target = u
                break
        stored = target.get("pass") if target else DUMMY_HASH
        matched = check_password(password, stored)
        if not matched:
            # 账号维度锁得严（5 次 / 锁 10 分钟）；IP 维度只做软节流（30 次 / 歇 60 秒），
            # 免得同一台机器、同一个 Wi-Fi 下的人被连坐
            _guard_fail_locked(["u:" + name.lower()])
            if ip:
                _guard_fail_locked(["ip:" + ip], max_fails=IP_MAX_FAILS, lock=60)
            return {"ok": False, "msg": "用户名或密码错误", "fails_left": _guard_left_locked(keys)}
        if not target:
            # 理论上不会走到（哈希都通过了说明恒等），保险起见再判一次
            _guard_fail_locked(keys)
            return {"ok": False, "msg": "用户名或密码错误"}

        _guard_clear_locked(keys)
        # 密码对了但账号被管理员封了：不发令牌，直接挡回去
        if is_banned(target):
            return {"ok": False, "msg": "您的账号已被管理员封禁",
                    "banned": True, "http": 403}
        tok = issue_token(target)          # 发新令牌，老的继续有效（多端同时在线）
        target["last_login"] = time.strftime("%Y-%m-%d %H:%M:%S")
        _save(data)
        return _public(target, tok)


def verify_token(token):
    token = (token or "").strip()
    if len(token) < 20:
        return None
    h = _tok_hash(token)
    now = int(time.time())
    with _LOCK:
        sess = _sessions()
        rec = sess.get(h)
        if rec is not None:
            # 绝对过期 / 闲置过期，到点就撤，拿到旧令牌也进不来
            if now > int(rec.get("expires_at", 0)) or now - int(rec.get("last_seen", 0)) > SESSION_IDLE_SECONDS:
                sess.pop(h, None)
                _sessions_save(sess)
                return None
            data = _store()
            user = next((u for u in data["users"] if u.get("id") == rec.get("uid")), None)
            if user is None:                      # 账号已注销，会话跟着作废
                sess.pop(h, None)
                _sessions_save(sess)
                return None
            if now - int(rec.get("last_seen", 0)) >= SESSION_TOUCH_EVERY:
                rec["last_seen"] = now            # 节流：5 分钟内不重复写盘
                _sessions_save(sess)
            return user
        # 兼容阶段：老明文令牌还在 users.json 里，第一次命中就迁移成哈希会话并删掉明文
        data = _store()
        for u in data["users"]:
            ts = valid_tokens(u)
            if token in ts:
                u["tokens"] = [t for t in ts if t != token]
                if u.get("token") == token:
                    u["token"] = ""
                sess[h] = {"uid": u.get("id"), "created_at": now, "last_seen": now,
                           "expires_at": now + SESSION_ABS_SECONDS}
                _save(data)
                _sessions_save(sess)
                return u
        return None


def logout(token):
    """只注销这一枚令牌，别的设备/别的账号一点不受影响。"""
    token = (token or "").strip()
    hit = False
    legacy = False
    with _LOCK:
        sess = _sessions()
        h = _tok_hash(token)
        if h in sess:
            sess.pop(h, None)
            _sessions_save(sess)
            hit = True
        data = _store()
        for u in data["users"]:
            ts = valid_tokens(u)
            if token in ts:
                ts = [t for t in ts if t != token]
                u["tokens"] = ts
                if u.get("token") == token:
                    u["token"] = ts[-1] if ts else ""
                hit = True
                legacy = True
        if legacy:
            _save(data)
    return hit


def logout_all(user_id):
    """退出全部设备：清掉这个账号的所有认证会话 + 老明文令牌。
    调用后所有设备（含当前这台）都要重新登录。"""
    uid = (user_id or "").strip()
    if not uid:
        return {"ok": False, "msg": "缺少账号 id"}
    with _LOCK:
        n = _drop_sessions_locked(uid)
        data = _store()
        for u in data["users"]:
            if u.get("id") == uid:
                n += len(valid_tokens(u))
                u["tokens"] = []
                u["token"] = ""
                _save(data)
                break
    return {"ok": True, "revoked": n, "msg": "已退出全部设备，请重新登录"}


# ---------------------------------------------------------------- 主题相关（按账号存）
def set_theme(user_id, theme):
    theme = _norm_theme(theme)
    data = _store()
    for u in data["users"]:
        if u.get("id") == user_id:
            u["theme"] = theme or "默认"
            _save(data)
            return True
    return False


def unlock_aura(user_id):
    """Bug 猎人码：一次性。已经被别人用过就拒；本人重复用不算重复消费。
    返回 (是否成功, 提示语)。"""
    with _LOCK:
        used = _read(BUG_FILE, {})
        used_by = used.get("used_by")
        if used_by and used_by != user_id:
            return False, "这个 Bug 猎人码已经被用过了"
        data = _store()
        for u in data["users"]:
            if u.get("id") == user_id:
                u["aura_unlocked"] = True
                _save(data)
                _write(BUG_FILE, {"used_by": user_id,
                                  "used_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                                  "user": u.get("name")})
                return True, "Bug 猎人码有效，流光溢彩已解锁"
        return False, "账号不存在"


def unlock_themes(user_id):
    """老的“一码全解锁”：现在只当过渡，实际只给兑换码那套（极光）。"""
    return unlock_redeem_theme(user_id)


# 兑换码能换到的那一套；改这里就换主题（palette / aurora.css 里叫极光）
REDEEM_THEME = "极光"

# 改过名的主题：老账号的 users.json 里可能还留着旧名字，读出来统一换成新的
THEME_ALIAS = {"金色传说": "鎏金"}


def _norm_theme(name):
    name = (name or "").strip()
    return THEME_ALIAS.get(name, name)


def unlock_redeem_theme(user_id, theme=REDEEM_THEME):
    """一个爱发电兑换码只解锁这一套，其余主题得靠彩蛋。"""
    data = _store()
    for u in data["users"]:
        if u.get("id") == user_id:
            u["themes_unlocked"] = True          # 兼容旧逻辑，但只代表“兑换过”
            u["redeem_theme"] = theme
            _save(data)
            return u
    return None


def theme_rights(user):
    """这个账号手上到底有哪几套主题：
    - 兑换码给的（redeem_theme）
    - 彩蛋解锁的（egg_themes 列表）
    - 最高级流光（aura_unlocked）
    """
    if not user:
        return {"redeem": "", "eggs": [], "aura": False}
    return {
        "redeem": user.get("redeem_theme") or ("极光" if user.get("themes_unlocked") else ""),
        "eggs": [_norm_theme(x) for x in (user.get("egg_themes") or [])],
        "aura": bool(user.get("aura_unlocked")),
    }


def unlock_egg_theme(user_id, theme):
    theme = _norm_theme(theme)
    data = _store()
    for u in data["users"]:
        if u.get("id") == user_id:
            eggs = list(u.get("egg_themes") or [])
            if theme not in eggs:
                eggs.append(theme)
            u["egg_themes"] = eggs
            _save(data)
            return u
    return None


def egg_event(user_id, event, extra=None):
    """彩蛋事件：一次性事件直接解锁主题，计数型事件记进度。返回新解锁的主题名列表。"""
    try:
        import eggs as egg_mod
    except Exception:  # noqa: BLE001
        return []
    data = _store()
    for u in data["users"]:
        if u.get("id") != user_id:
            continue
        unlocked = []
        direct = egg_mod.theme_of_event(event)
        if direct:
            cur = list(u.get("egg_themes") or [])
            if direct not in cur:
                cur.append(direct)
                u["egg_themes"] = cur
                unlocked.append(direct)
        else:
            progress = dict(u.get("egg_progress") or {})
            progress, more = egg_mod.check(event, progress, extra or {})
            u["egg_progress"] = progress
            if more:
                cur = list(u.get("egg_themes") or [])
                for t in more:
                    if t not in cur:
                        cur.append(t)
                u["egg_themes"] = cur
                unlocked.extend(more)
        if unlocked:
            _save(data)
        return unlocked
    return []



def admin_account():
    """给启动打印用：让用户知道管理员账号长什么样（密码不打印，自己知道就好）"""
    user = find(ADMIN_NAME)
    return {"name": ADMIN_NAME, "exists": bool(user)}
