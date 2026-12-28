"""调号表与音名拼写：移调的一切都从这里出生。

MusicXML 里调号只记 `<fifths>`（正数升号、负数降号），小调共用同一张表
（A 小调 = 0 个升降，跟 C 大调同一格）。移调时“往哪个方向走几个半音”由调用方给，
这里只负责三件事：
1. 半音数 → 该用哪个字母（走几格）；
2. 字母 + 绝对半音 → 升降号与八度（拼写）；
3. 原来的调 + 半音数 → 新的 <fifths>（保持升降号最少的那一格）。
"""

# C D E F G A B 的白键半音
_BASE = (0, 2, 4, 5, 7, 9, 11)
_LETTERS = ("C", "D", "E", "F", "G", "A", "B")

# 调名 → fifths（大调）
MAJOR_FIFTHS = {
    "Cb": -7, "Gb": -6, "Db": -5, "Ab": -4, "Eb": -3, "Bb": -2, "F": -1,
    "C": 0, "G": 1, "D": 2, "A": 3, "E": 4, "B": 5, "F#": 6, "C#": 7,
}
# 调名 → fifths（小调）
MINOR_FIFTHS = {
    "Ab": -7, "Eb": -6, "Bb": -5, "F": -4, "C": -3, "G": -2, "D": -1,
    "A": 0, "E": 1, "B": 2, "F#": 3, "C#": 4, "G#": 5, "D#": 6, "A#": 7,
}

# 半音位置 → fifths，挑升降号最少的那一格；大小调各一套
CHROMA_MAJOR = {0: 0, 1: 7, 2: 2, 3: -3, 4: 4, 5: -1, 6: 6,
                7: 1, 8: -4, 9: 3, 10: -2, 11: 5}
CHROMA_MINOR = {9: 0, 4: 1, 11: 2, 6: 3, 8: 5, 1: 4, 3: -6,
                10: -5, 2: -1, 7: -2, 0: -3, 5: -4}


def _minor(mode):
    return str(mode or "").lower().startswith("min")


def letter_index(letter):
    """'B' → 6；认不出返回 0（C）。"""
    for i, ch in enumerate(_LETTERS):
        if ch == str(letter or "").upper()[:1]:
            return i
    return 0


def letter_of(name):
    """调名里的字母（'Bb' → 'B'，'F#' → 'F'）。"""
    n = str(name or "").strip()
    if not n:
        return 0
    head = n[0].upper()
    if len(n) > 1 and n[1] in "bB" and head in ("A", "B", "D", "E", "G"):
        # 'Bb' / 'bb' 里的 b 是降号，不是字母 B
        pass
    return letter_index(head)


def chroma_of_key(name, mode="major"):
    """调名 → 主音半音位置；名字不靠谱返回 None，让调用方自己兜底。"""
    n = str(name or "").strip()
    if not n:
        return None
    table = MINOR_FIFTHS if _minor(mode) else MAJOR_FIFTHS
    fifths = table.get(n[0].upper() + n[1:])
    if fifths is None:
        for k, v in table.items():
            if k.lower() == n.lower():
                fifths = v
                break
    if fifths is None:
        return None
    return fifths_to_tonic(fifths, mode)


def fifths_to_tonic(fifths, mode="major"):
    """fifths → 主音半音位置（C4=60 那套里的 0-11）。"""
    base = (7 * int(fifths)) % 12
    if _minor(mode):
        base = (base + 9) % 12  # 关系小调主音在大调主音下方小三度
    return base


def chroma_to_fifths(chroma, mode="major"):
    """主音半音位置 → 升降号最少的那张调号。"""
    table = CHROMA_MINOR if _minor(mode) else CHROMA_MAJOR
    return table[int(chroma) % 12]


def key_name(fifths, mode="major"):
    """fifths → 调名，给页面显示用。"""
    table = MINOR_FIFTHS if _minor(mode) else MAJOR_FIFTHS
    for name, f in table.items():
        if f == int(fifths):
            return name + ("m" if _minor(mode) else "")
    return "%+d" % int(fifths)


def key_signature_label(fifths):
    """'降 2 个' / '升 1 个' / '没有升降号'，页面上一眼看懂。"""
    f = int(fifths)
    if f == 0:
        return "没有升降号"
    return ("升 %d 个" % f) if f > 0 else ("降 %d 个" % -f)


def transpose_key(fifths, semitones, mode="major"):
    """原调整体走 semitones 个半音之后，落到哪一格调号。"""
    tonic = fifths_to_tonic(fifths, mode)
    return chroma_to_fifths((tonic + int(semitones)) % 12, mode)


def diatonic_steps(semitones):
    """半音数对应的“音符字母走几格”。

    7 个半音 ≈ 4 个字母（C→G 是 +4 格），所以 k = round(Δ × 4/7)。
    用 floor(x+0.5) 而不是内置 round：内置 round 对 0.5 走银行家舍入，
    往下移的时候会把 -1 判到 0，拼写就整片偏掉。
    """
    import math
    return int(math.floor(int(semitones) * 4.0 / 7.0 + 0.5))


def natural_chroma(letter, octave):
    """白键字母 + 八度 → 绝对半音（C4 = 60）。"""
    return 12 * (int(octave) + 1) + _BASE[int(letter) % 7]


def spell(letter, chroma, prefer_flat=False, keep_letter=False):
    """给定字母与绝对半音，算 (字母, 升降号, 八度)，升降号尽量小。

    keep_letter=True 时不按调号脸色换字母：移调时字母是音程定的
    （B♭ 往下降出来的就是 A♭），换成 A♯ 只是等音，读起来就错了。
    """
    letter = int(letter) % 7
    chroma = int(chroma)
    best = None
    for octv in range(-2, 11):
        alter = chroma - natural_chroma(letter, octv)
        if abs(alter) <= 2 and (best is None or abs(alter) < abs(best[1])):
            best = (octv, alter)
    if best is None:
        octv = (chroma - _BASE[letter]) // 12 - 1
        best = (octv, chroma - natural_chroma(letter, octv))
    octave, alter = best

    # 重升/重降几乎总不是本意：隔壁字母只要升降号更少就换过去
    if abs(alter) >= 2:
        for step in (-1, 1):
            cand = (letter + step) % 7
            for octv in (octave - 1, octave, octave + 1):
                cand_alter = chroma - natural_chroma(cand, octv)
                if abs(cand_alter) < abs(alter):
                    letter, octave, alter = cand, octv, cand_alter
                    break
            if abs(alter) < 2:
                break

    # 一个升降号打平时看调号脸色：降号调写降、升号调写升
    if abs(alter) == 1 and not keep_letter:
        want = -1 if prefer_flat else 1
        if alter != want:
            for step in (-1, 1):
                cand = (letter + step) % 7
                for octv in (octave - 1, octave, octave + 1):
                    if chroma - natural_chroma(cand, octv) == want:
                        letter, octave, alter = cand, octv, want
                        break
                if alter == want:
                    break
    return _LETTERS[letter], alter, octave


def pitch_name(letter, alter, octave):
    """'C' + 1 + 5 → 'C♯5'（页面显示用；MusicXML 里还是写 step/alter/octave）。"""
    marks = {0: "", 1: "♯", 2: "𝄪", -1: "♭", -2: "𝄫"}
    alt = int(alter)
    mark = marks.get(alt, "(%+d)" % alt)
    return "%s%s%d" % (letter, mark, int(octave))
