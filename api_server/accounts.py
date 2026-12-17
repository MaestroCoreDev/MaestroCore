"""MaestroCore 账号（用户名 + 密码，本地 users.json，零依赖）

- 没有短信、没有邮箱、没有验证码，也绝不连任何第三方服务
- 密码用 PBKDF2-HMAC-SHA256（12 万次迭代 + 盐）存成哈希，明文不进文件
- 用户名全站唯一，注册时撞名直接提示“该账号已被使用”
- 内置管理员：MaestroCore（密码从环境变量 MC_ADMIN_PASS 读；没配就每次启动随机生成，
  只在日志里打印一次）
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

# 管理员密码绝不写死在代码里：优先读环境变量，没配就随机生成。
# 注意：这个值只在“users.json 里还没有管理员”时用来初始化一次，
# 账号已存在时改它不会改掉已有密码，改密码得直接改 users.json 里的哈希。
_ADMIN_PASS_FROM_ENV = (os.environ.get("MC_ADMIN_PASS") or "").strip()
if _ADMIN_PASS_FROM_ENV:
    ADMIN_PASS = _ADMIN_PASS_FROM_ENV
else:
    ADMIN_PASS = secrets.token_urlsafe(12)
    print(
        "[MaestroCore] 没配 MC_ADMIN_PASS，本次启动的管理员初始化密码（随机）："
        + ADMIN_PASS,
        file=sys.stderr,
    )

# Bug 猎人专属码：只此一个，一次性（绑定第一个使用者）
BUG_HUNTER_CODE = (os.environ.get("MC_BUG_HUNTER_CODE") or "").strip().upper()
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
    """原子写：先写临时文件再替换，中途断也不会把 users.json 写坏。"""
    p = pathlib.Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        f.write(json.dumps(data, ensure_ascii=False, indent=1))
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, p)
