"""music21 版移调：装了 music21 才能用（服务器默认没装）。

跟 engine.py（纯 Python）算的是同一件事，目的有两个：
1. 想用 music21 的 `transpose()` / `toWrittenPitch()` / `toSoundingPitch()` 时有个正经实现；
2. 两条独立实现互相对照，出现分歧就说明有一边算错了。

默认还是走 engine.py：它不依赖第三方库，服务器不用背 music21 那几十兆。
"""

from . import engine, instruments, keys

try:  # music21 是可选依赖，没装就整块跳过
    from music21 import converter, interval, note as m21note, pitch as m21pitch
    from music21 import key as m21key, clef as m21clef, instrument as m21inst
    _OK = True
except Exception:  # noqa: BLE001
    _OK = False


def available():
    return _OK


_CLEF_CLASS = {
    "treble": "TrebleClef",
    "bass": "BassClef",
    "alto": "AltoClef",
    "tenor": "TenorClef",
}


def _interval(delta, steps):
    """按“半音数 + 字母步数”造一个 music21 音程，拼写跟 engine.py 对齐。"""
    name, alter, octave = keys.spell((steps % 7), 60 + int(delta))
    end = "%s%s%d" % (name, "#" * alter if alter > 0 else "b" * (-alter), octave)
    try:
        return interval.Interval(noteStart=m21note.Note("C4"), noteEnd=m21note.Note(end))
    except Exception:  # noqa: BLE001
        return interval.ChromaticInterval(int(delta))


def transpose_file(src_path, dst_path, opts):
    if not _OK:
        raise engine.TransposeError("这台机器上没装 music21，先用内置引擎")

    score = engine.load(src_path)          # 复用解析好的 plan（参数校验只写一遍）
    p = engine.plan(score, opts)
    delta, steps = p["delta"], p["steps"]

    s = converter.parse(src_path)
    iv = _interval(delta, steps)
    boundary = {no for no, _f, _m in p["source_segments"]}

    # 按“调号分段”逐段移，中途变调的地方不会被整体粗暴平移
    for part in s.parts:
        total = len(part.getElementsByClass("Measure"))
        starts = sorted(boundary)
        edges = [1] + [x for x in starts if x > 1] + [total + 1]
        for i in range(len(edges) - 1):
            a, b = edges[i], edges[i + 1] - 1
            if b < a:
                continue
            try:
                part.measures(a, b).transpose(iv, inPlace=True)
            except Exception:  # noqa: BLE001
                part.transpose(iv, inPlace=True)
                break

    # 调号、谱号、移调声明
    for part in s.parts:
        ms = part.getElementsByClass("Measure")
        for m in ms:
            for ks in m.getElementsByClass("KeySignature"):
                m.remove(ks)
        for no, fifths, _mode in p["target_segments"]:
            if 1 <= no <= len(ms):
                ms[no - 1].insert(0, m21key.KeySignature(int(fifths)))
        if p.get("clef"):
            cls = getattr(m21clef, _CLEF_CLASS.get(p["clef"], "BassClef"))
            for m in ms:
                m.clef = cls()

    s.write("musicxml", fp=dst_path)

    # music21 不会替我们写 <transpose>：读回来自己补一遍，回放才是实音
    sc = engine.load(dst_path)
    # 拼写校准：music21 的读音符顺序可能跟原谱不完全对应，对不上就返回 False，
    # 这时候拼写没校准，得如实告诉用户，不能装作没事。
    spell_ok = engine.respell_from_source(score, sc, p)
    engine._apply_transpose_element(sc, p)
    sc.save(dst_path)

    # 自检：读回两头，每个音差必须等于 delta（+谱号八度）
    ok = engine._verify(src_path, dst_path, p)
    lows, highs = [], []
    for _no, pitch_el in sc.notes():
        step = engine._find(pitch_el, "step")
        octave = engine._find(pitch_el, "octave")
        alter = engine._find(pitch_el, "alter")
        if step is None or octave is None:
            continue
        try:
            alt = int(round(float((alter.text or "0").strip()))) if alter is not None else 0
            chroma = keys.natural_chroma(keys.letter_index(step.text), int((octave.text or "4").strip())) + alt
        except ValueError:
            continue
        lows.append(chroma - instruments.offset(p.get("target_instrument")))
        highs.append(chroma - instruments.offset(p.get("target_instrument")))
    rng = instruments.range_check(p.get("target_instrument"), lows, highs)
    result = engine.describe(p, rng, ok)
    result["engine"] = "music21"
    result["spelling_ok"] = bool(spell_ok)
    return result, engine._preview(sc)


def cross_check(src_path, out_a, out_b):
    """两个输出文件的音高内容是不是一模一样（用来对拍两条引擎）。"""
    a = engine.load(out_a).notes()
    b = engine.load(out_b).notes()

    def chroma(pitch):
        step = engine._find(pitch, "step")
        alter = engine._find(pitch, "alter")
        octave = engine._find(pitch, "octave")
        if step is None or octave is None:
            return None
        try:
            alt = int(round(float((alter.text or "0").strip()))) if alter is not None else 0
            return keys.natural_chroma(keys.letter_index(step.text), int((octave.text or "4").strip())) + alt
        except ValueError:
            return None

    if len(a) != len(b):
        return False
    for (_n1, p1), (_n2, p2) in zip(a, b):
        c1, c2 = chroma(p1), chroma(p2)
        if c1 is None or c2 is None:
            continue
        if c1 != c2:
            return False
    return True
