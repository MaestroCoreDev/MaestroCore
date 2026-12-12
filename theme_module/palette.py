"""MaestroCore 主题调色板

一条规矩：所有颜色只从这里出。网页用 CSS 变量、桌面节拍器用同一份 token，
换主题只改这一处，任何一个页面都不许自己写死颜色 —— 否则就会出现“只有首页换了”。

默认配色对齐 PCL2 那种风格：浅灰底、纯白卡片、蓝主色、字色克制，简洁不花。
所有主题都是浅色系，不搞深色反差，免得谱面缩略图、表格看不清。

用法：
    py theme_module\\palette.py                 # 打印当前主题
    py theme_module\\palette.py --css           # 输出 :root 变量块（贴进前端全局 css）
    py theme_module\\palette.py --json          # 给程序读
    py theme_module\\palette.py --list          # 列出所有主题
"""

import json
import pathlib
import sys

sys.dont_write_bytecode = True

MODULE_DIR = pathlib.Path(__file__).resolve().parent
if str(MODULE_DIR.parent / "theme_module") not in sys.path:
    sys.path.insert(0, str(MODULE_DIR))

DEFAULT_THEME = "默认"

# 每个主题给齐同一组 token，页面只认 token、不认具体色值
THEMES = {
    "默认": {
        "bg": "#F2F3F5",          # 页面底
        "surface": "#FFFFFF",     # 卡片
        "surface_alt": "#F7F8FA",  # 次级块/输入框
        "text": "#1F2328",
        "text_muted": "#7A8088",
        "accent": "#4B7BE5",      # 主色
        "accent_hover": "#3A68D0",
        "accent_soft": "#EAF1FE",  # 淡底
        "on_accent": "#FFFFFF",
        "border": "#E3E5E9",
        "success": "#3FAE6A",
        "warning": "#E0A54B",
        "danger": "#D9534F",
    },
    "青竹": {
        "bg": "#F2F7F5",
        "surface": "#FFFFFF",
        "surface_alt": "#EFF7F4",
        "text": "#1E2A26",
        "text_muted": "#6F827A",
        "accent": "#2FA37C",
        "accent_hover": "#24876A",
        "accent_soft": "#E3F4EE",
        "on_accent": "#FFFFFF",
        "border": "#DDEBE5",
        "success": "#2FA37C",
        "warning": "#D9A441",
        "danger": "#C9584F",
    },
    "琥珀": {
        "bg": "#FAF6EF",
        "surface": "#FFFFFF",
        "surface_alt": "#FBF3E6",
        "text": "#2B2419",
        "text_muted": "#86765C",
        "accent": "#C98A2E",
        "accent_hover": "#B07824",
        "accent_soft": "#FBEED6",
        "on_accent": "#FFFFFF",
        "border": "#EDE1CD",
        "success": "#5E9A4E",
        "warning": "#C98A2E",
        "danger": "#BF5844",
    },
    "暮紫": {
        "bg": "#F5F3FA",
        "surface": "#FFFFFF",
        "surface_alt": "#F2EFFA",
        "text": "#241F33",
        "text_muted": "#7A728C",
        "accent": "#7A67D8",
        "accent_hover": "#6553C0",
        "accent_soft": "#ECE7FB",
        "on_accent": "#FFFFFF",
        "border": "#E4DFF1",
        "success": "#4C9F7E",
        "warning": "#C58B3C",
        "danger": "#C05563",
    },
    "霁蓝": {
        "bg": "#EFF8FB",
        "surface": "#FFFFFF",
        "surface_alt": "#E8F5FA",
        "text": "#1B2A31",
        "text_muted": "#6A808B",
        "accent": "#0E9BC0",
        "accent_hover": "#0A87A8",
        "accent_soft": "#DDF2F8",
        "on_accent": "#FFFFFF",
        "border": "#D8EDF4",
        "success": "#3E9D75",
        "warning": "#CE9440",
        "danger": "#C25A55",
    },
    "赤陶": {
        "bg": "#FCF5F2",
        "surface": "#FFFFFF",
        "surface_alt": "#FCF0EB",
        "text": "#2E211D",
        "text_muted": "#8B7269",
        "accent": "#C15E43",
        "accent_hover": "#A94F38",
        "accent_soft": "#FAE8E1",
        "on_accent": "#FFFFFF",
        "border": "#F0DDD5",
        "success": "#5C9873",
        "warning": "#C58C3E",
        "danger": "#B94F4A",
    },
    # 兑换码主题：极光。冰青天幕 + 绿／青／紫光帘，主色走极光绿
    "极光": {
        "bg": "#EDF7F4",
        "surface": "#FFFFFF",
        "surface_alt": "#F0FAF7",
        "text": "#15332B",
        "text_muted": "#5E7F77",
        "accent": "#10B981",
        "accent_hover": "#0E9C6D",
        "accent_soft": "#DDF6EC",
        "on_accent": "#FFFFFF",
        "border": "#CBEBDF",
        "success": "#0EA371",
        "warning": "#C9952F",
        "danger": "#C4564F",
    },
    # 彩蛋主题：鎏金（每日运势抽到 100 才解锁）
    "鎏金": {
        "bg": "#FFFAF0",
        "surface": "#FFFFFF",
        "surface_alt": "#FBF1DA",
        "text": "#33260F",
        "text_muted": "#8B7446",
        "accent": "#C08A10",
        "accent_hover": "#A8770A",
        "accent_soft": "#F9EDC8",
        "on_accent": "#FFFFFF",
        "border": "#EFDFB5",
        "success": "#6E9A3C",
        "warning": "#C08A10",
        "danger": "#C2634B",
    },
    # 彩蛋主题：愚人节限定（真抓到逃跑的按钮才解锁）
    "愚人节限定": {
        "bg": "#FFF7FB",
        "surface": "#FFFFFF",
        "surface_alt": "#FFEDF5",
        "text": "#33202B",
        "text_muted": "#8C6B7A",
        "accent": "#FF4D8D",
        "accent_hover": "#EB3A7B",
        "accent_soft": "#FFE2EE",
        "on_accent": "#FFFFFF",
        "border": "#F8D2E0",
        "success": "#2FBF8F",
        "warning": "#E2A63C",
        "danger": "#E0455F",
    },
    # 彩蛋主题：极客绿（控制台暗号解锁）。正经黑客帝国：近黑底 + 荧光绿
    "极客绿": {
        "bg": "#040806",
        "surface": "#08120C",
        "surface_alt": "#0B1810",
        "text": "#C6FFD8",
        "text_muted": "#6FAF85",
        "accent": "#00FF66",
        "accent_hover": "#00E25A",
        "accent_soft": "#0C2A19",
        "on_accent": "#03150A",
        "border": "#12331F",
        "success": "#00FF66",
        "warning": "#D7F24A",
        "danger": "#FF5B5B",
    },
    # 彩蛋主题：癫狂升降号（设置页角落连点 5 次）
    "癫狂升降号": {
        "bg": "#FFF5FA",
        "surface": "#FFFFFF",
        "surface_alt": "#FFE9F4",
        "text": "#331525",
        "text_muted": "#8F6379",
        "accent": "#E11D74",
        "accent_hover": "#C81468",
        "accent_soft": "#FFDFEE",
        "on_accent": "#FFFFFF",
        "border": "#F7CEE2",
        "success": "#3FAE6A",
        "warning": "#E0A54B",
        "danger": "#D9534F",
    },
    # 最高级隐藏主题：底色仍是浅色可读的，真正的“流光”效果在 assets/aura.css 里做
    "流光": {
        "bg": "#F7F6FF",
        "surface": "#FFFFFF",
        "surface_alt": "#F3F0FF",
        "text": "#241F3A",
        "text_muted": "#7C7395",
        "accent": "#8B5CF6",
        "accent_hover": "#7C4DEB",
        "accent_soft": "#F0E9FF",
        "on_accent": "#FFFFFF",
        "border": "#E3DBFA",
        "success": "#3FB98A",
        "warning": "#D79B3F",
        "danger": "#D2537A",
    },
}


