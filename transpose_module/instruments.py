"""乐器表：记谱音与实音差多少、惯用哪个谱号、大概的音域。

`offset` 是“记谱音比实音高几个半音”：
    小号（降 B）+2   记谱比实音高一个大二度
    圆号（F）   +7   记谱比实音高一个纯五度
    中音萨克斯（降 E）+9
    次中音萨克斯（降 B）+14（高一个九度）
    长号、大号、大提琴、长笛、双簧管这类实音乐器都是 0
"""

# (显示名, 记谱-实音半音差, 惯用谱号)
INSTRUMENTS = {
    "trombone":        ("长号（低音谱、实音）", 0, "bass"),
    "trombone_tc":     ("长号（高音谱、降 B 记谱）", 14, "treble"),
    "trumpet_bflat":   ("小号（降 B）", 2, "treble"),
    "cornet":          ("短号（降 B）", 2, "treble"),
    "horn_f":          ("圆号（F）", 7, "treble"),
    "alto_horn":       ("中音号（降 E）", 9, "treble"),
    "euphonium":       ("上低音号（低音谱、实音）", 0, "bass"),
    "euphonium_tc":    ("上低音号（高音谱、降 B 记谱）", 14, "treble"),
    "tuba":            ("大号", 0, "bass"),
    "alto_sax":        ("中音萨克斯（降 E）", 9, "treble"),
    "tenor_sax":       ("次中音萨克斯（降 B）", 14, "treble"),
    "clarinet_bb":     ("单簧管（降 B）", 2, "treble"),
    "bass_clarinet":   ("低音单簧管（降 B）", 14, "treble"),
    "flute":           ("长笛", 0, "treble"),
    "oboe":            ("双簧管", 0, "treble"),
    "bassoon":         ("巴松", 0, "bass"),
    "violin":          ("小提琴", 0, "treble"),
    "viola":           ("中提琴", 0, "alto"),
    "cello":           ("大提琴", 0, "bass"),
    "piano":           ("钢琴", 0, "treble"),
}

# 实音音域（MIDI 音高，C4 = 60），超出去只提醒、不改音
RANGES = {
    "trombone": (40, 70),
    "trombone_tc": (40, 70),
    "trumpet_bflat": (52, 82),
    "cornet": (52, 82),
    "horn_f": (35, 77),
    "alto_horn": (46, 75),
    "euphonium": (34, 70),
    "euphonium_tc": (34, 70),
    "tuba": (28, 58),
    "alto_sax": (44, 80),
    "tenor_sax": (44, 75),
    "clarinet_bb": (50, 84),
    "bass_clarinet": (38, 72),
    "flute": (60, 96),
    "oboe": (58, 91),
    "bassoon": (34, 75),
    "violin": (55, 103),
    "viola": (48, 91),
    "cello": (36, 76),
    "piano": (21, 108),
}

# 谱号 → (sign, line)：MusicXML 里的 <clef><sign>/<line>
CLEFS = {
    "treble": ("G", 2),
    "bass": ("F", 4),
    "alto": ("C", 3),
    "tenor": ("C", 4),
}

CLEF_LABELS = {"treble": "高音谱号", "bass": "低音谱号",
               "alto": "中音谱号", "tenor": "次中音谱号"}


def info(key):
    return INSTRUMENTS.get(str(key or ""))


def offset(key):
    got = info(key)
    return got[1] if got else 0


def clef_of(key):
    got = info(key)
    return got[2] if got else "bass"


def label(key):
    got = info(key)
    return got[0] if got else str(key or "")


def range_check(key, lows, highs):
    """音域检查：返回 (最低, 最高, 低出去几个音, 高出去几个音, 一共几个音)。"""
    rng = RANGES.get(str(key or ""))
    if not rng or not lows or not highs:
        return None
    lo, hi = min(lows), max(highs)
    low_over = sum(1 for x in lows if x < rng[0])
    high_over = sum(1 for x in highs if x > rng[1])
    return {"low": lo, "high": hi, "below": low_over, "above": high_over,
            "total": len(lows), "range": [rng[0], rng[1]]}


def catalogue():
    """给页面下拉框用的清单（保持顺序，别让用户在一堆乱序里找乐器）。"""
    return [{"key": k, "label": v[0], "offset": v[1], "clef": v[2],
             "range": list(RANGES.get(k, ()))}
            for k, v in INSTRUMENTS.items()]
