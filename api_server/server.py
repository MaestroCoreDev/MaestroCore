"""MaestroCore 本地网页服务（零依赖，只用 Python 标准库）

为什么不用 Flask：这台机器没装，而且机房/断网环境 pip 也拉不动。
标准库的 ThreadingHTTPServer 完全够用，一个文件就能跑。

启动：
    py api_server\\server.py            # 默认 http://127.0.0.1:8765/
    py api_server\\server.py --port 9000 --no-browser

接口：
    GET  /api/latest              最新一次结果（结果页/节拍器用）
    GET  /api/history             历史记录清单（history/index.json）
    GET  /api/result/<编号>        指定编号的完整结果
    GET  /api/theme               当前主题名 + 是否已解锁
    POST /api/redeem              兑换码 {"code": "...", "theme": "青暮"}
    POST /api/analyze             上传谱面跑流水线 {"images": [绝对路径...], "instrument": "", "tempo": "", "provider": "doubao"}
    GET  /api/job/<id>            查任务进度（log / done / error / result）
    GET  /theme.css               theme_module/theme.css（所有页面共用）

静态页面：frontend_module/ 下的 html/js/css
"""

import base64
import hmac
import io
import json
import os
import pathlib
import re
import secrets
import socket
import sys
import threading
import time
import traceback
import uuid
import webbrowser
import subprocess
from contextlib import redirect_stdout
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

sys.dont_write_bytecode = True

ROOT = pathlib.Path(__file__).resolve().parent.parent
FRONTEND = ROOT / "frontend_module"
AI_DIR = ROOT / "ai_module"
THEME_DIR = ROOT / "theme_module"
HISTORY_DIR = ROOT / "history"

for p in (str(AI_DIR), str(THEME_DIR), str(ROOT / "main_app")):
    if p not in sys.path:
        sys.path.insert(0, p)

import accounts  # 同目录 api_server/accounts.py（账号、验证码、管理员）

DEFAULT_PORT = 8765

MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".musicxml": "application/xml; charset=utf-8",
}

# 后台任务表：job_id -> {"status","log","error","result"}
_jobs = {}
_jobs_lock = threading.Lock()

# 同一时间只跑一条流水线：homr 会 chdir 到自己的目录，两条并行必然互相踩
_pipeline_lock = threading.Lock()
_running_job = {"id": None}
# 删历史 = 删目录 + 重排编号 + 重写 index.json，别和另一条删除撞在一起
_history_lock = threading.Lock()


class _JobLog(io.TextIOBase):
    """把流水线的 print 实时喂给 /api/job，页面才能看到「第 1/2 页」「已识别 40%」。"""

    def __init__(self, job_id, interval=0.6):
        self.job_id = job_id
        self.buf = io.StringIO()
        self.interval = interval
        self._last = 0.0

    def write(self, s):
        self.buf.write(s)
        now = time.time()
        if now - self._last >= self.interval:
            self._last = now
            self.flush()
        return len(s)

    def flush(self):
        with _jobs_lock:
            job = _jobs.get(self.job_id)
            if job is not None:
                job["log"] = self.buf.getvalue()

    def text(self):
        return self.buf.getvalue()



# ---------------------------------------------------------------- 数据读取
def _stamp():
    from datetime import datetime
    return datetime.now().strftime("%Y%m%d_%H%M%S")


def _prune_uploads(keep_days=3):
    """手机拍照上传的原图只用于这一次识别，三天前的删掉。
    以前从来不清，temp_debug/uploads 会一路涨到几个 G。"""
    import shutil
    import time as _time
    base = ROOT / "temp_debug" / "uploads"
    if not base.exists():
        return
    cutoff = _time.time() - keep_days * 86400
    try:
        for child in base.rglob("*"):
            if not child.is_dir():
                continue
            try:
                if child.stat().st_mtime >= cutoff:
                    continue
                # 只删空目录或者只含图片/时间戳的叶子目录，避免误伤别的调试资料
                if any(p.is_dir() for p in child.iterdir()):
                    continue
                shutil.rmtree(child, ignore_errors=True)
            except OSError:
                continue
    except OSError:
        pass


def _meta():
    """版本号：frontend_module/VERSION 是唯一真值，构建时间是 VERSION 文件的修改时间。"""
    vfile = FRONTEND / "VERSION"
    version = "0.0.0"
    built = ""
    try:
        version = vfile.read_text(encoding="utf-8").strip() or version
        from datetime import datetime
        built = datetime.fromtimestamp(vfile.stat().st_mtime).strftime("%Y-%m-%d %H:%M")
    except OSError:
        pass
    return {"version": version, "built": built, "channel": "server"}


# ---------------------------------------------------------------- 用量与限额
# 部署到服务器之后，Key 只在服务端存在，用户看不到；
# 但得防着有人写脚本刷，所以按“人 + 天”计数，超了直接拒。
# 数据目录：默认项目里的 var/；跑测试时用 MC_DATA_DIR 指到临时目录，别碰正式数据
VAR_DIR = pathlib.Path(os.environ.get("MC_DATA_DIR") or (ROOT / "var"))

USAGE_FILE = VAR_DIR / "usage.json"
_usage_lock = threading.Lock()
DAILY_LIMIT = int(os.environ.get("MC_DAILY_LIMIT", "10"))