# 每套主题的「来路」：谁是白送的、谁是兑换码换的、谁靠彩蛋、谁是最高权限。
# 服务器按这个表决定谁看得见哪一套，界面也按这个表写锁标。
#   default  → 人人可用
#   redeem   → 一个爱发电兑换码只换这一套
#   egg      → 隐藏彩蛋主题，条件到了才解锁（条件表在 theme_module/eggs.py）
#   aura     → 最高级，报 Bug 换专属码 / 管理员
THEME_META = {
    "默认": {"kind": "default"},
    "极光": {"kind": "redeem", "label": "极光"},
    # 四套彩蛋主题
    "鎏金": {"kind": "egg", "label": "鎏金"},
    "愚人节限定": {"kind": "egg", "label": "愚人节限定"},
    "极客绿": {"kind": "egg", "label": "极客绿"},
    "癫狂升降号": {"kind": "egg", "label": "癫狂升降号"},
    # 老的五套先收起来，等以后有想好条件再放出来（palette 留着不删，兼容旧账号数据）
    "青竹": {"kind": "retired"},
    "琥珀": {"kind": "retired"},
    "暮紫": {"kind": "retired"},
    "霁蓝": {"kind": "retired"},
    "赤陶": {"kind": "retired"},
    "流光": {"kind": "aura", "label": "流光溢彩"},
}


