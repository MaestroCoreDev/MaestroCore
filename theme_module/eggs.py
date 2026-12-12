"""MaestroCore 主题彩蛋

四套隐藏主题和触发条件都写在这。规则只有服务端知道，前端只负责把“发生了什么”报上来。

一次性事件（DIRECT_UNLOCKS）——发生了就永久解锁，存在 users.json：
    fortune100       每日运势抽到 100           → 鎏金
    april_catch      4 月 1 日真抓到逃跑按钮    → 愚人节限定
    geek_code        控制台输入暗号             → 极客绿
    settings_corner  设置页角落连点 5 次        → 癫狂升降号

计数型事件（EGG_RULES）——以后想加“练够多少次”这种条件就往这里写：
    {"type": "counter", "event": "recognize", "need": 10, "unique": "title"}
    event 可选：boot / recognize / delete / metronome / search / practice
"""

DIRECT_UNLOCKS = {
    "fortune100": "鎏金",
    "april_catch": "愚人节限定",
    "geek_code": "极客绿",
    "settings_corner": "癫狂升降号",
}

EGG_RULES = {
    # 四套彩蛋主题都是“一次性事件”，这里不写计数规则
    "鎏金": {"type": "manual", "note": "每日运势 100"},
    "愚人节限定": {"type": "manual", "note": "愚人节抓到按钮"},
    "极客绿": {"type": "manual", "note": "控制台暗号"},
}

EVENT_LABEL = {
    "boot": "打开网页",
    "recognize": "完成识别",
    "delete": "删除历史",
    "metronome": "用节拍器",
    "search": "搜历史",
    "practice": "练琴",
}


def theme_of_event(event):
    """一次性事件 → 主题名；不是这类事件返回空串。"""
    return DIRECT_UNLOCKS.get((event or "").strip(), "")


def rule_hint(theme):
    """界面上给一句模糊提示，不把条件写透。"""
    return "隐藏彩蛋 · 条件未公开"


def bump(progress, rule, extra=None):
    extra = extra or {}
    p = dict(progress or {})
    p["count"] = int(p.get("count", 0)) + 1
    uniq = rule.get("unique")
    if uniq:
        key = str(extra.get(uniq) or extra.get("unique") or "").strip()
        seen = list(p.get("seen") or [])
        if key and key not in seen:
            seen.append(key)
        p["seen"] = seen
        p["count"] = len(seen)
    need = int(rule.get("need", 0) or 0)
    return p, (need > 0 and p["count"] >= need)


def check(event, progress, extra=None):
    """计数型彩蛋：返回 (新的 progress, 本次新解锁主题列表)。"""
    progress = dict(progress or {})
    unlocked = []
    for theme, rule in EGG_RULES.items():
        if rule.get("type") != "counter" or rule.get("event") != event:
            continue
        p, done = bump(progress.get(theme), rule, extra)
        progress[theme] = p
        if done:
            unlocked.append(theme)
    return progress, unlocked