# 访问口令：文件存在就启用（一行口令），不存在就完全放开（本机玩的时候不用管）
ACCESS_FILE = pathlib.Path(__file__).resolve().parent / "access_key.txt"
COOKIE_NAME = "mc_key"
COOKIE_MAX_AGE = 60 * 60 * 24 * 90  # 90 天，手机上开一次就记住


def _access_key():
    try:
        return ACCESS_FILE.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


# ---------------------------------------------------------------- 会话隔离
# 每个人（每个浏览器）一个 session_id，前端存在 localStorage 里、每次请求带上。
# 图片落在 uploads/<sid>/ 下，结果落在 results/<sid>.json，历史只给本会话的记录。
SESSIONS_FILE = VAR_DIR / "sessions.json"
RESULTS_DIR = ROOT / "results"
_sessions_lock = threading.Lock()
SID_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$")


def _sid(handler):
    """取会话 ID：优先请求头 X-MC-Session，其次 ?sid=；不合法一律当没有。"""
    raw = (handler.headers.get("X-MC-Session") or "").strip()
    if not raw:
        raw = ((parse_qs(urlparse(handler.path).query).get("sid") or [""])[0] or "").strip()
    return raw if SID_RE.match(raw) else ""


def _token(handler):
    """登录令牌：优先请求头 X-MC-Auth，其次 cookie mc_auth。"""
    raw = (handler.headers.get("X-MC-Auth") or "").strip()
    if raw:
        return raw
    ck = SimpleCookie()
    try:
        ck.load(handler.headers.get("Cookie") or "")
    except Exception:  # noqa: BLE001
        return ""
    morsel = ck.get("mc_auth")
    return (morsel.value or "").strip() if morsel else ""


def _account(handler):
    """当前登录账号；没登录返回 None。"""
    try:
        pass  # accounts 已在模块顶部导入
        return accounts.verify_token(_token(handler))
    except Exception:  # noqa: BLE001
        return None


def _owner(handler):
    """数据归属人：登录了就是账号，没登录就是这台浏览器的 session。
    历史、结果、上传目录、任务归属都按这个分，谁也不会串到谁那儿。"""
    user = _account(handler)
    if user:
        return "acct_" + str(user.get("id") or "")
    sid = _sid(handler)
    return ("s_" + sid) if sid else ""


def _sessions_read():
    data = _load_json(SESSIONS_FILE, {})
    return data if isinstance(data, dict) else {}


def _sessions_write(data):
    SESSIONS_FILE.parent.mkdir(parents=True, exist_ok=True)
    SESSIONS_FILE.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")


def _sess_folders(sid):
    if not sid:
        return set()
    return set(_sessions_read().get(sid) or [])


def _sess_claim(sid, folders):
    """把某次跑出来的历史文件夹记到该会话名下。"""
    if not sid or not folders:
        return
    with _sessions_lock:
        data = _sessions_read()
        cur = set(data.get(sid) or [])
        cur.update(folders)
        data[sid] = sorted(cur)
        _sessions_write(data)


def _claim_legacy(owner, records):
    """升级前的老历史不属于任何人。**第一个注册的账号**把它收走（"我的号"那种），
    没登录的匿名会话不参与认领，免得随便谁来打开一次就把你的历史顶走。"""
    if not owner or not owner.startswith("acct_"):
        return set()
    with _sessions_lock:
        data = _sessions_read()
        claimed = set()
        for key, val in data.items():
            if key.startswith("_"):
                continue
            claimed.update(val or [])
        if claimed or data.get("_legacy_done"):
            return set()
        folders = [r.get("folder") for r in records if r.get("folder")]
        data[owner] = sorted(set(folders))
        data["_legacy_done"] = True
        _sessions_write(data)
        return set(folders)


def _session_results_file(owner):
    return RESULTS_DIR / f"{owner}.json"


def _sess_apply_rename(mapping, removed):
    """历史重新编号后，把每个会话名下的文件夹名一起换掉，
    否则列表会按旧名字过滤，记录看起来「凭空消失」。"""
    if not mapping and not removed:
        return
    with _sessions_lock:
        data = _sessions_read()
        changed = False
        for key, val in data.items():
            if key.startswith("_"):
                continue
            old = list(val or [])
            new = [mapping.get(f, f) for f in old if f != removed]
            if new != old:
                data[key] = sorted(new)
                changed = True
        if changed:
            _sessions_write(data)


def _refresh_owner_snapshot(owner):
    """删/改编号之后，首页「直接开练」读的那份快照也要跟着指到最新一条。"""
    if not owner:
        return
    path = _session_results_file(owner)
    owned = _sess_folders(owner)
    records = [r for r in _index_records() if (r.get("folder") or "") in owned]
    if not records:
        try:
            path.unlink()
        except OSError:
            pass
        return
    newest = max(records, key=lambda r: r.get("index", 0))
    payload = _load_json(HISTORY_DIR / newest.get("folder", "") / "ai_result.json")
    if not payload:
        return
    payload.setdefault("meta", newest)
    try:
        RESULTS_DIR.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    except OSError:
        pass


