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
import gzip
import hashlib
import hmac
import io
import json
import os
import pathlib
import re
import secrets
import shutil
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
import urllib.request

sys.dont_write_bytecode = True

ROOT = pathlib.Path(__file__).resolve().parent.parent
FRONTEND = ROOT / "frontend_module"
AI_DIR = ROOT / "ai_module"
THEME_DIR = ROOT / "theme_module"
HISTORY_DIR = ROOT / "history"

for p in (str(AI_DIR), str(THEME_DIR), str(ROOT / "main_app"), str(ROOT)):
    if p not in sys.path:
        sys.path.insert(0, p)

import accounts  # 同目录 api_server/accounts.py（账号、验证码、管理员）

DEFAULT_PORT = 8765

# 跨域白名单：前端放 GitHub Pages、后端走内网穿透时必须放开这几个源。
# 想加自己的穿透域名，设环境变量 MC_ALLOW_ORIGINS="https://a.com,https://b.com" 就行。
_DEFAULT_ORIGINS = (
    "https://maestrocore.cn",
    "https://www.maestrocore.cn",
    "https://maestrocoredev.github.io",
)
ALLOW_ORIGINS = _DEFAULT_ORIGINS + tuple(
    o.strip().rstrip("/")
    for o in (os.environ.get("MC_ALLOW_ORIGINS") or "").split(",")
    if o.strip()
)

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

# 带 ?v= 的资源可以放心让浏览器长期缓存；文本类再多压一层 gzip。
# 手机 4G 下这几个文件加起来两百多 KB，压完大概三分之一，翻页不再重复下载。
CACHE_IMMUTABLE = {".css", ".js", ".png", ".jpg", ".jpeg", ".svg", ".ico", ".webp", ".woff2"}
CACHE_COMPRESS = {".css", ".js", ".html", ".json", ".svg", ".txt", ".musicxml"}
_GZ_CACHE = {}

# 后台任务表：job_id -> {"status","log","error","result"}
_jobs = {}
_jobs_lock = threading.Lock()

# 同一时间只跑一条流水线：HOMR 吃资源，并行会互相拖死
_pipeline_lock = threading.Lock()
_running_job = {"id": None}

# 谁拿着流水线锁：token 就是拿锁那一单的 job_id，tid 是当时跑它的线程。
# 以前任何人都能 release()，请求线程会把正在跑的那单的锁放掉，
# 于是又有一条流水线进来并行跑，4 核 4G 直接被打死。现在只认 token。
_lock_meta = threading.Lock()
_lock_owner = {"token": None, "tid": None}


def _thread_alive(tid):
    if not tid:
        return False
    for t in threading.enumerate():
        if t.ident == tid and t.is_alive():
            return True
    return False


def _acquire_pipeline(token):
    """抢流水线锁，抢到就把 token 记上。"""
    got = _pipeline_lock.acquire(blocking=False)
    if got:
        with _lock_meta:
            _lock_owner["token"] = token
            _lock_owner["tid"] = threading.get_ident()
    return got


def _release_pipeline(token):
    """只有当初拿锁的那一单能放锁，对不上就什么都不做。"""
    with _lock_meta:
        if _lock_owner.get("token") != token:
            return False
        _lock_owner["token"] = None
        _lock_owner["tid"] = None
    try:
        _pipeline_lock.release()
        return True
    except RuntimeError:                              # 已经不是锁着的状态了
        return False


def _pipeline_orphaned():
    """锁还被占着，但当初拿锁的线程已经没了、那一单也不在跑：真脏锁。"""
    with _lock_meta:
        tid = _lock_owner.get("tid")
        token = _lock_owner.get("token")
    if not tid or not token or _thread_alive(tid):
        return False
    with _jobs_lock:
        job = dict(_jobs.get(token) or {})
    return job.get("status") not in ("running", "queued")


def _clear_orphan_lock():
    with _lock_meta:
        _lock_owner["token"] = None
        _lock_owner["tid"] = None
    try:
        _pipeline_lock.release()
        print("[锁] 上一单的线程已经退出，清掉遗留的锁")
    except RuntimeError:
        pass

# 排队：后来的请求不报错，挂进队列等前一条跑完（4核4G 同时跑两条基本等于卡死）
_queue_lock = threading.Lock()
_queue_waiting = 0
QUEUE_MAX = 8                      # 队伍上限，再多就真的顶不住了，只能让用户过会儿再来
QUEUE_WAIT_TIMEOUT = 900           # 单次等待上限 15 分钟，超时算失败并退额度
QUEUE_MSG = "当前排队人数较多，AI 正在疯狂算图中，请稍候几分钟再试。"
# 删历史 = 删目录 + 重排编号 + 重写 index.json，别和另一条删除撞在一起
_history_lock = threading.Lock()

# 在线状态（只在内存里，重启就清空，不要往 users.json 里写）：
# uid -> {"ts": 最后一次心跳, "page": 页面, "activity": 正在做什么, "ip": 来源}
_presence = {}
_presence_lock = threading.Lock()
PRESENCE_ONLINE = 150          # 150 秒内有心跳算在线（心跳 40 秒一次，留够余量）

# ---------------- 登录/注册：滑块人机验证 + IP 限流 ----------------
# 全部放在内存里，不引第三方库、不依赖 Redis；服务重启就清空（本来就是短时数据）。
CAPTCHA_TTL = 180              # 一次性验证口令有效期：3 分钟
CAPTCHA_MIN_MS = 120           # 服务端真的按这个数判（以前这里是 200，判的是 120，两边对不上）
CAPTCHA_MAX_PENDING = 4000     # 待验证的滑块最多留这么多，防止被刷爆内存
LOGIN_RATE_MAX = 5             # 同一 IP 每分钟最多几次登录/注册
ADMIN_RATE_MAX = 30            # 管理员自己也是人，给宽一点，但不等于不限
LOGIN_RATE_WINDOW = 60
SID_COOKIE = "mc_sid"          # 会话号：没登录也有一个，用来把验证口令绑到这台设备

_captcha_lock = threading.Lock()
_captcha_challenges = {}       # challenge_id -> {"ip","sid","ts"}
_captcha_tokens = {}           # captcha_token -> {"ip","sid","ts"}
_rate_lock = threading.Lock()
_rate_hits = {}                # ip -> [时间戳, ...]


def _prune_captcha(now):
    """清掉过期的滑块和口令；顺手拦一下内存疯长。"""
    for cid in [k for k, v in _captcha_challenges.items() if now - v["ts"] > CAPTCHA_TTL]:
        _captcha_challenges.pop(cid, None)
    for tok in [k for k, v in _captcha_tokens.items() if now - v["ts"] > CAPTCHA_TTL]:
        _captcha_tokens.pop(tok, None)
    if len(_captcha_challenges) > CAPTCHA_MAX_PENDING:
        for cid, _ in sorted(_captcha_challenges.items(), key=lambda kv: kv[1]["ts"])[:500]:
            _captcha_challenges.pop(cid, None)


def _captcha_issue(ip, sid):
    """发一道滑块题。真正的人机判断在 verify：前端必须拖到最右 + 耗时够长。"""
    now = time.time()
    cid = secrets.token_hex(12)
    with _captcha_lock:
        _prune_captcha(now)
        _captcha_challenges[cid] = {"ip": ip, "sid": sid, "ts": now}
    return {"id": cid, "ttl": CAPTCHA_TTL, "min_ms": CAPTCHA_MIN_MS}


def _captcha_verify(cid, ip, sid, elapsed_ms, done, points=None):
    """校验一道滑块题；通过就发一次性口令（绑 IP + 会话，3 分钟，只能用一次）。

    计时以服务端为准：这道题是什么时候发的，服务端自己记着，前端报上来的
    elapsed_ms 只当参考。以前只信前端那个数字，脚本随便报个 600 就过了。
    """
    now = time.time()
    cid = (cid or "").strip()
    if not cid:
        return {"ok": False, "msg": "缺少验证编号，刷新页面重试"}
    if not done:
        return {"ok": False, "msg": "滑块没拖到最右边"}
    with _captcha_lock:
        _prune_captcha(now)
        item = _captcha_challenges.get(cid)
        if not item:
            return {"ok": False, "msg": "验证已过期，重新拖一次滑块"}
        if item["ip"] != ip or item["sid"] != sid:
            return {"ok": False, "msg": "验证和本机对不上，刷新一下页面"}
        # 服务端计时：从发题到现在，真人不可能一秒内拖完
        server_ms = int((now - item["ts"]) * 1000)
    if server_ms < 120:
        return {"ok": False, "msg": "拖得太快了，慢一点再试一次"}

    # 前端上报的耗时只要求“不明显超出服务端总时长”。
    # 不能双向对账：服务端这个数里含着“题发出去以后人看了多久才动手”，
    # 真人越犹豫差得越多，之前就是这条把老实人挡在外面。
    try:
        claimed = int(elapsed_ms)
    except (TypeError, ValueError):
        claimed = 0
    if claimed and claimed > server_ms + 800:
        return {"ok": False, "msg": "验证数据和本机对不上，刷新页面重试"}

    # 轨迹点：前端每次都会带，缺失直接拒（脚本最爱省这一步）
    if not points:
        return {"ok": False, "msg": "验证数据不完整，刷新页面重试"}
    bad = _trajectory_bad(points)
    if bad:
        return {"ok": False, "msg": bad}

    with _captcha_lock:
        _prune_captcha(now)
        item = _captcha_challenges.pop(cid, None)   # pop：一道题只能用一次
        if not item:
            return {"ok": False, "msg": "验证已过期，重新拖一次滑块"}
        token = secrets.token_hex(16)
        _captcha_tokens[token] = {"ip": ip, "sid": sid, "ts": now}
    return {"ok": True, "captcha_token": token, "ttl": CAPTCHA_TTL}


def _trajectory_bad(points):
    """核一下拖拽轨迹，只拦“人做不到”的情况。

    以前这里卡得比较死（点数、单帧位移、y 抖动都有硬门槛），
    结果真人快速一甩就被判成脚本，有人拖十几次才过一次。
    现在只留两条人绝对做不到的：时间倒流、一帧之内横向瞬移。
    其他交给服务端计时和滑块本身。
    """
    try:
        pts = [(float(p[0]), float(p[1]), float(p[2])) for p in points[:200]]
    except (TypeError, ValueError, IndexError):
        return "验证数据格式不对，刷新页面重试"
    if len(pts) < 2:
        return "验证数据不完整，刷新页面重试"
    # 时间必须非递减
    for i in range(1, len(pts)):
        if pts[i][0] < pts[i - 1][0]:
            return "验证数据异常，刷新页面重试"
    span = pts[-1][0] - pts[0][0]
    if span < 40:
        return "拖得太快了，慢一点再试一次"
    # 只抓瞬移：相邻两点间隔不到 8 毫秒却横跨 120px 以上，
    # 手指/鼠标的采样频率做不到这么干净，只有直接改数值的脚本会这样
    for i in range(1, len(pts)):
        dt = pts[i][0] - pts[i - 1][0]
        dx = abs(pts[i][1] - pts[i - 1][1])
        if dt <= 8 and dx >= 120:
            return "拖拽轨迹不自然，请手动重试"
    return ""


def _captcha_consume(token, ip, sid):
    """登录/注册时核销口令：不存在、过期、对不上 IP/会话、用过第二次，全按无效处理。"""
    now = time.time()
    token = (token or "").strip()
    if not token:
        return False, "请先完成滑块验证"
    with _captcha_lock:
        _prune_captcha(now)
        item = _captcha_tokens.pop(token, None)   # pop：用一次就作废
        if not item:
            return False, "验证已失效，请重新拖动滑块"
        if now - item["ts"] > CAPTCHA_TTL:
            return False, "验证已过期，请重新拖动滑块"
        if item["ip"] != ip or item["sid"] != sid:
            return False, "验证和本机对不上，请重新拖动滑块"
    return True, ""