def kind_of(name):
    return (THEME_META.get(name) or {}).get("kind", "egg")


def _current_name():
    """没解锁就直接用 默认；解锁了再读用户选的主题。"""
    try:
        from redeem import load_state
        state = load_state()
    except Exception:  # noqa: BLE001
        return DEFAULT_THEME
    if not state.get("unlocked"):
        return DEFAULT_THEME
    name = state.get("theme") or DEFAULT_THEME
    return name if name in THEMES else DEFAULT_THEME


def current():
    """返回 (主题名, 颜色字典)。"""
    name = _current_name()
    return name, THEMES[name]


def to_css(name=None):
    """生成 CSS 变量块。前端全局 import 一次，所有页面只写 var(--mc-*) 。"""
    palette = THEMES.get(name or _current_name(), THEMES[DEFAULT_THEME])
    lines = [":root {"]
    for key, value in palette.items():
        lines.append(f"  --mc-{key.replace('_', '-')}: {value};")
    lines.append("}")
    return "\n".join(lines)


def to_tk(name=None):
    """给 Tkinter 用的映射（节拍器窗口可以直接套）。"""
    palette = THEMES.get(name or _current_name(), THEMES[DEFAULT_THEME])
    return {
        "bg": palette["bg"],
        "card": palette["surface"],
        "soft": palette["surface_alt"],
        "fg": palette["text"],
        "muted": palette["text_muted"],
        "accent": palette["accent"],
        "accent_active": palette["accent_hover"],
        "accent_soft": palette["accent_soft"],
        "on_accent": palette["on_accent"],
        "border": palette["border"],
    }


def to_css_all():
    """把全部主题都生成成 CSS：页面只要在 <html data-theme="..."> 上切属性，
    所有用 var(--mc-*) 的地方就一起变，不会出现只有首页换色。"""
    blocks = []
    for name, palette in THEMES.items():
        selector = ":root" if name == DEFAULT_THEME else f'[data-theme="{name}"]'
        lines = [f"{selector} {{"]
        for key, value in palette.items():
            lines.append(f"  --mc-{key.replace('_', '-')}: {value};")
        lines.append("}")
        blocks.append("\n".join(lines))
        # 默认主题再写一份显式选择器，页面把 data-theme 设成「默认」时也认
        if name == DEFAULT_THEME:
            lines = [f'[data-theme="{name}"] {{']
            for key, value in palette.items():
                lines.append(f"  --mc-{key.replace('_', '-')}: {value};")
            lines.append("}")
            blocks.append("\n".join(lines))
    return "\n\n".join(blocks)


def write_css_file(path=None):
    """导出 theme_module/theme.css，前端直接用。"""
    target = pathlib.Path(path) if path else MODULE_DIR / "theme.css"
    target.write_text(to_css_all(), encoding="utf-8")
    return target


def main(argv):
    if "--css" in argv:
        print(to_css_all())
        return 0
    if "--json" in argv:
        name, palette = current()
        print(json.dumps({"theme": name, "palette": palette}, ensure_ascii=False, indent=2))
        return 0
    if "--list" in argv:
        for key in THEMES:
            print(f"{key:8s} 主色 {THEMES[key]['accent']}  底色 {THEMES[key]['bg']}")
        return 0
    name, palette = current()
    print(f"当前主题：{name}")
    for key, value in palette.items():
        print(f"  {key:12s} {value}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