def accounts_token_cookie(token):
    return (f"mc_auth={token}; Path=/; Max-Age={60*60*24*120}; "
            "HttpOnly; SameSite=Lax")


def _ensure_access_key(wanted=None):
    """没有口令文件就生成一个，返回当前口令（空串表示服务是公开的）。"""
    key = _access_key()
    if key or wanted is False:
        return key
    key = wanted or ("mc-" + secrets.token_hex(4))
    ACCESS_FILE.parent.mkdir(parents=True, exist_ok=True)
    ACCESS_FILE.write_text(key + "\n", encoding="utf-8")
    return key


def _today():
    from datetime import datetime
    return datetime.now().strftime("%Y-%m-%d")


def _user_key(handler):
    sid = _sid(handler)
    if sid:
        return "s_" + sid
    uid = (handler.headers.get("X-MC-User") or "").strip()[:64]
    if uid:
        return "u_" + uid
    return "ip_" + (handler.client_address[0] if handler.client_address else "?")


def _ip_key(handler):
    return "ip_" + (handler.client_address[0] if handler.client_address else "?")


def _usage_read():
    try:
        data = json.loads(USAGE_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _usage_write(data):
    USAGE_FILE.parent.mkdir(parents=True, exist_ok=True)
    USAGE_FILE.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")


def _quota_check(user_key):
    """返回 (已用次数, 剩余次数)"""
    with _usage_lock:
        data = _usage_read()
        day = data.get(_today()) or {}
        rec = day.get(user_key) or {}
        used = int(rec.get("count") or 0)
        return used, max(0, DAILY_LIMIT - used)


def _quota_add(user_key, tokens):
    with _usage_lock:
        data = _usage_read()
        day = data.setdefault(_today(), {})
        rec = day.setdefault(user_key, {"count": 0, "tokens": 0})
        rec["count"] = int(rec.get("count") or 0) + 1
        rec["tokens"] = int(rec.get("tokens") or 0) + int(tokens or 0)
        # 只留最近 60 天，别让文件无限长
        for old in sorted(data.keys())[:-60]:
            data.pop(old, None)
        _usage_write(data)


def _load_json(path, default=None):
    try:
        return json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return default


def _index_records():
    data = _load_json(HISTORY_DIR / "index.json", [])
    if isinstance(data, dict):
        data = [data]
    return [r for r in data if isinstance(r, dict)] if isinstance(data, list) else []


def _history_result(number):
    """按编号（01、02…）找那次结果。"""
    for rec in _index_records():
        if str(rec.get("index", "")).zfill(2) == str(number).zfill(2):
            folder = HISTORY_DIR / rec.get("folder", "")
            payload = _load_json(folder / "ai_result.json")
            if payload:
                payload.setdefault("meta", rec)
                return payload
    return None


def latest_payload():
    """最近一次结果：先看 history 里最新的，再看根目录兜底。"""
    records = _index_records()
    if records:
        newest = max(records, key=lambda r: r.get("index", 0))
        payload = _load_json(HISTORY_DIR / newest.get("folder", "") / "ai_result.json")
        if payload:
            payload.setdefault("meta", newest)
            return payload
    return _load_json(ROOT / "ai_result.json")


def theme_state(admin=False, user=None, aura=False):
    """主题：默认那套人人可用；隐藏的几套只有管理员 / 兑换码解锁过的账号能看见。
    主题选择按账号存（users.json 的 theme 字段），不会出现“一个人换色全站跟着变”。"""
    try:
        import redeem  # theme_module/redeem.py
        all_themes = list(redeem.THEMES.keys())
        if "默认" not in all_themes:
            all_themes = ["默认"] + all_themes
    except Exception:  # noqa: BLE001
        all_themes = ["默认"]
    unlocked = bool(admin) or bool(user and user.get("themes_unlocked"))
    aura_ok = bool(aura) or bool(admin) or bool(user and user.get("aura_unlocked"))
    if user:
        theme = user.get("theme") or "默认"
    else:
        try:
            theme = (redeem.load_state().get("theme") or "默认")
        except Exception:  # noqa: BLE001
            theme = "默认"
    if not unlocked:
        only = ["默认"]
        if aura_ok and "流光" in all_themes:
            only.append("流光")          # Bug 猎人只拿流光，不白送其它配色
        keep = theme if theme in only else "默认"
        return {"theme": keep, "unlocked": False, "admin": bool(admin),
                "aura": aura_ok, "themes": only, "hidden_count": max(0, len(all_themes) - len(only))}
    show = list(all_themes)
    if not aura_ok and "流光" in show:
        show.remove("流光")            # 普通解锁看不到、也选不到最高级主题
    if theme not in show:
        theme = "默认"
    return {"theme": theme, "unlocked": True, "aura": aura_ok,
            "admin": bool(admin), "themes": show, "hidden_count": 0}


# ---------------------------------------------------------------- 跑流水线
def _run_pipeline_job(job_id, payload, owner=""):
    log = _JobLog(job_id)
    before = {r.get("folder") for r in _index_records() if r.get("folder")}
    try:
        from run_pipeline import run_pipeline

        with redirect_stdout(log):
            result = run_pipeline(
                [os.path.abspath(p) for p in payload.get("images", [])] or None,
                tempo_spec=payload.get("tempo") or None,
                instrument=payload.get("instrument") or None,
                provider=payload.get("provider") or "doubao",
                title=payload.get("title") or None,
                role=payload.get("role") or None,
            )
        log.flush()
        if not result:
            result = latest_payload()

        # 这一单新产生的历史文件夹记到本人（账号或会话）名下，别人看不到
        after = {r.get("folder") for r in _index_records() if r.get("folder")}
        _sess_claim(owner, sorted(after - before))
        if owner and result:
            try:
                RESULTS_DIR.mkdir(parents=True, exist_ok=True)
                _session_results_file(owner).write_text(
                    json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
            except OSError as exc:
                log.write(f"\n[会话] 结果快照写失败（不影响识别）：{exc}\n")

        meta = _meta()
        log.write(f"\n[完成] 版本 {meta.get('version')}，结果已更新。\n")
        log.flush()
        with _jobs_lock:
            _jobs[job_id].update({"status": "done", "result": result, "owner": owner})
    except Exception as exc:  # noqa: BLE001
        log.write(f"\n[失败] {exc}\n")
        log.flush()
        with _jobs_lock:
            _jobs[job_id].update({
                "status": "error",
                "error": f"{exc}",
                "trace": traceback.format_exc()[-1200:],
            })
    finally:
        _running_job["id"] = None
        _pipeline_lock.release()
        # 只留最近 20 个任务，免得内存里越堆越多
        with _jobs_lock:
            for old in sorted(_jobs.keys())[:-20]:
                _jobs.pop(old, None)


# ---------------------------------------------------------------- HTTP
class Handler(BaseHTTPRequestHandler):
    server_version = "MaestroCore/1.0"

    def log_message(self, fmt, *args):  # 静默访问日志，终端只留我们自己的提示
        pass

    # ---- 小工具 ----
    def _send(self, code, body=b"", ctype="application/json; charset=utf-8", extra=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        headers = dict(extra or {})
        headers.update(getattr(self, "_resp_extra", None) or {})  # 认证通过时挂上的 Set-Cookie
        for k, v in headers.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    # ---- 访问口令 ----
    def _gate(self):
        """口令文件存在时必须认证；文件不存在时一律放行（本机自用）。"""
        want = _access_key()
        if not want:
            return True

        qs = parse_qs(urlparse(self.path).query)
        given = ((qs.get("k") or [""])[0] or "").strip()
        from_query = bool(given)
        if not given:
            raw = self.headers.get("Cookie") or ""
            ck = SimpleCookie()
            try:
                ck.load(raw)
            except Exception:  # noqa: BLE001
                ck = SimpleCookie()
            morsel = ck.get(COOKIE_NAME)
            given = (morsel.value or "").strip() if morsel else ""

        if given and hmac.compare_digest(given.encode("utf-8"), want.encode("utf-8")):
            if from_query:
                # 用 ?k= 打开过就把口令种进 cookie，后面这台设备直接开根地址就行
                self._resp_extra = {
                    "Set-Cookie": f"{COOKIE_NAME}={want}; Path=/; Max-Age={COOKIE_MAX_AGE}; "
                                  "HttpOnly; SameSite=Lax"
                }
            return True

        self._deny()
        return False

    def _deny(self):
        if self.command != "GET":
            return self._json({"error": "需要口令", "need_key": True}, 401)
        page = """<!doctype html><html lang="zh"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>需要口令 · MaestroCore</title>
<style>
 html,body{margin:0;height:100%;background:#f4f4f7;color:#23252b;
   font:15px/1.7 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
   display:flex;align-items:center;justify-content:center}
 .box{max-width:min(420px,86vw);background:#fff;border-radius:18px;padding:26px 22px;
   box-shadow:0 12px 40px rgba(30,32,44,.12)}
 h1{font-size:19px;margin:0 0 10px}
 p{margin:0 0 12px;color:#545a67}
 code{background:#f0f0f4;border-radius:6px;padding:1px 6px;font-size:13px}
 .tip{font-size:13px;color:#8b909c;margin:0}
</style>
<div class="box">
 <h1>这个站点要口令</h1>
 <p>在网址后面加 <code>?k=你的口令</code> 打开一次，这台设备就记住了，之后直接开本站就行。</p>
 <p class="tip">口令写在电脑上 <code>api_server\\access_key.txt</code> 里，服务窗口启动时也会打印。</p>
</div></html>"""
        self._send(401, page, "text/html; charset=utf-8")

    def _json(self, data, code=200):
        self._send(code, data)

    def _body_json(self):
        try:
            n = int(self.headers.get("Content-Length", "0"))
            return json.loads(self.rfile.read(n) or b"{}")
        except (ValueError, json.JSONDecodeError):
            return {}

    def _file(self, path, ctype=None):
        try:
            data = pathlib.Path(path).read_bytes()
        except OSError:
            return False
        self._send(200, data, ctype or MIME.get(path.suffix.lower(), "application/octet-stream"))
        return True

    # ---- 路由 ----
    def do_GET(self):
        if not self._gate():
            return
        route = urlparse(self.path).path
        route = unquote(route)

        if route in ("/", "/index.html"):
            return self._file(FRONTEND / "index.html")
        if route == "/theme.css":
            return self._file(THEME_DIR / "theme.css", "text/css; charset=utf-8")
        if route == "/api/theme":
            u = _account(self)
            return self._json(theme_state(admin=accounts.is_admin(u), user=u,
                                          aura=accounts.is_aura(u)))
        if route == "/api/meta":
            return self._json(_meta())
        if route == "/api/health":
            return self._json({
                "ok": True,
                "version": _meta().get("version"),
                "busy": _running_job["id"] or "",
                "jobs": len(_jobs),
            })
        if route == "/api/usage":
            uk = _user_key(self)
            used, left = _quota_check(uk)
            return self._json({"used": used, "left": left, "limit": DAILY_LIMIT, "today": _today()})
        if route == "/api/sponsors":
            data = _load_json(VAR_DIR / "sponsors.json", {"sponsors": []})
            return self._json(data or {"sponsors": []})
        if route == "/api/account/me":
            try:
                pass  # accounts 已在模块顶部导入
                user = accounts.verify_token(_token(self))
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": f"账号服务出错：{exc}"}, 500)
            if not user:
                return self._json({"ok": False, "logged_in": False})
            return self._json({
                "ok": True, "logged_in": True,
                "id": user.get("id"),
                "username": user.get("name"),
                "name": user.get("name"),
                "admin": accounts.is_admin(user),
                "unlocked": accounts.is_unlocked(user),
                "aura": accounts.is_aura(user),
                "theme": user.get("theme") or "默认",
                "role": user.get("role") or "user",
                "created": user.get("created"),
            })

        if route == "/api/latest":
            owner = _owner(self)
            if not _account(self):
                return self._json({"empty": True, "need_login": True})
            data = _load_json(_session_results_file(owner))
            return self._json(data or {"empty": True})
        if route == "/api/history":
            # 彻底隔离：没登录什么都看不到
            user = _account(self)
            if not user:
                return self._json([])
            owner = _owner(self)
            records = _index_records()
            # 老记录（升级账号系统之前的 7 条）只认领给管理员账号，别人的历史从零开始
            owned = _sess_folders(owner) or (
                _claim_legacy(owner, records) if accounts.is_admin(user) else [])
            return self._json([r for r in records if (r.get("folder") or "") in owned])
        if route.startswith("/api/result/"):
            number = route.rsplit("/", 1)[-1]
            owner = _owner(self)
            if not _account(self):
                return self._json({"error": "先登录账号"}, 401)
            payload = _history_result(number)
            if payload and owner:
                folder = ((payload.get("meta") or {}).get("folder") or "")
                if folder and folder not in _sess_folders(owner):
                    return self._json({"error": "没有这条记录"}, 404)
            return self._json(payload) if payload else self._json({"error": "没有这条记录"}, 404)
        if route.startswith("/api/job/"):
            job_id = route.rsplit("/", 1)[-1]
            with _jobs_lock:
                job = dict(_jobs.get(job_id) or {})
            if job:
                owner_of_job = job.get("owner") or ""
                req_owner = _owner(self)
                if owner_of_job and req_owner != owner_of_job:
                    return self._json({"error": "任务不存在"}, 404)
            return self._json(job) if job else self._json({"error": "任务不存在"}, 404)

        if route.startswith("/assets/"):
            return self._file(FRONTEND / route.lstrip("/"))

        # 其它 .html 直接给文件
        if route.endswith(".html"):
            target = FRONTEND / route.lstrip("/")
            if target.exists():
                return self._file(target)
        self._json({"error": "not found", "path": route}, 404)

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        route = urlparse(self.path).path

        if not self._gate():
            return

        if route == "/api/account/me":
            try:
                pass  # accounts 已在模块顶部导入
                user = accounts.verify_token(_token(self))
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": f"账号服务出错：{exc}"}, 500)
            if not user:
                return self._json({"ok": False, "logged_in": False})
            return self._json({
                "ok": True, "logged_in": True,
                "id": user.get("id"),
                "username": user.get("name"),
                "name": user.get("name"),
                "admin": accounts.is_admin(user),
                "unlocked": accounts.is_unlocked(user),
                "aura": accounts.is_aura(user),
                "theme": user.get("theme") or "默认",
                "role": user.get("role") or "user",
                "created": user.get("created"),
            })

        if route == "/api/account/register":
            payload = self._body_json()
            try:
                res = accounts.register(payload.get("username"), payload.get("password"),
                                     ip=(self.client_address or ("",))[0])
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": f"注册出错：{exc}"}, 500)
            if not res.get("ok"):
                return self._json(res, 400)
            return self._send(200, res, extra={"Set-Cookie": accounts_token_cookie(res.get("token"))})

        if route == "/api/account/login":
            payload = self._body_json()
            try:
                res = accounts.login(payload.get("username"), payload.get("password"),
                                  ip=(self.client_address or ("",))[0])
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": f"登录出错：{exc}"}, 500)
            if not res.get("ok"):
                return self._json(res, 429 if res.get("locked") else 400)
            return self._send(200, res, extra={"Set-Cookie": accounts_token_cookie(res.get("token"))})

        if route == "/api/account/switch":
            # 本机切换账号：凭之前存下的令牌换回来，不用再输密码
            payload = self._body_json()
            user = accounts.verify_token(payload.get("token"))
            if not user:
                return self._json({"ok": False, "msg": "这个账号的登录已经失效了，重新输一次密码就行"}, 401)
            # 返回刚才用来切换的那一枚，别把别处最新的一枚塞回给前端
            res = accounts._public(user, (payload.get("token") or "").strip())
            return self._send(200, res, extra={"Set-Cookie": accounts_token_cookie(res.get("token"))})

        if route == "/api/account/logout":
            try:
                pass  # accounts 已在模块顶部导入
                accounts.logout(_token(self))
            except Exception:  # noqa: BLE001
                pass
            return self._send(200, {"ok": True},
                              extra={"Set-Cookie": "mc_auth=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"})

        if route == "/api/history/delete":
            # 删除一条历史：动画在前端先播完，再调这里做物理删除
            user = _account(self)
            if not user:
                return self._json({"error": "先登录账号再删除"}, 401)
            payload = self._body_json()
            no = str(payload.get("no") or payload.get("index") or "").strip()
            if not no:
                return self._json({"error": "没给要删的编号"}, 400)
            owner = _owner(self)
            rec = None
            for r in _index_records():
                if str(r.get("index", "")).zfill(2) == no.zfill(2):
                    rec = r
                    break
            if not rec:
                return self._json({"error": "没有这条记录"}, 404)
            folder = rec.get("folder") or ""
            if folder and folder not in _sess_folders(owner):
                return self._json({"error": "这条记录不属于当前账号"}, 403)
            # 识别正在跑的时候别动 history：流水线一会儿也要写 index.json
            if _running_job["id"]:
                return self._json({"error": "正在识别谱子，等它跑完再删记录"}, 409)
            try:
                with _history_lock:
                    from history_store import delete_record
                    result = delete_record(no.zfill(2))
                    _sess_apply_rename(result.get("mapping") or {}, result.get("deleted") or "")
                    _refresh_owner_snapshot(owner)
            except ValueError as exc:
                return self._json({"error": str(exc)}, 404)
            except OSError as exc:
                return self._json({"error": f"删文件失败：{exc}"}, 500)
            return self._json({"ok": True, "deleted": result.get("deleted"),
                               "count": result.get("count", 0)})

        if route == "/api/analyze":
            if not _account(self):
                return self._json({"error": "先登录账号再识别（所有数据按账号隔离）"}, 401)
            # 先看体积再读整个 body：手机一次传 3～8 页，超过 60MB 直接挡掉，
            # 免得 json.loads 把几百 MB 的 base64 全吃进内存（这是会拖死整个服务的
            # 那种慢，不是识别慢）。
            try:
                body_len = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                body_len = 0
            if body_len > 60 * 1024 * 1024:
                return self._json({"error": "一次传的图太大了（上限 60MB），少选几页或拍小一点再试。"}, 413)
            payload = self._body_json()
            owner = _owner(self)

            # 额度先扣：以前是先落盘再查额度，额度用完的人也能把磁盘写满
            uk = _user_key(self)
            used, left = _quota_check(uk)
            if left <= 0:
                return self._json({
                    "error": f"今天的免费次数用完了（每天 {DAILY_LIMIT} 次），明天再来；赞助后提升额度。",
                    "used": used, "left": 0, "limit": DAILY_LIMIT,
                }, 429)
            ip_left = _quota_check(_ip_key(self))[1]
            if ip_left <= 0:
                return self._json({
                    "error": f"这台设备今天识别了 {DAILY_LIMIT} 次，先歇一歇；赞助后提升额度。",
                    "left": 0, "limit": DAILY_LIMIT,
                }, 429)

            # 顺手清三天前的上传原图，放后台线程，不拖慢这次请求
            threading.Thread(target=_prune_uploads, daemon=True).start()

            # 每个账号/会话一个目录：uploads/<owner>/<时间戳>/，多人同时用不会互相覆盖
            images = []
            base = ROOT / "temp_debug" / "uploads"
            upload_dir = base / owner / _stamp() if owner else base / _stamp()
            for idx, item in enumerate(payload.get("images_data") or [], start=1):
                data = (item.get("data") or "").split(",", 1)[-1]
                name = os.path.basename(item.get("name") or f"page{idx}.png")
                if not data:
                    continue
                upload_dir.mkdir(parents=True, exist_ok=True)
                # 加序号前缀：手机相机连续拍出来的文件常同名（image.jpg），
                # 以前会互相覆盖，多页上传最后只剩最后一页
                target = upload_dir / f"{idx:02d}_{name}"
                try:
                    target.write_bytes(base64.b64decode(data))
                except (ValueError, OSError) as exc:
                    return self._json({"error": f"图片解码失败：{exc}"}, 400)
                images.append(str(target))

            images += [p for p in (payload.get("images") or []) if os.path.exists(p)]
            if (payload.get("images_data") or payload.get("images")) and not images:
                return self._json({"error": "给的图片都不可用"}, 400)
            # 关键：把落好的路径写回 payload，否则流水线拿不到图，会退回根目录的 test.png
            payload["images"] = images

            # 上一单还没跑完就别开第二单：homr 会在进程里 chdir，两个一起跑必出错图
            if not _pipeline_lock.acquire(blocking=False):
                # 但上一单如果已经 done/error 了，就是锁没放干净的脏锁，清掉再抢一次
                stale_id = _running_job["id"]
                with _jobs_lock:
                    stale = dict(_jobs.get(stale_id) or {}) if stale_id else {}
                if not stale or stale.get("status") in ("done", "error"):
                    _running_job["id"] = None
                    try:
                        _pipeline_lock.release()
                        print("[锁] 清掉上一单没放干净的脏锁")
                    except RuntimeError:
                        pass
                    if not _pipeline_lock.acquire(blocking=False):
                        return self._json({
                            "error": "上一份谱子还在识别，等它跑完再传（大约 1–3 分钟）。",
                            "busy": _running_job["id"],
                        }, 409)
                else:
                    return self._json({
                        "error": "上一份谱子还在识别，等它跑完再传（大约 1–3 分钟）。",
                        "busy": _running_job["id"],
                    }, 409)

            job_id = uuid.uuid4().hex[:8]
            _running_job["id"] = job_id
            with _jobs_lock:
                _jobs[job_id] = {"status": "running", "log": "", "error": None, "result": None, "owner": owner}
            threading.Thread(target=_run_pipeline_job, args=(job_id, payload, owner), daemon=True).start()
            _quota_add(uk, 0)
            _quota_add(_ip_key(self), 0)
            return self._json({"job": job_id})

        if route == "/api/chat":
            payload = self._body_json()
            user = (payload.get("user") or "").strip()
            system = (payload.get("system") or "你是乐队指导老师，说话短、具体、能直接照着练。用中文。").strip()
            provider = (payload.get("provider") or "deepseek").strip().lower()
            if not user:
                return self._json({"error": "没有内容"}, 400)

            uk = _user_key(self)
            used, left = _quota_check(uk)
            if left <= 0:
                return self._json({
                    "error": f"今天的免费次数用完了（每天 {DAILY_LIMIT} 次），明天再来；赞助后提升额度。",
                    "used": used, "left": 0, "limit": DAILY_LIMIT,
                }, 429)

            try:
                from providers import ask_model
                text = ask_model(provider, system, user)
            except Exception as exc:  # noqa: BLE001
                return self._json({"error": f"模型调用失败：{exc}"}, 502)

            # 粗略记账：模型没回 usage，就按字数估（中文约 1.6 字/token）
            tokens = int((len(user) + len(text)) / 1.6)
            _quota_add(uk, tokens)
            used, left = _quota_check(uk)
            return self._json({"text": text, "used": used, "left": left, "limit": DAILY_LIMIT})

        if route == "/api/usage":
            uk = _user_key(self)
            used, left = _quota_check(uk)
            return self._json({"used": used, "left": left, "limit": DAILY_LIMIT, "today": _today()})

        if route == "/api/redeem":
            # 普通账号想解锁隐藏主题，只能拿爱发电兑换码来换（按账号记，不影响别人）
            payload = self._body_json()
            code = (payload.get("code") or "").strip()
            user = _account(self)
            if not user:
                return self._json({"ok": False, "msg": "先登录账号再兑换"}, 401)
            norm = (code or "").strip().upper().replace(" ", "")
            if norm == accounts.BUG_HUNTER_CODE:            # Bug 猎人码（一次性，绑账号）
                ok, msg = accounts.unlock_aura(user.get("id"))
                fresh = accounts.verify_token(_token(self))
                if not ok:
                    return self._json({"ok": False, "msg": msg}, 400)
                return self._json({"ok": True, "msg": msg,
                                   **theme_state(admin=accounts.is_admin(fresh), user=fresh,
                                                 aura=accounts.is_aura(fresh))})
            try:
                import redeem
                ok, msg = redeem.verify(code)
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": f"兑换失败：{exc}"}, 500)
            if not ok:
                return self._json({"ok": False, "msg": msg or "兑换码不对"}, 400)
            accounts.unlock_themes(user.get("id"))
            fresh = accounts.verify_token(_token(self))
            return self._json({"ok": True, "msg": msg,
                               **theme_state(admin=accounts.is_admin(fresh), user=fresh,
                                             aura=accounts.is_aura(fresh))})

        if route == "/api/theme":
            # 切换主题：解锁过的人（管理员 / 兑换码）才能换，且只改自己的账号
            payload = self._body_json()
            user = _account(self)
            if not user:
                return self._json({"error": "先登录再换主题"}, 401)
            name = (payload.get("theme") or "默认").strip() or "默认"
            try:
                import redeem  # theme_module/redeem.py
                valid = set(list(redeem.THEMES.keys()) + ["默认"])
            except Exception:  # noqa: BLE001
                valid = {"默认", "流光"}
            if name not in valid:
                return self._json({"error": "没有这个主题"}, 400)
            if name == "默认":
                pass    # 默认配色人人能切回来，不用解锁
            elif name == "流光":
                if not accounts.is_aura(user):
                    return self._json({"error": "流光溢彩只对管理员和 Bug 猎人开放"}, 403)
            elif not accounts.is_unlocked(user):
                return self._json({"error": "隐藏主题要管理员账号或兑换码解锁"}, 403)
            accounts.set_theme(user.get("id"), name)
            fresh = accounts.verify_token(_token(self))
            return self._json(theme_state(admin=accounts.is_admin(fresh), user=fresh,
                                          aura=accounts.is_aura(fresh)))

        self._json({"error": "not found"}, 404)


def _lan_ip():
    """猜一下本机局域网 IP，方便手机/别的设备连同一个服务。"""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("223.5.5.5", 80))
        return s.getsockname()[0]
    except OSError:
        return ""
    finally:
        s.close()


def _self_check(port, timeout=3.0):
    """起完服务自己连一下，好让终端直接告诉你「浏览器应该能打开」。"""
    for host in ("127.0.0.1", "localhost"):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(1.5)
        try:
            s.connect((host, port))
            return True
        except OSError:
            continue
        finally:
            s.close()
    return False


FIREFOX_CANDIDATES = [
    r"D:\Program Files\Firefox\firefox.exe",
    r"C:\Program Files\Mozilla Firefox\firefox.exe",
    r"C:\Program Files (x86)\Mozilla Firefox\firefox.exe",
]


def open_web(url):
    """用 Firefox 打开；用户明确说过不要 Edge，所以不交给系统默认浏览器。
    找不到 Firefox 才退回 webbrowser.open。"""
    for path in FIREFOX_CANDIDATES:
        if os.path.exists(path):
            try:
                subprocess.Popen([path, url])
                return
            except Exception:  # noqa: BLE001
                break
    try:
        webbrowser.open(url)
    except Exception:  # noqa: BLE001
        pass


def main(argv):
    port = DEFAULT_PORT
    open_browser = True
    host = "127.0.0.1"
    if "--port" in argv:
        port = int(argv[argv.index("--port") + 1])
    if "--host" in argv:
        host = argv[argv.index("--host") + 1]
    if "--no-browser" in argv:
        open_browser = False
    if "--key" in argv:
        _ensure_access_key(argv[argv.index("--key") + 1])
    elif "--open" in argv:
        try:
            ACCESS_FILE.unlink()
        except OSError:
            pass
    # 默认不再自动生成全局口令：现在是按 session_id 隔离，各看各的历史

    # 每次启动把 theme.css 重新按 palette 生成一遍，避免和代码里的颜色脱节
    try:
        import palette
        palette.write_css_file()
    except Exception as exc:  # noqa: BLE001
        print(f"[主题] theme.css 生成失败（不影响启动）：{exc}")

    if not (FRONTEND / "index.html").exists():
        print("[警告] frontend_module/index.html 还不存在，页面会 404。")

    addr = (host, port)
    httpd = None
    last_err = None
    for offset in range(0, 11):  # 端口被占就往后找一个空的，避免「地址已在使用」
        try:
            httpd = ThreadingHTTPServer((addr[0], port + offset), Handler)
            port = port + offset
            break
        except OSError as exc:
            last_err = exc
            continue
    if httpd is None:
        print(f"[错误] 端口 {DEFAULT_PORT} 起不来：{last_err}")
        print("  多半是上一次的黑窗口还开着，关掉再双击。")
        return
    shown_host = "127.0.0.1" if host in ("0.0.0.0", "::") else host
    url = f"http://{shown_host}:{port}/"
    print("========================================")
    print("        MaestroCore 本地服务已启动      ")
    print("========================================")
    print(f"  地址：{url}")
    if host in ("0.0.0.0", "::"):
        lan = _lan_ip()
        if lan:
            print(f"  同一 Wi-Fi 的手机/平板：http://{lan}:{port}/")
    key = _access_key()
    if key:
        print("  访问口令：已启用（别人拿到网址也看不见你的历史）")
        print(f"  带口令的地址：{url}?k={key}")
        print("  手机上开一次这个地址就行，之后直接开本站；换设备要重新带一次 ?k=")
        print("  想关掉口令：删掉 api_server\\access_key.txt，或启动时加 --open")
    else:
        print("  会话隔离：已启用（每个浏览器一个 session_id，历史只给自己看）")
        print("  临时要全局口令的话：启动时加 --key 口令")
    print("  关掉这个窗口（或按 Ctrl+C）服务就停。")
    print("----------------------------------------")
    if not _self_check(port):
        print("[自检] 本机连不上自己的端口：多半是安全软件/网络过滤拦了 127.0.0.1。")
        print("       浏览器如果打不开，按这个顺序试：")
        print("       1) 关掉电脑管家/360 的「网络防护」，或把 python.exe 加进信任；")
        print("       2) 用管理员身份打开命令行，执行：netsh winsock reset  然后重启电脑；")
        print("       3) 用手机连同一个 Wi-Fi，打开局域网地址（见上方）。")
        print("       4) 实在连不上，就别等网页了：双击「打开网页预览.bat」看离线界面，")
        print("          识别用「识别谱面.bat」（桌面助手跑完会自动重建离线网页）。")
        print("----------------------------------------")
    else:
        print("[自检] 端口连通正常。")
    if open_browser:
        threading.Timer(0.8, lambda: open_web(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n服务已停止。")


if __name__ == "__main__":
    main(sys.argv[1:])