def _rate_allow(ip, limit=None):
    """同一 IP 每 60 秒最多 limit 次登录/注册；超了返回 False。

    以前管理员用户名直接跳过这道限流，等于告诉别人「这个用户名随便刷」。
    现在谁都受限制，只是管理员给一个更宽的额度。
    """
    limit = LOGIN_RATE_MAX if limit is None else limit
    now = time.time()
    with _rate_lock:
        hits = [t for t in _rate_hits.get(ip, []) if now - t < LOGIN_RATE_WINDOW]
        if len(hits) >= limit:
            _rate_hits[ip] = hits
            return False
        hits.append(now)
        _rate_hits[ip] = hits
        if len(_rate_hits) > 5000:      # 长期跑起来别让字典无限长
            for k in [k for k, v in _rate_hits.items() if not v]:
                _rate_hits.pop(k, None)
    return True


def _login_rate_allow(ip, username):
    """管理员阈值放宽，但仍然计数；普通账号维持 5 次/分钟。"""
    return _rate_allow(ip, ADMIN_RATE_MAX if _is_admin_name(username) else LOGIN_RATE_MAX)


def _is_admin_name(username):
    """是不是内置管理员用户名（只用来放宽限流，滑块照样要拖）。"""
    return (username or "").strip().lower() == accounts.ADMIN_NAME.lower()


def _sid_of(handler):
    """读会话号；没有就新发一个，返回 (sid, Set-Cookie 头或 None)。"""
    ck = SimpleCookie()
    try:
        ck.load(handler.headers.get("Cookie") or "")
    except Exception:  # noqa: BLE001
        ck = SimpleCookie()
    morsel = ck.get(SID_COOKIE)
    sid = (morsel.value or "").strip() if morsel else ""
    if len(sid) >= 16:
        return sid, None
    sid = secrets.token_hex(12)
    # 会话号跟登录令牌同待遇：HTTPS 下带 Secure，明文网络里抄不走
    secure = getattr(handler, "_https", lambda: False)()
    return sid, f"{SID_COOKIE}={sid}; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax" + ("; Secure" if secure else "")


class _JobLog(io.TextIOBase):
    """把流水线的 print 实时喂给 /api/job，页面才能看到「第 1/2 页」「已识别 40%」。"""

    MAX_CHARS = 160_000          # 只留最后这么长；HOMR 的日志能刷到几 MB，全留会吃内存

    def __init__(self, job_id, interval=0.6):
        self.job_id = job_id
        self.buf = io.StringIO()
        self.interval = interval
        self._last = 0.0

    def write(self, s):
        self.buf.write(s)
        if self.buf.tell() > self.MAX_CHARS:
            self.buf = io.StringIO(self.buf.getvalue()[-self.MAX_CHARS // 2:])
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
    # 带上微秒：同一秒内连传两单（重传、手快点两下）不会落进同一个 uploads 目录，
    # 否则第二单的 01.jpg 会把第一单的图盖掉，识别出来的页序就乱了。
    return datetime.now().strftime("%Y%m%d_%H%M%S_%f")


def _sniff_image(raw):
    """按文件头认图片格式，返回扩展名；认不出返回 None。
    只认 HOMR/OpenCV 真能读的：png / jpg / webp / bmp / gif / tif。"""
    if not raw or len(raw) < 12:
        return None
    head = raw[:12]
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if head.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return ".webp"
    if head.startswith(b"BM"):
        return ".bmp"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return ".gif"
    if head[:4] in (b"II*\x00", b"MM\x00*"):
        return ".tif"
    # HEIC/HEIF：ftyp 盒子里带 heic/heix/hevc/mif1，单独认出来好给一句人话提示
    if raw[4:8] == b"ftyp":
        return None
    return None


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

# 兑换码试错限流：同一账号 + 同一 IP，10 分钟内最多错 8 次，防着有人暴力猜码
_redeem_fails = {}
_redeem_lock = threading.Lock()
REDEEM_FAIL_MAX = 8
REDEEM_FAIL_WINDOW = 600

# ---------------- Bug 反馈 ----------------
# 存一处 JSON：前台只写、管理员读；字段含义见 _bug_public / POST /api/report_bug
BUG_FILE = VAR_DIR / "bugs.json"
BUG_TYPES = {
    "ui": "UI 显示问题",
    "ocr": "识别准确率",
    "crash": "功能报错",
    "perf": "性能卡顿",
    "other": "其他",
}
BUG_TITLE_MAX = 50
BUG_CONTENT_MAX = 500
BUG_CONTACT_MAX = 120
BUG_IP_WINDOW = 600          # 同一个 IP 10 分钟只能提交一条
_bug_lock = threading.RLock()
_bug_ip_seen = {}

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


def _banned_reply(handler):
    """被封禁的账号：任何接口一律 403，令牌不作废但什么都干不了。
    只认“令牌有效 + 账号 banned”，没登录的人不受影响（照样走原来的 401）。"""
    try:
        user = accounts.verify_token(_token(handler))
    except Exception:  # noqa: BLE001
        return False
    if user and accounts.is_banned(user) and not accounts.is_admin(user):
        # 登录/登出/看自己账号这几件事放过，否则被封的人连“退出登录”都点不了
        if "/api/account/" in (handler.path or ""):
            return False
        handler._json({"error": "您的账号已被管理员封禁", "banned": True}, 403)
        return True
    return False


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


# ---------------------------------------------------------------- 在线状态
def _presence_touch(user, page="", activity="", ip=""):
    """用户页面每 40 秒报一次“我还在、我在哪个页面”。
    只放内存：写 users.json 太贵，而且重启后“谁在线”本来就该重新算。"""
    if not user:
        return
    uid = str(user.get("id") or "")
    if not uid:
        return
    with _presence_lock:
        rec = _presence.get(uid) or {}
        rec["ts"] = time.time()
        if page:
            rec["page"] = str(page)[:24]
        if activity:
            rec["activity"] = str(activity)[:60]
        if ip:
            rec["ip"] = str(ip)[:40]
        _presence[uid] = rec
        # 顺手清掉太久没动静的，别让这个表一路长
        if len(_presence) > 200:
            cutoff = time.time() - 3600
            for k in [k for k, v in _presence.items() if (v.get("ts") or 0) < cutoff]:
                _presence.pop(k, None)


def _presence_of(uid):
    with _presence_lock:
        rec = dict(_presence.get(str(uid or "")) or {})
    if not rec:
        return {"online": False, "page": "", "activity": "", "ago": None}
    ago = max(0, int(time.time() - (rec.get("ts") or 0)))
    return {
        "online": ago <= PRESENCE_ONLINE,
        "page": rec.get("page") or "",
        "activity": rec.get("activity") or "",
        "ago": ago,
    }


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


def accounts_token_cookie(token, secure=False):
    """登录令牌 Cookie。HTTPS 访问时带 Secure，防止明文网络里被抄走。"""
    return (f"mc_auth={token}; Path=/; Max-Age={60*60*24*120}; "
            "HttpOnly; SameSite=Lax" + ("; Secure" if secure else ""))


def accounts_clear_cookie(secure=False):
    """清 Cookie 的属性要和签发时一致，否则某些浏览器清不干净。"""
    return "mc_auth=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax" + ("; Secure" if secure else "")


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


def _client_ip(handler):
    """真实客户端 IP。

    服务只监听 127.0.0.1，外面套 nginx。所以 socket 对端永远是 127.0.0.1，
    真正访客地址在 nginx 塞进来的 X-Real-IP / X-Forwarded-For 里。
    只有在对端确实是本机环回时才信这两个头，防止外网伪造。
    """
    peer = (getattr(handler, "client_address", None) or ("",))[0] or ""
    if peer in ("127.0.0.1", "::1", "localhost", ""):
        real = (handler.headers.get("X-Real-IP") or "").strip()
        if real:
            return real
        fwd = (handler.headers.get("X-Forwarded-For") or "").strip()
        if fwd:
            return fwd.split(",")[0].strip()
    return peer or "?"


def _user_key(handler):
    sid = _sid(handler)
    if sid:
        return "s_" + sid
    uid = (handler.headers.get("X-MC-User") or "").strip()[:64]
    if uid:
        return "u_" + uid
    return "ip_" + _client_ip(handler)


def _ip_key(handler):
    return "ip_" + _client_ip(handler)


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


def _quota_reserve(keys, tokens=0):
    """先把额度占上，再把活干出去。

    以前是 _quota_check 看一眼、干完活再 _quota_add，中间这一段完全没有保护，
    同一秒发十个请求能全过检查、全烧钱。现在读、判、写都在同一把锁里，
    要超也就只超真正并发的那一点点。
    返回 (是否成功, 已用次数, 剩余次数, 卡住的那个 key)。
    """
    keys = [k for k in keys if k]
    if not keys:
        return True, 0, DAILY_LIMIT, ""
    with _usage_lock:
        data = _usage_read()
        day = data.setdefault(_today(), {})
        for k in keys:
            rec = day.get(k) or {}
            if int(rec.get("count") or 0) >= DAILY_LIMIT:
                return False, int(rec.get("count") or 0), 0, k
        recs = []
        for k in keys:
            rec = day.setdefault(k, {"count": 0, "tokens": 0})
            rec["count"] = int(rec.get("count") or 0) + 1
            rec["tokens"] = int(rec.get("tokens") or 0) + int(tokens or 0)
            recs.append(rec)
        for old in sorted(data.keys())[:-60]:          # 只留最近 60 天
            data.pop(old, None)
        _usage_write(data)
        used = int(recs[0].get("count") or 0)
        return True, used, max(0, DAILY_LIMIT - used), keys[0]


def _quota_add_tokens(user_key, tokens):
    """活干完了补记 token 数，不重复占次数。"""
    tokens = int(tokens or 0)
    if not tokens:
        return
    try:
        with _usage_lock:
            data = _usage_read()
            rec = (data.get(_today()) or {}).get(user_key)
            if not rec:
                return
            rec["tokens"] = int(rec.get("tokens") or 0) + tokens
            _usage_write(data)
    except Exception:  # noqa: BLE001
        pass


def _quota_refund(user_key):
    """识别失败把刚扣的那一次退回去：不能因为 HOMR 崩了白烧一次额度。"""
    try:
        with _usage_lock:
            data = _usage_read()
            rec = (data.get(_today()) or {}).get(user_key) or {}
            if int(rec.get("count") or 0) > 0:
                rec["count"] = int(rec["count"]) - 1
                _usage_write(data)
    except Exception:  # noqa: BLE001
        pass


def _load_json(path, default=None):
    try:
        return json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return default


# ---------------- Bug 反馈：读写、限流 ----------------
def _bug_read():
    """bugs.json 读成 {"bugs": [...]}；文件坏了当空表，绝不让接口 500。"""
    data = _load_json(BUG_FILE, {"bugs": []})
    if isinstance(data, list):
        data = {"bugs": data}
    if not isinstance(data, dict):
        data = {"bugs": []}
    bugs = data.get("bugs")
    data["bugs"] = [b for b in bugs if isinstance(b, dict)] if isinstance(bugs, list) else []
    return data


def _bug_write(data):
    """先写临时文件再 os.replace：写到一半断电也不会把已有的反馈写坏。"""
    BUG_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = BUG_FILE.with_name(BUG_FILE.name + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, BUG_FILE)


def _bug_ip_allow(ip):
    """同一 IP 10 分钟放一条。返回 0 表示放行，否则返回还要等多少秒。"""
    now = time.time()
    with _bug_lock:
        last = float(_bug_ip_seen.get(ip) or 0)
        if last and now - last < BUG_IP_WINDOW:
            return int(BUG_IP_WINDOW - (now - last)) or 1
        _bug_ip_seen[ip] = now
        if len(_bug_ip_seen) > 2000:                     # 别让这张表无限长
            for k, t in list(_bug_ip_seen.items()):
                if now - float(t) > BUG_IP_WINDOW * 6:
                    _bug_ip_seen.pop(k, None)
    return 0


def _bug_ip_release(ip):
    """入库失败时把刚才那次的限流标记撤掉，别让人白等 10 分钟。"""
    with _bug_lock:
        _bug_ip_seen.pop(ip, None)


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


# ---------------------------------------------------------------- 移调（MusicXML 后处理）
# 只吃已经存在的谱面，吐一份新谱面：不碰 HOMR 识别主流程，也不覆盖原谱。
# 引擎在 transpose_module/：纯 Python 那份是默认，装了 music21 可以切严格模式。
TRANSPOSE_DIR = VAR_DIR / "transpose"
TRANSPOSE_MAX_BYTES = 8 * 1024 * 1024
_transpose_lock = threading.Lock()


def _transpose_dir(owner):
    folder = TRANSPOSE_DIR / (owner or "anon")
    try:
        folder.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    return folder


def _history_score(no):
    """按编号找那首曲子的 MusicXML：返回 (记录, 路径)；没有谱面时路径是 None。"""
    for rec in _index_records():
        if str(rec.get("index", "")).zfill(2) == str(no).zfill(2):
            folder = HISTORY_DIR / (rec.get("folder") or "")
            for name in ("score.musicxml", "score.xml"):
                cand = folder / name
                if cand.is_file():
                    return rec, cand
            return rec, None
    return None, None


def _transpose_source(handler, no, tid=""):
    """读一份谱面的元信息，给页面自动填表用。返回 (数据, 状态码)。

    两种源：识别历史（no=01）和转换历史（tid=20261228_201345_ab12cd），
    转过的谱还能再转一次——比如长号→小号之后想再给圆号转一份。
    """
    user = _account(handler)
    if not user:
        return {"error": "先登录账号再用移调"}, 401
    if not str(tid or "").strip() and not str(no or "").strip():
        return {"error": "没给要读哪一份（no 或 tid）"}, 400
    if str(tid or "").strip():
        rec, path, bad = _transpose_pick(handler, {"tid": tid})
        if bad:
            return bad
        kind = "transpose"
        label_no = ""
    else:
        rec, path = _history_score(no)
        if rec is None:
            return {"error": "没有这条记录"}, 404
        kind = "history"
        label_no = str(no).zfill(2)
        owner = _owner(handler)
        folder = rec.get("folder") or ""
        if folder and folder not in _sess_folders(owner):
            return {"error": "这条记录不属于当前账号"}, 403
        if path is None:
            return {"error": "这首曲子只有结果，没有存谱面文件", "no_any": True}, 404
    owner = _owner(handler)
    folder = rec.get("folder") or ""
    from transpose_module import engine as transpose_engine
    try:
        meta = transpose_engine.source_meta(str(path), rec.get("title") or "")
    except transpose_engine.TransposeError as exc:
        return {"error": str(exc)}, 400
    meta.update({
        "ok": True,
        "kind": kind,
        "no": label_no,
        "tid": str(tid or "").strip(),
        "folder": folder,
        "title": rec.get("title") or "",
        "source_no": rec.get("source_no") or label_no or "",
        "keys": _transpose_key_options(),
        "instruments": __import__("transpose_module.instruments", fromlist=["x"]).catalogue(),
        "clefs": _transpose_clef_options(),
        "saved": _transpose_saved(owner, limit=50),
    })
    return meta, 200


def _transpose_key_options():
    from transpose_module import keys as tkeys
    order = ("C", "G", "D", "A", "E", "B", "F#", "C#",
             "F", "Bb", "Eb", "Ab", "Db", "Gb", "Cb")
    out = []
    for name in order:
        f = tkeys.MAJOR_FIFTHS.get(name)
        if f is None:
            continue
        out.append({"key": name, "label": "%s 大调（%s）" % (name, tkeys.key_signature_label(f))})
    for name in ("A", "E", "B", "F#", "C#", "D", "G", "C", "F", "Bb", "Eb"):
        f = tkeys.MINOR_FIFTHS.get(name)
        if f is None:
            continue
        out.append({"key": name, "mode": "minor",
                    "label": "%s 小调（%s）" % (name, tkeys.key_signature_label(f))})
    return out


def _transpose_clef_options():
    from transpose_module import instruments as tinst
    return [{"clef": k, "label": v} for k, v in tinst.CLEF_LABELS.items()]


def _transpose_saved(owner, limit=20):
    """这个账号之前转出来的谱（最新的在前）。"""
    folder = _transpose_dir(owner)
    rows = []
    try:
        files = sorted(folder.glob("*.musicxml"), key=lambda x: x.stat().st_mtime, reverse=True)[:limit]
    except OSError:
        files = []
    for f in files:
        meta_path = f.with_suffix(".json")
        meta = _load_json(meta_path) or {}
        rows.append({
            "id": f.stem,
            "title": meta.get("title") or f.stem,
            "source_no": meta.get("source_no") or "",
            "target": meta.get("target") or "",
            "created": meta.get("created") or "",
            "url": "/api/transpose/file/%s" % f.stem,
        })
    return rows


# 转换产物的文件名固定是 日期_时间_6位随机，别的一律不认
_TRANSPOSE_ID_RE = re.compile(r"^[0-9]{8}_[0-9]{6}_[0-9a-f]{6}$")


def _transpose_meta(owner, fid):
    """读转过的谱当时记下的元信息（原来的曲名、从哪首转来的）。"""
    try:
        meta = _load_json(_transpose_dir(owner) / (fid + ".json")) or {}
    except Exception:  # noqa: BLE001
        meta = {}
    return meta if isinstance(meta, dict) else {}


def _transpose_pick(handler, payload):
    """定这次转哪份谱：识别历史（no）或转换历史（tid）。

    返回 (记录, 路径, 错误)；正常时错误是 None。
    """
    owner = _owner(handler)
    tid = str(payload.get("tid") or "").strip()
    if tid:
        if not _TRANSPOSE_ID_RE.match(tid):
            return None, None, ({"error": "文件编号不对"}, 400)
        path = _transpose_dir(owner) / (tid + ".musicxml")
        if not path.is_file():
            return None, None, ({"error": "没有这份转过的谱"}, 404)
        meta = _transpose_meta(owner, tid)
        rec = {"title": meta.get("title") or "转过的谱",
               "source_no": meta.get("source_no") or "",
               "folder": ""}
        return rec, path, None
    no = str(payload.get("no") or "").strip()
    if not no:
        return None, None, ({"error": "没给要转哪一首（no 或 tid）"}, 400)
    rec, path = _history_score(no)
    if rec is None:
        return None, None, ({"error": "没有这条记录"}, 404)
    folder = rec.get("folder") or ""
    if folder and folder not in _sess_folders(owner):
        return None, None, ({"error": "这条记录不属于当前账号"}, 403)
    if path is None:
        return None, None, ({"error": "这首曲子只有结果，没有存谱面文件"}, 404)
    return rec, path, None


def _transpose_list(handler):
    """转换历史：历史页第二个页签用它，也能被移调页当源。"""
    if not _account(handler):
        return {"error": "先登录账号"}, 401
    owner = _owner(handler)
    return {"ok": True, "items": _transpose_saved(owner, limit=60)}, 200


def _transpose_generate(handler, payload):
    """真正干活：读原谱 → 移调 → 写新文件 → 回结果 + 预览。"""
    from transpose_module import engine as transpose_engine
    try:
        from transpose_module import music21_engine as t21
    except Exception:  # noqa: BLE001
        t21 = None

    user = _account(handler)
    if not user:
        return {"error": "先登录账号再移调"}, 401
    rec, path, bad = _transpose_pick(handler, payload)
    if bad:
        return bad
    owner = _owner(handler)
    no = str(payload.get("no") or "").strip()
    tid = str(payload.get("tid") or "").strip()
    try:
        size = path.stat().st_size
    except OSError:
        return {"error": "谱面文件读不到"}, 500
    if size > TRANSPOSE_MAX_BYTES:
        return {"error": "这份谱面太大了，超过 8MB 不适合在网页里转"}, 413

    opts = {
        "mode": payload.get("mode") or "key",
        "target_key": payload.get("target_key") or "",
        "target_mode": payload.get("target_mode") or "major",
        "semitones": payload.get("semitones"),
        "direction": payload.get("direction") or "",
        "source_instrument": payload.get("source_instrument") or "",
        "target_instrument": payload.get("target_instrument") or "",
        "clef": payload.get("clef") or "",
        "clef_octave": payload.get("clef_octave") or 0,
        "source_keys": payload.get("source_keys") or [],
    }
    engine_name = (payload.get("engine") or "builtin").lower()
    use21 = engine_name == "music21" and t21 is not None and t21.available()

    out_dir = _transpose_dir(owner)
    stamp = time.strftime("%Y%m%d_%H%M%S")
    fid = "%s_%s" % (stamp, secrets.token_hex(3))
    dst = out_dir / (fid + ".musicxml")
    ref = out_dir / (fid + ".builtin.musicxml")

    try:
        if use21:
            result, preview = t21.transpose_file(str(path), str(dst), opts)
            b_result, _b_preview = transpose_engine.transpose_file(str(path), str(ref), opts)
            result["cross_ok"] = result.get("cross_ok", True)
            result["engine"] = "music21"
            try:
                result["cross_ok"] = bool(t21.cross_check(str(path), str(dst), str(ref)))
            except Exception:  # noqa: BLE001
                result["cross_ok"] = None
            if ref.exists():
                ref.unlink()
        else:
            result, preview = transpose_engine.transpose_file(str(path), str(dst), opts)
    except transpose_engine.TransposeError as exc:
        return {"error": str(exc)}, 400
    except Exception as exc:  # noqa: BLE001
        return {"error": _err("移调失败：", exc)}, 500

    target_desc = (result.get("instrument") or "") or (result.get("target_key") or "")
    meta = {
        "id": fid,
        "owner": owner,
        "source_no": rec.get("source_no") or (str(no).zfill(2) if no else ""),
        "from_tid": tid,
        "title": rec.get("title") or "",
        "target": target_desc,
        "opts": opts,
        "delta": result.get("delta"),
        "engine": result.get("engine"),
        "created": time.strftime("%Y-%m-%d %H:%M:%S"),
    }
    try:
        with _transpose_lock:
            (out_dir / (fid + ".json")).write_text(
                json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    except OSError:
        pass

    result.update({
        "ok": True,
        "id": fid,
        "no": rec.get("source_no") or (str(no).zfill(2) if no else ""),
        "from_tid": tid,
        "title": rec.get("title") or "",
        "download": "/api/transpose/file/%s" % fid,
        "pdf": "/api/transpose/pdf/%s" % fid,
        "preview": preview,
        "key_changes": result.get("key_changes") or [],
    })
    return result, 200


def _transpose_file(handler, fid):
    """把转出来的谱发回去：只给本人，别的账号拿不到。"""
    if not SID_RE.match(str(fid or "")) and not re.match(r"^[A-Za-z0-9_\-]{6,64}$", str(fid or "")):
        return {"error": "文件名不合法"}, 400
    user = _account(handler)
    if not user:
        return {"error": "先登录账号再下载"}, 401
    owner = _owner(handler)
    path = _transpose_dir(owner) / (str(fid) + ".musicxml")
    try:
        target = path.resolve()
        base = _transpose_dir(owner).resolve()
    except OSError:
        return {"error": "文件读不到"}, 404
    if base not in target.parents or not target.is_file():
        return {"error": "没有这份谱"}, 404
    return {"file": target, "name": (str(fid) + ".musicxml")}, 200


# 服务器上能用的排谱程序（MuseScore），把 MusicXML 排成能直接点开看的 PDF。
# 装的是 musescore3 包，二进制叫 mscore3；找不到就退回只给 MusicXML。
_MUSESCORE_BINS = ("mscore3", "musescore3", "mscore", "musescore", "mscore4", "musescore4")
_render_lock = threading.Lock()


def _musescore_bin():
    for name in _MUSESCORE_BINS:
        path = shutil.which(name)
        if path:
            return path
    return ""


def _pdf_ok(path):
    try:
        with open(path, "rb") as fh:
            return fh.read(5) == b"%PDF-"
    except OSError:
        return False


def _transpose_render_pdf(owner, fid):
    """把转好的 MusicXML 排成 PDF，排好就留在旁边复用。

    第一次点下载才排（一份几十秒不出来，不该让"开始转换"跟着卡），
    MuseScore 在服务器上是无头的，得给它 QT_QPA_PLATFORM=offscreen。
    """
    folder = _transpose_dir(owner)
    src = folder / (fid + ".musicxml")
    dst = folder / (fid + ".pdf")
    if not src.is_file():
        return None
    try:
        if dst.is_file() and dst.stat().st_size > 800 \
                and dst.stat().st_mtime >= src.stat().st_mtime and _pdf_ok(dst):
            return dst
    except OSError:
        pass
    exe = _musescore_bin()
    if not exe:
        return None
    part = folder / (fid + ".part.pdf")
    env = dict(os.environ)
    env["QT_QPA_PLATFORM"] = "offscreen"
    env["HOME"] = env.get("HOME") or "/tmp"
    env.pop("DISPLAY", None)
    try:
        with _render_lock:
            subprocess.run([exe, "-o", str(part), str(src)], env=env, timeout=180,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        if part.is_file() and _pdf_ok(part):
            part.replace(dst)
            return dst
    except Exception:  # noqa: BLE001
        pass
    try:
        if part.exists():
            part.unlink()
    except OSError:
        pass
    return None


def _transpose_pdf(handler, fid):
    """下载这份转好的谱的 PDF（能直接点开看的那种）。"""
    if not _account(handler):
        return {"error": "先登录账号再下载"}, 401
    fid = str(fid or "").strip()
    if not _TRANSPOSE_ID_RE.match(fid):
        return {"error": "文件编号不对"}, 400
    owner = _owner(handler)
    path = _transpose_render_pdf(owner, fid)
    if path is None:
        return {"error": "这份暂时排不出 PDF（服务器那边的排谱程序没跑通），"
                         "先下 MusicXML 用打谱软件打开。"}, 503
    # 文件名给英文：中文塞进 Content-Disposition 容易在 Firefox 里变成乱码，
    # 真正好看的中文名由前端 a.download 起。
    return {"file": path, "name": "%s.pdf" % fid}, 200


def _transpose_delete(handler, fid):
    """删掉一份转过的谱：谱面、元信息、PDF、对拍剩的临时文件一起物理删除。

    只认本人目录下、编号格式对得上的文件；别人的 id 传进来也只会 404。
    """
    if not _account(handler):
        return {"error": "先登录账号再删除"}, 401
    fid = str(fid or "").strip()
    if not _TRANSPOSE_ID_RE.match(fid):
        return {"error": "文件编号不对"}, 400
    folder = _transpose_dir(_owner(handler))
    removed = []
    for name in (fid + ".musicxml", fid + ".builtin.musicxml", fid + ".json", fid + ".pdf",
                 fid + ".part.pdf"):
        path = folder / name
        try:
            if path.is_file():
                path.unlink()
                removed.append(name)
        except OSError as exc:
            return {"error": _err("删文件失败：", exc)}, 500
    if not removed:
        return {"error": "没有这份转过的谱"}, 404
    return {"ok": True, "deleted": fid, "files": removed}, 200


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
    """主题权限：
    默认人人可用；极光只能靠爱发电兑换码换（一码一套）；
    青竹/琥珀/暮紫/霁蓝/赤陶 是彩蛋主题，条件到了才出现；
    流光溢彩是最高级（管理员 / 报 Bug 换专属码）。
    主题选择按账号存（users.json 的 theme 字段），一个人换色不影响别人。"""
    try:
        import redeem  # theme_module/redeem.py
        import palette  # theme_module/palette.py
        all_themes = list(palette.THEMES.keys())
        meta = palette.THEME_META
        kind_of = palette.kind_of
    except Exception:  # noqa: BLE001
        all_themes, meta = ["默认"], {}
        kind_of = lambda n: "egg"  # noqa: E731
    if "默认" not in all_themes:
        all_themes = ["默认"] + all_themes

    rights = accounts.theme_rights(user) if user else {"redeem": "", "eggs": [], "aura": False}
    redeem_ok = bool(admin) or bool(rights.get("redeem"))
    aura_ok = bool(aura) or bool(admin) or bool(rights.get("aura"))
    egg_ok = set(rights.get("eggs") or [])

    show, locked = [], []
    for name in all_themes:
        kind = kind_of(name)
        if kind == "retired":
            continue                      # 先收起来的老配色，不进列表也不算隐藏数量
        ok = (kind == "default"
              or (kind == "redeem" and redeem_ok)
              or (kind == "aura" and aura_ok)
              or (kind == "egg" and (admin or name in egg_ok)))
        if ok:
            show.append(name)
        else:
            try:
                import eggs as egg_mod
                hint = egg_mod.rule_hint(name) if kind == "egg" else (
                    "爱发电兑换码解锁" if kind == "redeem" else "报 Bug 换专属码")
            except Exception:  # noqa: BLE001
                hint = "隐藏主题"
            locked.append({"key": name, "label": (meta.get(name) or {}).get("label", name),
                           "kind": kind, "hint": hint})

    if user:
        theme = user.get("theme") or "默认"
    else:
        theme = "默认"
    if theme not in show:
        theme = "默认"
    return {"theme": theme, "unlocked": bool(redeem_ok or egg_ok or aura_ok),
            "admin": bool(admin), "aura": aura_ok,
            "themes": show, "locked": locked,
            "redeem_theme": rights.get("redeem") or "",
            "hidden_count": len(locked)}



# ---------------------------------------------------------------- 跑流水线
def _run_queued_job(job_id, payload, owner="", quota_keys=()):
    """排队线程：先等前面的单子跑完，抢到锁再走正常流水线。

    注意：锁由 _run_pipeline_job 的 finally 释放，这里绝不能再 release 一次，
    否则会放掉别人的锁，变成两条流水线并行（就是这次要解决的问题）。
    """
    global _queue_waiting
    got = False
    try:
        got = _pipeline_lock.acquire(timeout=QUEUE_WAIT_TIMEOUT)
        if got:
            with _lock_meta:
                _lock_owner["token"] = job_id
                _lock_owner["tid"] = threading.get_ident()
    except Exception:  # noqa: BLE001
        got = False
    finally:
        with _queue_lock:
            _queue_waiting = max(0, _queue_waiting - 1)

    if not got:
        # 等了 15 分钟还没轮到：算失败，额度退回，别让用户白扣次数
        for key in quota_keys:
            _quota_refund(key)
        with _jobs_lock:
            job = _jobs.get(job_id)
            if job is not None:
                job.update({"status": "error",
                            "error": "排队太久还没轮到，额度已退回，过会儿再试一次。"})
        return

    _running_job["id"] = job_id
    with _jobs_lock:
        job = _jobs.get(job_id)
        if job is not None:
            job.update({"status": "running", "position": 0})
    try:
        _run_pipeline_job(job_id, payload, owner, quota_keys)
    except Exception as exc:  # noqa: BLE001
        # _run_pipeline_job 自己已经兜过异常了，这里只是双保险，别让锁留在手里
        _release_pipeline(job_id)
        with _jobs_lock:
            job = _jobs.get(job_id)
            if job is not None and job.get("status") not in ("done", "error"):
                job.update({"status": "error", "error": f"{exc}"})


def _run_pipeline_job(job_id, payload, owner="", quota_keys=()):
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
                no_ai=bool(payload.get("no_ai")),
            )
        log.flush()
        if not result:
            # 以前这里会退回上一次的旧结果，页面看起来“识别成功了”，其实什么都没写进历史。
            # 直接报错，前端才会提示失败，不会拿旧曲名糊弄人。
            raise RuntimeError("这次没有产出新结果（HOMR 或 AI 环节没跑通），历史记录也不会新增。"
                               "倒着拍/横着拍会自动转方向重试；仍失败的话把谱子正对镜头、光线匀一点再拍一张。")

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
        # 存一份，下次同一张图直接还结果，不用再跑一遍
        _cache_put(payload.get("_sig"), result)
    except Exception as exc:  # noqa: BLE001
        log.write(f"\n[失败] {exc}\n")
        log.flush()
        for key in quota_keys:
            _quota_refund(key)
        with _jobs_lock:
            _jobs[job_id].update({
                "status": "error",
                "error": str(exc)[:300],
                # 堆栈只在显式打开 MC_SHOW_TRACE=1 时才回给前端，
                # 默认写日志，不往浏览器里吐
                "trace": (traceback.format_exc()[-1200:]
                          if os.environ.get("MC_SHOW_TRACE") == "1" else ""),
            })
    finally:
        _running_job["id"] = None
        _release_pipeline(job_id)
        # 只留最近 20 个任务：按创建时间淘汰，别按 job_id 的随机串淘汰，
        # 否则可能把正在跑的那个删掉，状态更新直接 KeyError。
        with _jobs_lock:
            finished = [(v.get("created", 0), k) for k, v in _jobs.items()
                        if k != job_id and v.get("status") in ("done", "error")]
            for _, old in sorted(finished)[:-15]:
                _jobs.pop(old, None)


def _err(prefix, exc):
    """出错时给前端一句人话 + 一个短错误码，细节只写进服务日志。

    直接把异常字符串回给浏览器等于免费送别人服务器内部结构
    （路径、库名、有时代码里的参数），安全评估里也不允许。
    用户报错时只要报出错误码，我们在 mc.log 里能搜到完整堆栈。
    """
    code = secrets.token_hex(3)
    try:
        stamp = time.strftime("%Y-%m-%d %H:%M:%S")
        with io.open("/home/ubuntu/mc.log", "a", encoding="utf-8") as fp:
            fp.write(f"\n[错误 {code}] {stamp} {prefix} {exc}\n")
            fp.write(traceback.format_exc()[-1500:] + "\n")
    except Exception:  # noqa: BLE001
        pass
    return f"{prefix}服务器这边出了点问题，稍后再试（错误码 {code}）"


# ---------------- 管理操作留痕 ----------------
# 安全评估报告里承诺“处置动作均有记录”，这里按行追加 JSON，方便事后追溯
AUDIT_FILE = VAR_DIR / "admin_audit.log"


def _audit(action, detail, ip=""):
    """管理员处置动作留痕：封禁、解封、删反馈、一键进入都要留一条。"""
    try:
        VAR_DIR.mkdir(parents=True, exist_ok=True)
        rec = {
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
            "action": action,
            "detail": str(detail),
            "ip": str(ip or ""),
        }
        with _bug_lock:
            with open(AUDIT_FILE, "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except OSError:
        pass  # 留痕失败绝不影响主流程


# ---------------- 同一张图不重复跑 ----------------
# 手机重拍、连点两下、网络断了重发，都会把一模一样的图再算一遍。
# 4 核 4G 跑一条流水线要几十秒，这种重复白烧 CPU。按「账号 + 图内容 + 识别参数」
# 存一份结果，命中就直接把上次的结果还回去，一秒钟出结果，也不扣次数。
# 只在同一账号内复用：别人的历史文件夹不能漏出去。
CACHE_DIR = VAR_DIR / "recog_cache"
CACHE_KEEP = 40                    # 最多留 40 份，按时间淘汰
CACHE_MAX_BYTES = 600 * 1024       # 单份结果超过 600KB 就不缓存，别把磁盘写胖


def _cache_key(raw_list, params, owner=""):
    """图内容哈希 + 参数 + 账号：三者任何一个不同都不算同一单。"""
    h = hashlib.sha256()
    for raw in raw_list:
        h.update(str(len(raw)).encode())
        h.update(raw)
    h.update(json.dumps(params, ensure_ascii=False, sort_keys=True).encode("utf-8"))
    h.update(("|" + str(owner or "")).encode("utf-8"))
    return h.hexdigest()


def _cache_get(key):
    if not key:
        return None
    p = CACHE_DIR / f"{key}.json"
    try:
        if not p.exists():
            return None
        if time.time() - p.stat().st_mtime > 7 * 86400:   # 一周前的当过期
            return None
        data = json.loads(p.read_text(encoding="utf-8"))
        res = data.get("result")
        if not isinstance(res, dict) or not res:
            return None
        # 上次只是「识别成功、AI 讲解没连上」的半成品，不能当成品复用：
        # 用户再传同一张图应该是重新讲一遍，而不是把上次那句「没连上」还给他。
        if str(res.get("ai_error") or "").strip():
            return None
        return res
    except (OSError, ValueError, TypeError):
        return None


def _cache_put(key, result):
    if not key or not isinstance(result, dict):
        return
    # AI 讲解失败的半成品不入缓存：否则这张图以后永远拿到「没连上」那条
    if str(result.get("ai_error") or "").strip():
        return
    try:
        blob = json.dumps({"time": time.strftime("%Y-%m-%d %H:%M:%S"), "result": result},
                          ensure_ascii=False)
        if len(blob.encode("utf-8")) > CACHE_MAX_BYTES:
            return
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp = CACHE_DIR / f".{key}.tmp"
        tmp.write_text(blob, encoding="utf-8")
        os.replace(tmp, CACHE_DIR / f"{key}.json")
        files = sorted((f.stat().st_mtime, f) for f in CACHE_DIR.glob("*.json"))
        for _, old in files[:-CACHE_KEEP]:
            try:
                old.unlink()
            except OSError:
                pass
    except OSError:
        pass  # 缓存写不进去就算了，识别结果已经出来了


# ---------------------------------------------------------------- HTTP
class Handler(BaseHTTPRequestHandler):
    server_version = "MaestroCore/1.0"

    def log_message(self, fmt, *args):  # 静默访问日志，终端只留我们自己的提示
        pass

    # ---- 小工具 ----
    def _cors(self):
        """跨域头：只对白名单内的源回；不带 cookie，登录态走 X-MC-Auth。"""
        origin = (self.headers.get("Origin") or "").rstrip("/")
        if origin and origin in ALLOW_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS")
            self.send_header("Access-Control-Allow-Headers",
                             "Content-Type, X-MC-Auth, X-MC-User, X-MC-Session")
            self.send_header("Access-Control-Max-Age", "86400")
            self.send_header("Vary", "Origin")

    def do_OPTIONS(self):
        """跨域预检：带了自定义头（X-MC-Auth）的请求浏览器会先问一句。"""
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self._cors()
        self.end_headers()

    def _send(self, code, body=b"", ctype="application/json; charset=utf-8", extra=None,
              cache="no-store"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self._cors()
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

    def _https(self):
        """这次请求是不是走的 HTTPS（服务在 nginx 后面，看反代给的头）。"""
        proto = (self.headers.get("X-Forwarded-Proto") or "").strip().lower()
        if proto:
            return proto == "https"
        return os.environ.get("MC_COOKIE_SECURE", "") == "1"

    def _json(self, data, code=200):
        self._send(code, data)

    def _body_json(self):
        try:
            n = int(self.headers.get("Content-Length", "0"))
            return json.loads(self.rfile.read(n) or b"{}")
        except (ValueError, json.JSONDecodeError):
            return {}

    # 静态目录只放这些后缀，别的（.py/.json/.txt/备份）一概不给
    STATIC_EXT = {".css", ".js", ".mjs", ".png", ".jpg", ".jpeg", ".webp", ".svg",
                  ".ico", ".gif", ".bmp", ".woff", ".woff2", ".ttf", ".otf",
                  ".mp3", ".ogg", ".wav", ".webm", ".mp4", ".html", ".webmanifest"}

    def _static(self, route):
        """把 URL 映射到 frontend_module 里的文件，越界一律不给。

        以前就是 FRONTEND / route.lstrip("/")，一路 ../.. 能读到服务器上任意文件
        （/assets/../../api_server/api_key.txt 这种）。这里先按段拒绝，再用 resolve()
        确认真的还在前端目录里面，不靠字符串前缀比较（那玩意儿能被 ../ 绕过）。
        """
        raw = urlparse(route).path.lstrip("/")
        if not raw or "\x00" in raw or "\\" in raw:
            return False
        parts = raw.split("/")
        if any(p in ("", ".", "..") for p in parts):     # 空段、. 和 .. 全部拒绝
            return False
        try:
            base = FRONTEND.resolve()
            target = (base / raw).resolve()
        except (OSError, RuntimeError, ValueError):
            return False
        if target != base and base not in target.parents:
            return False
        if target.suffix.lower() not in self.STATIC_EXT:
            return False
        if not target.is_file():
            return False
        return bool(self._file(target))

    def _file(self, path, ctype=None):
        path = pathlib.Path(path)
        try:
            st = path.stat()
            data = path.read_bytes()
        except OSError:
            return False
        suffix = path.suffix.lower()
        ctype = ctype or MIME.get(suffix, "application/octet-stream")

        # 带 ?v= 的静态资源（css/js/图）一年内不用再问服务器；没带版本的还是每次校验，
        # 免得改了文件手机上还拿旧的。
        has_v = "v=" in (urlparse(self.path).query or "")
        if has_v and suffix in CACHE_IMMUTABLE:
            cache = "public, max-age=31536000, immutable"
        else:
            cache = "no-cache"

        body = data
        extra = {}
        accept = (self.headers.get("Accept-Encoding") or "").lower()
        if suffix in CACHE_COMPRESS and len(data) > 1024 and "gzip" in accept:
            key = (str(path), st.st_mtime_ns, len(data))
            cached = _GZ_CACHE.get(key)
            if cached is None:
                cached = gzip.compress(data, compresslevel=6, mtime=0)
                if len(_GZ_CACHE) > 96:
                    _GZ_CACHE.clear()
                _GZ_CACHE[key] = cached
            body = cached
            extra = {"Content-Encoding": "gzip", "Vary": "Accept-Encoding"}

        # 没到期的资源第二次进来只回 304，省流量也省渲染前的等待
        etag = '"%x-%x"' % (st.st_mtime_ns, st.st_size)
        extra["ETag"] = etag
        if etag in (self.headers.get("If-None-Match") or ""):
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", cache)
            self._cors()
            self.end_headers()
            return True

        self._send(200, body, ctype, extra=extra, cache=cache)
        return True

    # ---- 路由 ----
    def do_GET(self):
        if not self._gate():
            return
        if _banned_reply(self):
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
        if route == "/api/fortune":
            # 每日运势：数字由服务端算（日期 + 账号），同一天点多少次都是同一个数
            try:
                import fortune as fortune_mod
                user = _account(self)
                uid = (user or {}).get("id") or "anon"
                n, text, tier = fortune_mod.today(_today(), uid)
                unlocked = []
                if tier == "legend" and user:
                    unlocked = accounts.egg_event(user.get("id"), "fortune100")
                fresh = accounts.verify_token(_token(self))
                return self._json({
                    "n": n, "text": text, "tier": tier,
                    "unlocked": unlocked,
                    "themes": theme_state(admin=accounts.is_admin(fresh), user=fresh,
                                          aura=accounts.is_aura(fresh)),
                })
            except Exception as exc:  # noqa: BLE001
                return self._json({"error": _err("运势算不出来：", exc)}, 500)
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
            acct = _account(self)
            uk = ("id_" + str(acct.get("id"))) if acct else _user_key(self)
            used, left = _quota_check(uk)
            return self._json({"used": used, "left": left, "limit": DAILY_LIMIT, "today": _today()})
        if route == "/api/sponsors":
            data = _load_json(VAR_DIR / "sponsors.json", {"sponsors": []})
            return self._json(data or {"sponsors": []})
        if route == "/api/redeem/list":
            user = _account(self)
            if not user or not accounts.is_admin(user):
                return self._json({"ok": False, "msg": "只有管理员能看发码记录"}, 403)
            try:
                import redeem
                return self._json({"ok": True, "list": redeem.issued_list()})
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": str(exc)}, 500)
        if route == "/api/account/notice":
            # 自己那条待展示的提示（目前只有“管理员来巡查了”）。
            # 取一次就清掉，读完不会再弹第二遍。
            try:
                user = accounts.verify_token(_token(self))
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": _err("账号服务出错：", exc)}, 500)
            if not user:
                return self._json({"ok": False, "logged_in": False})
            return self._json({"ok": True, "logged_in": True,
                               "notice": accounts.take_notice(user)})
        if route == "/api/account/me":
            try:
                pass  # accounts 已在模块顶部导入
                user = accounts.verify_token(_token(self))
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": _err("账号服务出错：", exc)}, 500)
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
        if route == "/api/transpose/list":
            data, code = _transpose_list(self)
            return self._json(data, code)
        if route == "/api/transpose/source":
            qs = parse_qs(urlparse(self.path).query)
            no = ((qs.get("no") or [""])[0] or "").strip()
            tid = ((qs.get("tid") or [""])[0] or "").strip()
            data, code = _transpose_source(self, no, tid)
            return self._json(data, code)
        if route.startswith("/api/transpose/file/"):
            fid = route.rsplit("/", 1)[-1]
            data, code = _transpose_file(self, fid)
            if data.get("file") is not None:
                try:
                    raw = data["file"].read_bytes()
                except OSError:
                    return self._json({"error": "文件读不到"}, 404)
                return self._send(200, raw, "application/xml; charset=utf-8",
                                  extra={"Content-Disposition":
                                         'attachment; filename="%s"' % data.get("name")})
            return self._json(data, code)
        if route.startswith("/api/transpose/pdf/"):
            fid = route.rsplit("/", 1)[-1]
            data, code = _transpose_pdf(self, fid)
            if data.get("file") is not None:
                try:
                    raw = data["file"].read_bytes()
                except OSError:
                    return self._json({"error": "文件读不到"}, 404)
                return self._send(200, raw, "application/pdf",
                                  extra={"Content-Disposition":
                                         'attachment; filename="%s"' % data.get("name")})
            return self._json(data, code)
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
            if not job:
                return self._json({"error": "任务不存在"}, 404)
            owner_of_job = job.get("owner") or ""
            req_owner = _owner(self)
            if owner_of_job and req_owner != owner_of_job:
                return self._json({"error": "任务不存在"}, 404)

            # 排队位置要现算：以前是下单那一刻写死的 position，
            # 前面的人跑完了也不改，排在后面的人永远看到“前面还有 3 个”，
            # 以为卡死了，就反复刷/反复重传。
            if job.get("status") == "queued":
                created = job.get("created") or 0
                ahead = 0
                with _jobs_lock:
                    for k, v in _jobs.items():
                        if k == job_id or v.get("status") != "queued":
                            continue
                        if (v.get("created") or 0) < created:
                            ahead += 1
                job["position"] = ahead + (1 if _running_job["id"] else 0) + 1

            # 进度日志只给尾巴：HOMR 一次能刷几 MB，整包塞给手机，
            # 每 1.2 秒一轮，流量和内存都白烧。真要看全程就带 ?full=1。
            qs = parse_qs(urlparse(self.path).query)
            want_full = (qs.get("full") or [""])[0] in ("1", "true", "yes")
            if not want_full and job.get("status") not in ("done",):
                log = job.get("log") or ""
                if len(log) > 6000:
                    job["log"] = "…（省略前 " + str(len(log) - 6000) + " 字）\n" + log[-6000:]
            job.pop("trace", None)
            return self._json(job)

        # ---- 管理员：用户管理面板（只有管理员能调，普通账号一律 403）----
        if route == "/api/admin/users":
            user = _account(self)
            if not user or not accounts.is_admin(user):
                return self._json({"ok": False, "msg": "只有管理员能看用户列表"}, 403)
            users = accounts.list_users()
            # 每人带一份“现在在不在线、在哪个页面、多久前动过”
            for u in users:
                u["live"] = _presence_of(u.get("id"))
            return self._json({"ok": True, "users": users, "count": len(users)})

        if route == "/api/admin/user/history":
            user = _account(self)
            if not user or not accounts.is_admin(user):
                return self._json({"ok": False, "msg": "只有管理员能看别人的记录"}, 403)
            qs = parse_qs(urlparse(self.path).query)
            uid = (qs.get("id") or [""])[0].strip()
            if not uid:
                return self._json({"ok": False, "msg": "缺少账号 id"}, 400)
            known = [u for u in accounts.list_users() if u.get("id") == uid]
            if not known:
                return self._json({"ok": False, "msg": "没有这个账号"}, 404)
            owner = "acct_" + uid
            owned = _sess_folders(owner) or []
            recs = [r for r in _index_records() if (r.get("folder") or "") in owned]
            recs.sort(key=lambda r: int(r.get("index") or 0), reverse=True)
            slim = []
            for r in recs:
                slim.append({
                    "index": r.get("index"),
                    "folder": r.get("folder"),
                    "title": r.get("title") or r.get("name") or "",
                    "created": r.get("created") or r.get("time") or "",
                    "instrument": r.get("instrument") or "",
                })
            # 管理员看谁的记录，就给谁留一句“管理员来巡查了”：
            # 对方页面开着（在线）二十秒内就会收到，人不在线就等他下次进来看到。
            # 看管理员自己的号不用发。
            if not accounts.is_admin(known[0]):
                accounts.push_notice(uid, "管理员来巡查了")
            return self._json({"ok": True, "user": known[0], "list": slim, "count": len(slim)})

        if route in ("/api/bug/list", "/api/report_bug/list"):
            # 反馈列表：只给管理员；普通账号一律 403，不会有任何泄露
            user = _account(self)
            if not user or not accounts.is_admin(user):
                return self._json({"ok": False, "msg": "只有管理员能看反馈列表"}, 403)
            data = _bug_read()
            items = sorted(data["bugs"], key=lambda b: str(b.get("created") or ""), reverse=True)
            return self._json({"ok": True, "list": items, "count": len(items)})

        if route.startswith("/assets/"):
            if self._static(route):
                return
            return self._json({"error": "not found"}, 404)

        # 其它 .html 直接给文件
        if route.endswith(".html"):
            if self._static(route):
                return
        self._json({"error": "not found", "path": route}, 404)

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        global _queue_waiting
        route = urlparse(self.path).path

        if not self._gate():
            return
        if _banned_reply(self):
            return

        if route == "/api/account/me":
            try:
                pass  # accounts 已在模块顶部导入
                user = accounts.verify_token(_token(self))
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": _err("账号服务出错：", exc)}, 500)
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

        if route == "/api/captcha/issue":
            # 发一道滑块题：前端画出轨道，人拖到最右再回调 verify
            ip = _client_ip(self)
            sid, cookie = _sid_of(self)
            extra = {"Set-Cookie": cookie} if cookie else None
            return self._send(200, dict(_captcha_issue(ip, sid), ok=True), extra=extra)

        if route == "/api/captcha/verify":
            ip = _client_ip(self)
            sid, cookie = _sid_of(self)
            payload = self._body_json()
            res = _captcha_verify(payload.get("id"), ip, sid,
                                  payload.get("elapsed_ms"), payload.get("done"),
                                  payload.get("points"))
            extra = {"Set-Cookie": cookie} if cookie else None
            return self._send(200 if res.get("ok") else 403, res, extra=extra)

        if route == "/api/account/register":
            payload = self._body_json()
            # 人机验证谁都得过（管理员也不例外）；限流也是，只是管理员额度更宽
            ip = _client_ip(self)
            if not _login_rate_allow(ip, payload.get("username")):
                return self._json({"ok": False, "msg": "操作过于频繁，请稍后再试",
                                   "rate_limited": True}, 429)
            ok, why = _captcha_consume(payload.get("captcha_token"),
                                       ip, _sid_of(self)[0])
            if not ok:
                return self._json({"ok": False, "msg": why, "need_captcha": True}, 403)
            try:
                res = accounts.register(payload.get("username"), payload.get("password"),
                                     ip=_client_ip(self))
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": _err("注册出错：", exc)}, 500)
            if not res.get("ok"):
                return self._json(res, 400)
            return self._send(200, res, extra={"Set-Cookie": accounts_token_cookie(res.get("token"), self._https())})

        if route == "/api/account/login":
            payload = self._body_json()
            # 人机验证谁都得过（管理员也不例外）；限流也是，只是管理员额度更宽
            ip = _client_ip(self)
            if not _login_rate_allow(ip, payload.get("username")):
                return self._json({"ok": False, "msg": "操作过于频繁，请稍后再试",
                                   "rate_limited": True}, 429)
            ok, why = _captcha_consume(payload.get("captcha_token"),
                                       ip, _sid_of(self)[0])
            if not ok:
                return self._json({"ok": False, "msg": why, "need_captcha": True}, 403)
            try:
                res = accounts.login(payload.get("username"), payload.get("password"),
                                  ip=_client_ip(self))
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": _err("登录出错：", exc)}, 500)
            if not res.get("ok"):
                if res.get("banned"):
                    return self._json(res, 403)
                return self._json(res, 429 if res.get("locked") else 400)
            return self._send(200, res, extra={"Set-Cookie": accounts_token_cookie(res.get("token"), self._https())})

        if route == "/api/account/switch":
            # 本机切换账号：凭之前存下的令牌换回来，不用再输密码，
            # 但要过一道人机验证（谁切换都得拖，不设白名单）
            payload = self._body_json()
            user = accounts.verify_token(payload.get("token"))
            if not user:
                return self._json({"ok": False, "msg": "这个账号的登录已经失效了，重新输一次密码就行"}, 401)
            ok, why = _captcha_consume(payload.get("captcha_token"),
                                       _client_ip(self), _sid_of(self)[0])
            if not ok:
                return self._json({"ok": False, "msg": why, "need_captcha": True}, 403)
            # 返回刚才用来切换的那一枚，别把别处最新的一枚塞回给前端
            res = accounts._public(user, (payload.get("token") or "").strip())
            return self._send(200, res, extra={"Set-Cookie": accounts_token_cookie(res.get("token"), self._https())})

        if route == "/api/account/password":
            # 改密码：本人登录着 + 原密码对才改；改完全端旧令牌作废，只给自己发一枚新的
            user = _account(self)
            if not user:
                return self._json({"ok": False, "msg": "先登录再改密码"}, 401)
            ip = _client_ip(self)
            if not _rate_allow(ip):
                return self._json({"ok": False, "msg": "操作过于频繁，请稍后再试",
                                   "rate_limited": True}, 429)
            payload = self._body_json()
            try:
                res = accounts.change_password(user.get("id"),
                                               payload.get("old"), payload.get("new"))
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": _err("改密码出错：", exc)}, 500)
            if not res.get("ok"):
                return self._json(res, 400)
            return self._send(200, res,
                              extra={"Set-Cookie": accounts_token_cookie(res.get("token"), self._https())})

        if route == "/api/account/logout":
            try:
                pass  # accounts 已在模块顶部导入
                accounts.logout(_token(self))
            except Exception:  # noqa: BLE001
                pass
            return self._send(200, {"ok": True},
                              extra={"Set-Cookie": accounts_clear_cookie(self._https())})

        if route == "/api/account/logout_all":
            # 退出全部设备：把这个账号的所有会话都撤掉（含当前这台），都要重登
            user = _account(self)
            if not user:
                return self._json({"ok": False, "msg": "先登录再操作"}, 401)
            try:
                res = accounts.logout_all(user.get("id"))
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": _err("退出出错：", exc)}, 500)
            return self._send(200, res,
                              extra={"Set-Cookie": accounts_clear_cookie(self._https())})

        if route == "/api/account/delete":
            # 注销账号：本人登录着 + 密码对才执行；动作写进审计日志再删，
            # 保证“账号删了但这次操作还查得到”这句承诺站得住
            user = _account(self)
            if not user:
                return self._json({"ok": False, "msg": "先登录再注销"}, 401)
            payload = self._body_json()
            ip = _client_ip(self)
            try:
                res = accounts.delete_user(user.get("id"), payload.get("password"), ip=ip)
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": _err("注销出错：", exc)}, 500)
            if not res.get("ok"):
                return self._json(res, 400)
            _audit("account_delete", f'{res.get("name") or ""}|{res.get("id") or ""}', ip)
            return self._send(200, res,
                              extra={"Set-Cookie": accounts_clear_cookie(self._https())})

        if route == "/api/transpose":
            data, code = _transpose_generate(self, self._body_json())
            return self._json(data, code)

        if route == "/api/transpose/delete":
            # 历史页「转换历史」里的垃圾桶：动画先播完，再过来做物理删除
            payload = self._body_json()
            data, code = _transpose_delete(self, payload.get("id") or payload.get("fid"))
            return self._json(data, code)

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
                return self._json({"error": _err("删文件失败：", exc)}, 500)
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
            # 管理员是自己人，不在免费次数这套规则里，直接放行（也不记他的账）
            acct = _account(self)
            skip_quota = bool(acct and accounts.is_admin(acct))
            # 登录了按账号记额度，和聊天接口用同一个桶；没登录才退回会话/IP
            uk = ("id_" + str(acct.get("id"))) if acct else _user_key(self)
            ipk = _ip_key(self)
            if not skip_quota:
                used, left = _quota_check(uk)
                if left <= 0:
                    return self._json({
                        "error": f"今天的免费次数用完了（每天 {DAILY_LIMIT} 次），明天再来；赞助后提升额度。",
                        "used": used, "left": 0, "limit": DAILY_LIMIT,
                    }, 429)
                ip_left = _quota_check(ipk)[1]
                if ip_left <= 0:
                    return self._json({
                        "error": f"这台设备今天识别了 {DAILY_LIMIT} 次，先歇一歇；赞助后提升额度。",
                        "left": 0, "limit": DAILY_LIMIT,
                    }, 429)

            # 顺手清三天前的上传原图，放后台线程，不拖慢这次请求
            threading.Thread(target=_prune_uploads, daemon=True).start()

            # 每个账号/会话一个目录：uploads/<owner>/<时间戳>/，多人同时用不会互相覆盖
            images = []
            raws = []          # 原始字节，用来算“这张图是不是见过”
            base = ROOT / "temp_debug" / "uploads"
            upload_dir = base / owner / _stamp() if owner else base / _stamp()
            for idx, item in enumerate(payload.get("images_data") or [], start=1):
                data = (item.get("data") or "").split(",", 1)[-1]
                name = os.path.basename(item.get("name") or f"page{idx}.png")
                if not data:
                    continue
                upload_dir.mkdir(parents=True, exist_ok=True)
                # 先按真实文件头判格式，别信文件名：
                # 手机相册里 HEIC 改名成 .jpg、或者扩展名干脆没有，都可能发生。
                # 以前一律按后缀存、认不出就给 .png，OpenCV 一读就报“格式不支持”，
                # 用户只看到一串看不懂的英文。
                try:
                    raw = base64.b64decode(data + "=" * (-len(data) % 4))
                except (ValueError, OSError, TypeError) as exc:
                    return self._json({"error": f"第 {idx} 张图片没法解码，换一张试试（支持 JPG / PNG / WEBP）"}, 400)
                real = _sniff_image(raw)
                if not real:
                    return self._json({
                        "error": f"第 {idx} 张不是常见图片格式（可能是 iPhone 的 HEIC/HEIF）。"
                                 "在相册里选“拷贝为 JPG”或截个屏再传。"
                    }, 400)
                # 文件名只用页码 + 真实扩展名，不带中文：HOMR 的 OpenCV 读不了中文路径，
                # 手机相册里「谱子第一页.jpg」这种名字会直接让它报格式不支持。
                target = upload_dir / f"{idx:02d}{real}"
                try:
                    target.write_bytes(raw)
                except OSError as exc:
                    return self._json({"error": _err(f"第 {idx} 张图片存不下：", exc)}, 500)
                images.append(str(target))
                raws.append(raw)

            # 老接口允许直接传服务器上的绝对路径（桌面助手用），但只认 uploads 里的，
            # 免得有人拿这个去探服务器上别的文件。
            for p in (payload.get("images") or []):
                try:
                    if not os.path.exists(p):
                        continue
                    if ROOT not in pathlib.Path(os.path.abspath(p)).parents:
                        continue
                except (OSError, TypeError, ValueError):
                    continue
                images.append(p)
            if (payload.get("images_data") or payload.get("images")) and not images:
                return self._json({"error": "给的图片都不可用"}, 400)
            # 关键：把落好的路径写回 payload，否则流水线拿不到图，会退回根目录的 test.png
            payload["images"] = images

            # 同一账号把一模一样的图再发一次（重发、连点、网络断了重试）：
            # 直接还上次的结果，不占流水线、不扣次数。别人的结果不会复用（owner 进了哈希）。
            sig = _cache_key(raws, {
                "tempo": payload.get("tempo") or "",
                "instrument": payload.get("instrument") or "",
                "provider": payload.get("provider") or "",
                "title": payload.get("title") or "",
                "role": payload.get("role") or "",
                # 只识别不讲解的单子跟带讲解的单子不是一回事，不能互相复用
                "no_ai": "1" if payload.get("no_ai") else "",
            }, owner) if raws else None      # 走服务器路径的老接口没有字节可比，不做复用
            hit = _cache_get(sig)
            if hit:
                cached_job = uuid.uuid4().hex[:8]
                with _jobs_lock:
                    _jobs[cached_job] = {"status": "done", "log": "", "error": None,
                                         "result": hit, "owner": owner,
                                         "created": time.time(), "cached": True}
                print(f"[复用] {cached_job} 同一张图之前识别过，跳过流水线")
                return self._json({"job": cached_job, "status": "done", "cached": True,
                                   "message": "这张图之前识别过，直接用上次的结果"})
            payload["_sig"] = sig

            # 真要开工了，才原子地占一次额度（检查+扣减同一把锁，并发刷不爆）
            if not skip_quota:
                ok, used, left, blocked = _quota_reserve((uk, ipk))
                if not ok:
                    who = "这台设备" if blocked == ipk else "这个账号"
                    return self._json({
                        "error": f"{who}今天已经识别 {DAILY_LIMIT} 次了，先歇一歇；赞助后提升额度。",
                        "used": used, "left": 0, "limit": DAILY_LIMIT,
                    }, 429)

            # 同一时间只允许一条流水线在跑：先试着直接抢锁
            # 抢不到先判一下是不是上一单没放干净的“脏锁”，脏锁清掉再抢一次
            job_id = uuid.uuid4().hex[:8]
            got_lock = _acquire_pipeline(job_id)
            if not got_lock and _pipeline_orphaned():
                _clear_orphan_lock()
                got_lock = _acquire_pipeline(job_id)

            # 真有人还在跑：不拒绝，挂进队列慢慢等（4核4G 并行两条基本等于卡死）
            if not got_lock:
                with _queue_lock:
                    if _queue_waiting >= QUEUE_MAX:
                        if not skip_quota:
                            _quota_refund(uk)
                            _quota_refund(ipk)
                        return self._json({
                            "status": "busy",
                            "error": f"排队的人太多了（已经有 {QUEUE_MAX} 个人在等），过几分钟再来。",
                        }, 503)
                    _queue_waiting += 1
                    position = _queue_waiting + 1        # +1 是正在跑的那单，用户看得懂
                with _jobs_lock:
                    _jobs[job_id] = {"status": "queued", "log": "", "error": None, "result": None,
                                     "owner": owner, "created": time.time(), "position": position}
                try:
                    threading.Thread(target=_run_queued_job,
                                     args=(job_id, payload, owner, (uk, ipk)), daemon=True).start()
                except Exception as exc:  # noqa: BLE001
                    with _queue_lock:
                        _queue_waiting = max(0, _queue_waiting - 1)
                    _quota_refund(uk)
                    _quota_refund(ipk)
                    with _jobs_lock:
                        _jobs[job_id].update({"status": "error", "error": f"排队失败：{exc}"})
                    return self._json({"status": "error", "error": _err("排队失败：", exc)}, 500)
                print(f"[队列] {job_id} 排队第 {position} 位（前面 {_queue_waiting} 个在等）")
                return self._json({"job": job_id, "status": "queued",
                                   "position": position, "message": QUEUE_MSG})

            # 抢到了，立刻跑（额度在抢锁之前已经占好了）
            _running_job["id"] = job_id
            with _jobs_lock:
                _jobs[job_id] = {"status": "running", "log": "", "error": None, "result": None,
                                 "owner": owner, "created": time.time()}
            try:
                th = threading.Thread(target=_run_pipeline_job,
                                      args=(job_id, payload, owner, (uk, ipk)), daemon=True)
                th.start()
                # 锁是从请求线程手里接过去的，把持有者改成真正跑流水线的线程，
                # 不然请求一返回，这边就会被判成“脏锁”
                with _lock_meta:
                    if _lock_owner.get("token") == job_id:
                        _lock_owner["tid"] = th.ident
            except Exception as exc:  # noqa: BLE001
                # 线程都没起来：把刚扣的额度退回去，锁也放掉
                _quota_refund(uk)
                _quota_refund(ipk)
                _running_job["id"] = None
                _release_pipeline(job_id)
                with _jobs_lock:
                    _jobs[job_id].update({"status": "error", "error": f"任务启动失败：{exc}"})
                return self._json({"error": _err("任务启动失败：", exc)}, 500)
            return self._json({"job": job_id, "status": "running"})

        if route == "/api/chat":
            # 这个接口以前谁都能调：不登录、system 还能自己写，
            # 等于把模型 Key 挂在公网上当免费代理。现在必须登录账号。
            acct = _account(self)
            if not acct:
                return self._json({"error": "先登录账号再用这个功能"}, 401)
            payload = self._body_json()
            user = (payload.get("user") or "").strip()[:3000]
            # system 固定，不接受前端自定义（自定义就等于能拿它当通用模型用）
            system = "你是乐队指导老师，说话短、具体、能直接照着练。用中文。"
            provider = (payload.get("provider") or "deepseek").strip().lower()
            if provider not in ("doubao", "deepseek"):
                provider = "deepseek"
            if not user:
                return self._json({"error": "没有内容"}, 400)

            uk_ = "id_" + str(acct.get("id") or "?")
            ipk_ = _ip_key(self)
            ok, used, left, blocked = _quota_reserve((uk_, ipk_))
            if not ok:
                who = "这台设备" if blocked == ipk_ else "你"
                return self._json({
                    "error": f"{who}今天的免费次数用完了（每天 {DAILY_LIMIT} 次），明天再来；赞助后提升额度。",
                    "used": used, "left": 0, "limit": DAILY_LIMIT,
                }, 429)

            try:
                from providers import ask_model
                text = ask_model(provider, system, user)
            except Exception as exc:  # noqa: BLE001
                _quota_refund(uk_)
                _quota_refund(ipk_)
                return self._json({"error": _err("模型调用失败：", exc)}, 502)

            # 粗略记账：模型没回 usage，就按字数估（中文约 1.6 字/token）
            _quota_add_tokens(uk_, int((len(user) + len(text)) / 1.6))
            used, left = _quota_check(uk_)
            return self._json({"text": text, "used": used, "left": left, "limit": DAILY_LIMIT})

        if route == "/api/usage":
            acct = _account(self)
            uk = ("id_" + str(acct.get("id"))) if acct else _user_key(self)
            used, left = _quota_check(uk)
            return self._json({"used": used, "left": left, "limit": DAILY_LIMIT, "today": _today()})

        if route == "/api/redeem":
            # 普通账号想解锁隐藏主题，只能拿爱发电兑换码来换（按账号记，不影响别人）
            payload = self._body_json()
            if not isinstance(payload, dict):
                payload = {}
            # code 可能是数字/对象/null：先统一转字符串再 strip，
            # 不然 .strip() 直接抛 AttributeError，接口变 500（R6 复核提醒）
            code = str(payload.get("code") or "").strip()
            user = _account(self)
            if not user:
                return self._json({"ok": False, "msg": "先登录账号再兑换"}, 401)
            norm = (code or "").strip().upper().replace(" ", "")
            # 空码直接拒：BUG_HUNTER_CODE 没配时是空字符串，"" == "" 会让人白拿最高主题
            if not norm:
                return self._json({"ok": False, "msg": "请输入兑换码"}, 400)
            ip = _client_ip(self)
            fkey = f"{user.get('id')}:{ip}"
            now_ts = time.time()
            with _redeem_lock:
                rec = _redeem_fails.get(fkey)
                if rec and now_ts - rec[0] > REDEEM_FAIL_WINDOW:
                    rec = None
                if rec and rec[1] >= REDEEM_FAIL_MAX:
                    left_sec = int(REDEEM_FAIL_WINDOW - (now_ts - rec[0]))
                    return self._json({"ok": False, "msg": f"试错太多次，{max(1, left_sec // 60)} 分钟后再来"}, 429)
            def _mark_fail():
                with _redeem_lock:
                    rec = _redeem_fails.get(fkey)
                    if not rec or now_ts - rec[0] > REDEEM_FAIL_WINDOW:
                        _redeem_fails[fkey] = [now_ts, 1]
                    else:
                        rec[1] += 1
            bug_code = accounts.BUG_HUNTER_CODE
            if bug_code and hmac.compare_digest(norm, bug_code):   # Bug 猎人码（一次性，绑账号）
                ok, msg = accounts.unlock_aura(user.get("id"))
                fresh = accounts.verify_token(_token(self))
                if not ok:
                    _mark_fail()
                    return self._json({"ok": False, "msg": msg}, 400)
                with _redeem_lock:
                    _redeem_fails.pop(fkey, None)
                return self._json({"ok": True, "msg": msg,
                                   **theme_state(admin=accounts.is_admin(fresh), user=fresh,
                                                 aura=accounts.is_aura(fresh))})
            try:
                import redeem
                ok, msg = redeem.verify(code)
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": _err("兑换失败：", exc)}, 500)
            if not ok:
                _mark_fail()
                return self._json({"ok": False, "msg": msg or "兑换码不对"}, 400)
            # 管理员在设置页发的一次性码：用过就作废
            try:
                ok2, msg2 = redeem.consume(code, user.get("id"))
                if not ok2:
                    _mark_fail()
                    return self._json({"ok": False, "msg": msg2}, 400)
            except Exception:
                pass
            with _redeem_lock:
                _redeem_fails.pop(fkey, None)
            # 一个码只换「极光」这一套，其它主题要靠彩蛋
            accounts.unlock_redeem_theme(user.get("id"))
            accounts.set_theme(user.get("id"), accounts.REDEEM_THEME)
            fresh = accounts.verify_token(_token(self))
            return self._json({"ok": True, "msg": f"兑换成功：{accounts.REDEEM_THEME} 已解锁并切换",
                               **theme_state(admin=accounts.is_admin(fresh), user=fresh,
                                             aura=accounts.is_aura(fresh))})

        if route == "/api/redeem/issue":
            # 管理员发码：一次生成一批，一码一用
            user = _account(self)
            if not user or not accounts.is_admin(user):
                return self._json({"ok": False, "msg": "只有管理员能发兑换码"}, 403)
            payload = self._body_json()
            try:
                import redeem
                res = redeem.issue(int(payload.get("count") or 100), payload.get("note") or "")
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "msg": _err("生成失败：", exc)}, 500)
            return self._json({"ok": True, "codes": res.get("codes") or [],
                               "batch": res.get("batch") or "",
                               "count": len(res.get("codes") or [])})

        if route == "/api/theme":
            # 切换主题：解锁过的人（管理员 / 兑换码）才能换，且只改自己的账号
            payload = self._body_json()
            user = _account(self)
            if not user:
                return self._json({"error": "先登录再换主题"}, 401)
            name = (payload.get("theme") or "默认").strip() or "默认"
            fresh = accounts.verify_token(_token(self))
            st = theme_state(admin=accounts.is_admin(fresh), user=fresh,
                             aura=accounts.is_aura(fresh))
            if name != "默认" and name not in (st.get("themes") or []):
                return self._json({"error": "这套主题还没解锁（兑换码 / 彩蛋）"}, 403)
            accounts.set_theme(user.get("id"), name)
            fresh = accounts.verify_token(_token(self))
            return self._json(theme_state(admin=accounts.is_admin(fresh), user=fresh,
                                          aura=accounts.is_aura(fresh)))

        if route == "/api/egg":
            # 彩蛋事件：前端把“发生过什么”报上来，条件在 theme_module/eggs.py 里判
            payload = self._body_json()
            user = _account(self)
            if not user:
                return self._json({"ok": True, "unlocked": []})   # 没登录就不记进度
            event = (payload.get("event") or "").strip()
            extra = payload.get("extra") if isinstance(payload.get("extra"), dict) else {}
            if not event:
                return self._json({"ok": False, "msg": "缺少事件名"}, 400)
            gained = accounts.egg_event(user.get("id"), event, extra)
            fresh = accounts.verify_token(_token(self))
            return self._json({"ok": True, "gained": gained,
                               **theme_state(admin=accounts.is_admin(fresh), user=fresh,
                                             aura=accounts.is_aura(fresh))})

        if route in ("/api/report_bug", "/api/bug/report"):
            # 提交一条 Bug 反馈：登录不登录都能提（未登录记这台浏览器的 session）
            try:
                clen = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                clen = 0
            if clen > 64 * 1024:                     # 一篇小作文也用不了这么多，挡住灌数据的
                return self._json({"ok": False, "msg": "内容太长，精简一下再提交"}, 413)

            payload = self._body_json()
            if not isinstance(payload, dict):
                return self._json({"ok": False, "msg": "请求格式不对"}, 400)

            kind = str(payload.get("type") or "").strip()
            title = " ".join(str(payload.get("title") or "").split())
            content = str(payload.get("content") or "").strip()
            contact = str(payload.get("contact") or "").strip()

            if kind not in BUG_TYPES:
                return self._json({"ok": False, "msg": "请选择反馈类型"}, 400)
            if not title:
                return self._json({"ok": False, "msg": "标题不能为空"}, 400)
            if len(title) > BUG_TITLE_MAX:
                return self._json({"ok": False, "msg": f"标题最多 {BUG_TITLE_MAX} 个字"}, 400)
            if not content:
                return self._json({"ok": False, "msg": "详细内容不能为空"}, 400)
            if len(content) > BUG_CONTENT_MAX:
                return self._json({"ok": False, "msg": f"详细内容最多 {BUG_CONTENT_MAX} 个字"}, 400)
            if len(contact) > BUG_CONTACT_MAX:
                return self._json({"ok": False, "msg": f"联系方式最多 {BUG_CONTACT_MAX} 个字"}, 400)

            ip = _client_ip(self) or "?"
            wait = _bug_ip_allow(ip)
            if wait:
                mins = max(1, int(wait // 60) + (1 if wait % 60 else 0))
                return self._json({"ok": False, "msg": f"提交太频繁，同一个 IP 10 分钟只能提一条，{mins} 分钟后再来",
                                   "wait": wait}, 429)

            user = _account(self)
            item = {
                "id": "bug_" + uuid.uuid4().hex[:12],
                "user_id": str((user or {}).get("id") or ""),
                "username": str((user or {}).get("name") or ""),
                "owner": _owner(self),
                "type": kind,
                "type_label": BUG_TYPES[kind],
                "title": title,
                "content": content,
                "contact": contact,
                "ip": ip,
                "ua": (self.headers.get("User-Agent") or "")[:200],
                "created": time.strftime("%Y-%m-%d %H:%M:%S"),
                "status": "未处理",
            }
            try:
                with _bug_lock:
                    data = _bug_read()
                    data["bugs"].append(item)
                    _bug_write(data)
            except OSError as exc:
                _bug_ip_release(ip)                   # 没存进去就别占着这次机会
                return self._json({"ok": False, "msg": _err("保存失败：", exc)}, 500)
            return self._json({"ok": True, "id": item["id"], "msg": "收到，谢谢反馈"})

        if route in ("/api/bug/resolve", "/api/report_bug/resolve"):
            # 管理员标记：status 只有“未处理 / 已修复”两种
            user = _account(self)
            if not user or not accounts.is_admin(user):
                return self._json({"ok": False, "msg": "只有管理员能改反馈状态"}, 403)
            payload = self._body_json()
            bid = str(payload.get("id") or "").strip()
            if not bid:
                return self._json({"ok": False, "msg": "缺少反馈 id"}, 400)
            status = "未处理" if str(payload.get("status") or "") == "未处理" else "已修复"
            try:
                with _bug_lock:
                    data = _bug_read()
                    target = None
                    for b in data["bugs"]:
                        if str(b.get("id") or "") == bid:
                            target = b
                            break
                    if target is None:
                        return self._json({"ok": False, "msg": "没有这条反馈"}, 404)
                    target["status"] = status
                    target["fixed_at"] = time.strftime("%Y-%m-%d %H:%M:%S") if status == "已修复" else ""
                    _bug_write(data)
            except OSError as exc:
                return self._json({"ok": False, "msg": _err("保存失败：", exc)}, 500)
            return self._json({"ok": True, "id": bid, "status": status})

        # ---- 在线心跳：任何登录账号都能报，报完管理员面板就能看到他在干嘛 ----
        if route == "/api/presence":
            me = _account(self)
            if not me:
                return self._json({"ok": False}, 401)
            payload = self._body_json()
            _presence_touch(
                me,
                page=str(payload.get("page") or ""),
                activity=str(payload.get("activity") or ""),
                ip=_client_ip(self),
            )
            return self._json({"ok": True})

        # ---- 管理员：一键进入某人账户 ----
        if route == "/api/admin/user/login":
            me = _account(self)
            if not me or not accounts.is_admin(me):
                return self._json({"ok": False, "msg": "只有管理员能进别人的账户"}, 403)
            payload = self._body_json()
            uid = str(payload.get("id") or "").strip()
            if not uid:
                return self._json({"ok": False, "msg": "缺少账号 id"}, 400)
            res = accounts.login_as(uid)
            if not res.get("ok"):
                return self._json(res, 400)
            # 对方在线的话，二十秒内会看到；不在线就等他下次进来看到
            if not res.get("admin"):
                live = _presence_of(uid)
                tip = "管理员正在你的账户里查看"
                if live.get("online"):
                    tip = "管理员来巡查了，正在你的账户里查看"
                accounts.push_notice(uid, tip)
            _presence_touch(me, page="admin", activity="进入了 " + res.get("name", "") + " 的账户")
            _audit("impersonate", uid, _client_ip(self))
            return self._json(res)

        # ---- 管理员：封禁 / 解封账号 ----
        if route in ("/api/admin/user/ban", "/api/admin/user/unban"):
            me = _account(self)
            if not me or not accounts.is_admin(me):
                return self._json({"ok": False, "msg": "只有管理员能操作账号"}, 403)
            payload = self._body_json()
            uid = str(payload.get("id") or "").strip()
            if uid and uid == str(me.get("id") or ""):
                return self._json({"ok": False, "msg": "不能封禁自己"}, 400)
            banned = True if route.endswith("/ban") else False
            if isinstance(payload.get("banned"), bool):
                banned = payload["banned"]
            res = accounts.set_banned(uid, banned)
            if res.get("ok"):
                _audit("ban" if banned else "unban", uid,
                       _client_ip(self))
            return self._json(res, 200 if res.get("ok") else 400)

        if route in ("/api/bug/delete", "/api/report_bug/delete"):
            # 管理员删除一条反馈（只此一处会真删，前端会二次确认）
            user = _account(self)
            if not user or not accounts.is_admin(user):
                return self._json({"ok": False, "msg": "只有管理员能删反馈"}, 403)
            payload = self._body_json()
            bid = str(payload.get("id") or "").strip()
            if not bid:
                return self._json({"ok": False, "msg": "缺少反馈 id"}, 400)
            try:
                with _bug_lock:
                    data = _bug_read()
                    before = len(data["bugs"])
                    data["bugs"] = [b for b in data["bugs"] if str(b.get("id") or "") != bid]
                    if len(data["bugs"]) == before:
                        return self._json({"ok": False, "msg": "没有这条反馈"}, 404)
                    _bug_write(data)
            except OSError as exc:
                return self._json({"ok": False, "msg": _err("保存失败：", exc)}, 500)
            _audit("bug_delete", bid, _client_ip(self))
            return self._json({"ok": True, "id": bid, "msg": "已删除"})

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


class _MaestroHTTPServer(ThreadingHTTPServer):
    """Windows 上 SO_REUSEADDR 会让两个进程绑同一个端口，旧进程继续用旧代码响应；
    这里关掉地址复用，第二个实例只能换端口，不会再出现「两个 8765」。"""
    allow_reuse_address = os.name != "nt"
    daemon_threads = True


def _running_maestro(port, timeout=1.2):
    """探测 8765 上是不是已经有一个 MaestroCore 在跑。"""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/meta", timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8", "ignore"))
        return isinstance(data, dict) and bool(data.get("version"))
    except Exception:  # noqa: BLE001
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
    # 启动时把 MC_ADMIN_PASS 和管理员哈希对一次（没配就只提示一句）
    try:
        accounts.sync_admin_password()
    except Exception as exc:  # noqa: BLE001
        print(f"[警告] 管理员密码同步失败（不影响启动）：{exc}")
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
    # 已经有一个在跑就不要再起第二个：以前两个进程都能绑 8765，
    # 浏览器可能连到旧进程，改完代码怎么刷新都是旧接口。
    if _running_maestro(port):
        url = f"http://127.0.0.1:{port}/"
        print("========================================")
        print("        MaestroCore 已经在运行          ")
        print("========================================")
        print(f"  地址：{url}")
        print("  不用再开第二个；要重启就先关掉原来的黑窗口。")
        print("----------------------------------------")
        if open_browser:
            threading.Timer(0.5, lambda: open_web(url)).start()
        return

    httpd = None
    last_err = None
    for offset in range(0, 11):  # 端口被占就往后找一个空的，避免「地址已在使用」
        try:
            httpd = _MaestroHTTPServer((addr[0], port + offset), Handler)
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

