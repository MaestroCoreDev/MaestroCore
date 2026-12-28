"""MusicXML 移调引擎（纯 Python 版，不依赖任何第三方库）。

为什么不用大模型直接改谱：一份谱上千个 <pitch>，让模型整份重抄一遍，
token 费钱、长曲子会截断、少一个小节还看不出来。移调是唯一答案的算术题，
交给代码做，做完还能自己验一遍（见 verify）。

干的事就三件：
1. 每个 <pitch> 按半音数挪，字母跟着走（C→G 是 +4 格），升降号按调号脸色拼；
2. 调号 <key><fifths> 按小节分段换（原谱中途变调、或用户手填的变调点都算）；
3. 谱号 <clef> 改 sign/line，可选整体移八度；目标乐器是移调乐器就写 <transpose>。
"""

import re
import xml.etree.ElementTree as ET

from . import instruments, keys


class TransposeError(Exception):
    """参数不对、谱子读不进来这类，调用方转成 400 给前端。"""


# ---------------------------------------------------------------- XML 小工具
def _local(tag):
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def _find(el, name):
    for child in el:
        if _local(child.tag) == name:
            return child
    return None


def _findall(el, name):
    return [c for c in el if _local(c.tag) == name]


def _sub(parent, name, ns=""):
    el = ET.SubElement(parent, (ns + name) if ns else name)
    return el


def _set_text(el, text):
    el.text = str(text)


def _doctype(raw):
    m = re.search(r"<!DOCTYPE[^>]*>", raw)
    return m.group(0) if m else ""


# ---------------------------------------------------------------- 读谱
class Score:
    def __init__(self, root, ns, doctype):
        self.root = root
        self.ns = ns
        self.doctype = doctype

    # ---- 结构 ----
    @property
    def parts(self):
        return [p for p in self.root if _local(p.tag) == "part"]

    def measures(self, part):
        return [m for m in part if _local(m.tag) == "measure"]

    def measure_no(self, measure, fallback):
        try:
            return int(str(measure.get("number") or fallback).split(".")[0])
        except (TypeError, ValueError):
            return fallback

    # ---- 元信息 ----
    def key_segments(self):
        """谱子里每一处调号：[(小节号, fifths, mode)]，按小节排序。"""
        out = []
        for part in self.parts:
            for i, measure in enumerate(self.measures(part), start=1):
                no = self.measure_no(measure, i)
                for attrs in _findall(measure, "attributes"):
                    for k in _findall(attrs, "key"):
                        f = _find(k, "fifths")
                        mode = _find(k, "mode")
                        if f is not None and (f.text or "").strip():
                            try:
                                fifths = int(f.text.strip())
                            except ValueError:
                                continue
                            out.append((no, fifths, (mode.text or "major").strip()
                                        if mode is not None else "major"))
            if out:
                break  # 多声部一般共用一份调号，只看第一声部
        return sorted(out)

    def clefs(self):
        """第一声部每处谱号变化：[(小节号, sign, line, octave_change)]。"""
        out = []
        for part in self.parts:
            for i, measure in enumerate(self.measures(part), start=1):
                no = self.measure_no(measure, i)
                for attrs in _findall(measure, "attributes"):
                    for c in _findall(attrs, "clef"):
                        sign = _find(c, "sign")
                        line = _find(c, "line")
                        oc = _find(c, "clef-octave-change")
                        out.append((no, (sign.text or "").strip() if sign is not None else "",
                                    int((line.text or "0").strip() or 0) if line is not None else 0,
                                    int((oc.text or "0").strip() or 0) if oc is not None else 0))
            if out:
                break
        return out

    def transpose_chromatic(self):
        """谱子里声明的移调（移调乐器谱子才会有）：记谱 - 实音 的半音差。"""
        for part in self.parts:
            for measure in self.measures(part):
                for attrs in _findall(measure, "attributes"):
                    for t in _findall(attrs, "transpose"):
                        c = _find(t, "chromatic")
                        if c is not None and (c.text or "").strip():
                            try:
                                return int(c.text.strip())
                            except ValueError:
                                return 0
        return 0

    def part_names(self):
        names = []
        for part in self.parts:
            pid = part.get("id") or ""
            for sp in self.root:
                if _local(sp.tag) == "part-list":
                    for score_part in _findall(sp, "score-part"):
                        if score_part.get("id") == pid:
                            pn = _find(score_part, "part-name")
                            if pn is not None and (pn.text or "").strip():
                                names.append(pn.text.strip())
            if not names:
                names.append(pid)
        return names

    # ---- 音符 ----
    def notes(self):
        """所有带音高的 <pitch> 元素，外加它所在的小节号。"""
        out = []
        for part in self.parts:
            for i, measure in enumerate(self.measures(part), start=1):
                no = self.measure_no(measure, i)
                for note in _findall(measure, "note"):
                    p = _find(note, "pitch")
                    if p is not None:
                        out.append((no, p))
        return out

    def to_bytes(self):
        body = ET.tostring(self.root, encoding="unicode")
        head = '<?xml version="1.0" encoding="UTF-8"?>\n'
        if self.doctype:
            head += self.doctype + "\n"
        return (head + body).encode("utf-8")

    def save(self, path):
        with open(path, "wb") as fh:
            fh.write(self.to_bytes())


def load(path):
    try:
        with open(path, "rb") as fh:
            raw = fh.read()
    except OSError as exc:
        raise TransposeError("谱面文件读不到：%s" % exc)
    text = raw.decode("utf-8", errors="replace")
    try:
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        raise TransposeError("这份谱面不是合法 MusicXML：%s" % exc)
    if _local(root.tag) not in ("score-partwise", "score-timewise"):
        raise TransposeError("不认识的谱面格式（%s）" % _local(root.tag))
    if _local(root.tag) == "score-timewise":
        raise TransposeError("timewise 版 MusicXML 暂时不支持，请先用打谱软件转成 partwise")
    ns = ""
    if root.tag.startswith("{"):
        ns = root.tag[: root.tag.index("}") + 1]
    return Score(root, ns, _doctype(text))


# ---------------------------------------------------------------- 算移调量
def _normalize(delta, direction=""):
    d = int(delta)
    direction = (direction or "").lower()
    if direction == "up":
        while d < 0:
            d += 12
        while d > 11:
            d -= 12
        return d
    if direction == "down":
        while d > 0:
            d -= 12
        while d < -11:
            d += 12
        return d
    while d > 6:
        d -= 12
    while d < -6:
        d += 12
    return d


def plan(score, opts):
    """把用户选的那堆东西翻译成：整体移几个半音、每个小节用哪张调号、哪个谱号。"""
    opts = opts or {}
    mode = (opts.get("mode") or "key").lower()

    src_segs = score.key_segments()
    user_segs = opts.get("source_keys") or []
    if user_segs:
        segs = []
        for row in user_segs:
            try:
                no = max(1, int(row.get("measure") or 1))
            except (TypeError, ValueError):
                no = 1
            fifths = keys.MAJOR_FIFTHS.get(str(row.get("key") or "").strip())
            if fifths is None:
                chroma = keys.chroma_of_key(row.get("key"), row.get("mode") or "major")
                if chroma is None:
                    continue
                fifths = keys.chroma_to_fifths(chroma, row.get("mode") or "major")
            segs.append((no, fifths, (row.get("mode") or "major").strip()))
        segs.sort()
    else:
        segs = src_segs

    # 第 1 小节那份原调必须在：只给了中途变调点时，整首会被当成从那个调起算，
    # 转出来的音程就整体偏了（前端会补，但接口是公开的，这里得自己兜住）。
    if segs and segs[0][0] != 1:
        if src_segs:
            segs = [(1, src_segs[0][1], src_segs[0][2])] + [s for s in segs if s[0] != 1]
        elif user_segs:
            raise TransposeError("第 1 小节的原调没填，谱面里也没读到，先在“原调”里定一个再转")

    missing_key = not segs
    if missing_key:
        segs = [(1, 0, "major")]

    base_fifths, base_mode = segs[0][1], segs[0][2]
    src_inst = opts.get("source_instrument") or ""
    tgt_inst = opts.get("target_instrument") or ""
    warn = []

    if mode == "instrument":
        if not tgt_inst:
            raise TransposeError("还没选要转到哪个乐器")
        src_off = instruments.offset(src_inst) if src_inst else score.transpose_chromatic()
        tgt_off = instruments.offset(tgt_inst)
        delta = tgt_off - src_off
        direction = ""
    elif mode == "semitones":
        try:
            delta = int(opts.get("semitones"))
        except (TypeError, ValueError):
            raise TransposeError("半音数填得不对")
        if not -24 <= delta <= 24:
            raise TransposeError("半音数一次最多 24 个（两个八度），再多就得改谱子了")
        direction = ""
    else:
        target_key = (opts.get("target_key") or "").strip()
        if not target_key:
            raise TransposeError("还没选目标调")
        tgt_mode = (opts.get("target_mode") or base_mode or "major").strip()
        src_tonic = keys.fifths_to_tonic(base_fifths, base_mode)
        tgt_chroma = keys.chroma_of_key(target_key, tgt_mode)
        if tgt_chroma is None:
            raise TransposeError("目标调“%s”认不出来" % target_key)
        delta = _normalize(tgt_chroma - src_tonic, opts.get("direction"))
        direction = ""

    k = keys.diatonic_steps(delta)

    # 每个调号分段 → 移完之后的新调号
    new_segs = []
    for no, fifths, seg_mode in segs:
        new_f = keys.transpose_key(fifths, delta, seg_mode)
        new_segs.append((no, new_f, seg_mode))

    clef = (opts.get("clef") or "").strip()
    clef_octave = 0
    if clef:
        try:
            clef_octave = int(opts.get("clef_octave") or 0)
        except (TypeError, ValueError):
            clef_octave = 0
        if clef not in instruments.CLEFS:
            raise TransposeError("谱号只支持高音、低音、中音、次中音")
        if clef_octave not in (-1, 0, 1):
            raise TransposeError("谱号八度偏移只能是 -1、0、1")
    elif mode == "instrument" and tgt_inst:
        clef = instruments.clef_of(tgt_inst)

    return {
        "delta": delta,
        "steps": k,
        "source_segments": segs,
        "target_segments": new_segs,
        "missing_key": missing_key,
        "clef": clef,
        "clef_octave": clef_octave,
        "source_instrument": src_inst,
        "target_instrument": tgt_inst,
        "base_mode": base_mode,
        "warn": warn,
    }


# ---------------------------------------------------------------- 动手改
def _apply_notes(score, p, prefer_flat):
    delta, steps, shift = p["delta"], p["steps"], 12 * p["clef_octave"]
    lows, highs = [], []
    for _no, pitch in score.notes():
        step = _find(pitch, "step")
        alter = _find(pitch, "alter")
        octave = _find(pitch, "octave")
        if step is None or octave is None:
            continue
        letter = keys.letter_index(step.text)
        try:
            alt = int(round(float((alter.text or "0").strip()))) if alter is not None else 0
        except ValueError:
            alt = 0
        try:
            octv = int((octave.text or "4").strip())
        except ValueError:
            octv = 4
        chroma = keys.natural_chroma(letter, octv) + alt + delta + shift

        # 字母跟着半音数走（C→G 走 4 格），再按目标调脸色拼升降号
        target_letter = (letter + steps) % 7
        name, new_alt, new_oct = keys.spell(target_letter, chroma, prefer_flat, keep_letter=True)

        step.text = name
        if new_alt:
            if alter is None:
                # alter 必须排在 step 后面（MusicXML 的元素顺序是硬规定，顺序错了打谱软件不认）
                alter = ET.Element((score.ns + "alter") if score.ns else "alter")
                pitch.insert(list(pitch).index(step) + 1, alter)
            alter.text = str(new_alt)
        elif alter is not None:
            alter.text = "0"
            pitch.remove(alter)
        octave.text = str(new_oct)

        # 实音（给音域检查用）
        sounding = chroma - instruments.offset(p["target_instrument"])
        lows.append(sounding)
        highs.append(sounding)
    return lows, highs


def _ensure_attrs(score, measure):
    attrs = _find(measure, "attributes")
    if attrs is not None:
        return attrs
    attrs = ET.Element((score.ns + "attributes") if score.ns else "attributes")
    measure.insert(0, attrs)
    return attrs


def seg_mode_of(no, targets):
    for tno, _f, m in targets:
        if tno == no:
            return m
    return ""


def _apply_keys(score, p):
    """把每个分段的调号写进去（有就改，没有就插）。"""
    targets = p["target_segments"]
    for part in score.parts:
        measures = score.measures(part)
        if not measures:
            continue
        starts = {no: fifths for no, fifths, _m in targets}
        first_no = score.measure_no(measures[0], 1)
        for i, measure in enumerate(measures, start=1):
            no = score.measure_no(measure, i)
            fifths = starts.get(no)
            if fifths is None and no == first_no:
                fifths = targets[0][1]
            if fifths is None:
                continue
            attrs = _ensure_attrs(score, measure)
            key = _find(attrs, "key")
            if key is None:
                key = _sub(attrs, "key", score.ns)
            f = _find(key, "fifths")
            if f is None:
                f = _sub(key, "fifths", score.ns)
                f.set("nums", "0")
            f.text = str(fifths)
            mode_el = _find(key, "mode")
            if mode_el is None:
                mode_el = _sub(key, "mode", score.ns)
            mode_el.text = seg_mode_of(no, targets) or "major"
        break  # 多声部共用一份调号，写第一声部就够


def _apply_clef(score, p):
    clef = p.get("clef")
    if not clef:
        return
    sign, line = instruments.CLEFS[clef]
    for part in score.parts:
        measures = score.measures(part)
        if not measures:
            continue
        attrs = _ensure_attrs(score, measures[0])
        c = _find(attrs, "clef")
        if c is None:
            c = _sub(attrs, "clef", score.ns)
        for name in ("sign", "line", "clef-octave-change"):
            old = _find(c, name)
            if old is not None:
                c.remove(old)
        s = _sub(c, "sign", score.ns)
        s.text = sign
        ln = _sub(c, "line", score.ns)
        ln.text = str(line)
        if p.get("clef_octave"):
            oc = _sub(c, "clef-octave-change", score.ns)
            oc.text = str(int(p["clef_octave"]))
    # 有的谱子中途换谱号（比如长号从次中音换回低音），一律改成目标谱号，免得前后打架
    for part in score.parts:
        for measure in score.measures(part)[1:]:
            for attrs in _findall(measure, "attributes"):
                for c in _findall(attrs, "clef"):
                    for name in ("sign", "line", "clef-octave-change"):
                        old = _find(c, name)
                        if old is not None:
                            c.remove(old)
                    s = _sub(c, "sign", score.ns)
                    s.text = sign
                    ln = _sub(c, "line", score.ns)
                    ln.text = str(line)


def _apply_transpose_element(score, p):
    """目标乐器是移调乐器时，写 <transpose> 让打谱软件回放还是实音。"""
    off = instruments.offset(p.get("target_instrument")) if p.get("target_instrument") else 0
    for part in score.parts:
        measures = score.measures(part)
        if not measures:
            continue
        attrs = _ensure_attrs(score, measures[0])
        old = _find(attrs, "transpose")
        if old is not None:
            attrs.remove(old)
        if not off:
            continue
        t = _sub(attrs, "transpose", score.ns)
        d = _sub(t, "diatonic", score.ns)
        d.text = str(-keys.diatonic_steps(off))
        c = _sub(t, "chromatic", score.ns)
        c.text = str(-off)


def _scale_of(fifths, mode="major"):
    """某张调号的七个音（字母 + 半音），拿来做“调内音优先”的拼写。"""
    tonic = keys.fifths_to_tonic(fifths, mode)
    tonic_letter = keys.letter_of(keys.key_name(fifths, mode))
    steps = (0, 2, 4, 5, 7, 9, 11)
    out = []
    for i, step in enumerate(steps):
        letter = (tonic_letter + i) % 7
        out.append((letter, (tonic + step) % 12))
    return out


def respell_from_source(src_score, dst_score, p):
    """按“原字母 + 字母步数”重拼：和纯引擎算出来的拼写保持一致。

    music21 的 transpose 只管音高不管拼写，出来是 A♯、重升这种，
    所以拿原谱的字母对一遍，重新算升降号。
    """
    prefer_flat = p["target_segments"][0][1] < 0
    steps = p["steps"]
    src_notes = src_score.notes()
    dst_notes = dst_score.notes()
    if len(src_notes) != len(dst_notes):
        return False
    for (_na, pa), (_nb, pb) in zip(src_notes, dst_notes):
        s_step = _find(pa, "step")
        s_oct = _find(pa, "octave")
        s_alt = _find(pa, "alter")
        d_step = _find(pb, "step")
        d_alt = _find(pb, "alter")
        d_oct = _find(pb, "octave")
        if s_step is None or s_oct is None or d_step is None or d_oct is None:
            continue
        try:
            alt = int(round(float((s_alt.text or "0").strip()))) if s_alt is not None else 0
            chroma_src = keys.natural_chroma(keys.letter_index(s_step.text), int((s_oct.text or "4").strip())) + alt
            chroma_dst = keys.natural_chroma(keys.letter_index(d_step.text), int((d_oct.text or "4").strip()))
            if d_alt is not None and (d_alt.text or "").strip():
                chroma_dst += int(round(float(d_alt.text.strip())))
        except ValueError:
            continue
        letter = (keys.letter_index(s_step.text) + steps) % 7
        name, new_alt, new_oct = keys.spell(letter, chroma_dst, prefer_flat)
        d_step.text = name
        if new_alt:
            if d_alt is None:
                d_alt = ET.Element((dst_score.ns + "alter") if dst_score.ns else "alter")
                pb.insert(list(pb).index(d_step) + 1, d_alt)
            d_alt.text = str(new_alt)
        elif d_alt is not None:
            pb.remove(d_alt)
        d_oct.text = str(new_oct)
    return True


def respell_by_key(score, target_segments):
    """按目标调重新拼一遍升降号。

    music21 的 transpose 会把降 B 调写成 A♯、把大三度写成重升，
    音高是对的、但谱面难看也难读。这里只改“写成哪个字母”，不动音高。
    """
    segs = sorted(target_segments)
    scales = {}
    for _no, fifths, mode in segs:
        scales[(fifths, mode)] = _scale_of(fifths, mode)

    for part in score.parts:
        for i, measure in enumerate(score.measures(part), start=1):
            no = score.measure_no(measure, i)
            cur = None
            for sno, fifths, mode in segs:
                if sno <= no:
                    cur = (fifths, mode)
            if cur is None:
                continue
            scale = scales.get(cur) or _scale_of(*cur)
            prefer_flat = cur[0] < 0
            for note in _findall(measure, "note"):
                pitch = _find(note, "pitch")
                if pitch is None:
                    continue
                step = _find(pitch, "step")
                alter = _find(pitch, "alter")
                octave = _find(pitch, "octave")
                if step is None or octave is None:
                    continue
                try:
                    alt = int(round(float((alter.text or "0").strip()))) if alter is not None else 0
                    octv = int((octave.text or "4").strip())
                except ValueError:
                    continue
                chroma = keys.natural_chroma(keys.letter_index(step.text), octv) + alt
                pc = chroma % 12
                pick = None
                for letter, sc in scale:
                    if sc == pc:
                        pick = letter
                        break
                if pick is None:
                    # 调外音：找差一个半音的字母，方向看调号脸色
                    want = -1 if prefer_flat else 1
                    for delta_try in (want, -want):
                        for letter, sc in scale:
                            if (sc + delta_try) % 12 == pc:
                                pick = letter
                                break
                        if pick is not None:
                            break
                if pick is None:
                    continue
                name, new_alt, new_oct = keys.spell(pick, chroma, prefer_flat)
                step.text = name
                if new_alt:
                    if alter is None:
                        alter = ET.Element((score.ns + "alter") if score.ns else "alter")
                        pitch.insert(list(pitch).index(step) + 1, alter)
                    alter.text = str(new_alt)
                elif alter is not None:
                    pitch.remove(alter)
                octave.text = str(new_oct)


# ---------------------------------------------------------------- 预览
def _preview(score, limit_measures=400):
    rows = []
    for part in score.parts[:1]:
        for i, measure in enumerate(score.measures(part), start=1):
            no = score.measure_no(measure, i)
            names, count = [], 0
            for note in _findall(measure, "note"):
                p = _find(note, "pitch")
                if p is None:
                    continue
                step = _find(p, "step")
                alter = _find(p, "alter")
                octave = _find(p, "octave")
                if step is None or octave is None:
                    continue
                count += 1
                try:
                    alt = int(round(float((alter.text or "0").strip()))) if alter is not None else 0
                except ValueError:
                    alt = 0
                if len(names) < 8:
                    names.append(keys.pitch_name(step.text, alt, (octave.text or "4").strip()))
            key_el = None
            for attrs in _findall(measure, "attributes"):
                k = _find(attrs, "key")
                if k is not None:
                    key_el = k
            key_txt = ""
            if key_el is not None:
                f = _find(key_el, "fifths")
                if f is not None and (f.text or "").strip():
                    try:
                        key_txt = keys.key_name(int(f.text.strip()))
                    except ValueError:
                        key_txt = ""
            clef_txt = ""
            for attrs in _findall(measure, "attributes"):
                c = _find(attrs, "clef")
                if c is not None:
                    s = _find(c, "sign")
                    l = _find(c, "line")
                    if s is not None:
                        code = {"G": "treble", "F": "bass", "C": "alto"}.get((s.text or "").strip())
                        if code == "alto" and l is not None and (l.text or "").strip() == "4":
                            code = "tenor"
                        clef_txt = instruments.CLEF_LABELS.get(code, "") if code else ""
            rows.append({"no": no, "key": key_txt, "clef": clef_txt,
                         "count": count, "notes": names})
            if len(rows) >= limit_measures:
                break
    return rows


def _verify(src_path, dst_path, p):
    """自己验一遍：每个音的音高差应当正好等于 delta（+谱号八度）。"""
    try:
        a = load(src_path)
        b = load(dst_path)
    except TransposeError:
        return False
    na, nb = a.notes(), b.notes()
    if len(na) != len(nb):
        return False
    want = p["delta"] + 12 * p["clef_octave"]

    def chroma(pitch):
        step = _find(pitch, "step")
        alter = _find(pitch, "alter")
        octave = _find(pitch, "octave")
        if step is None or octave is None:
            return None
        try:
            alt = int(round(float((alter.text or "0").strip()))) if alter is not None else 0
            return keys.natural_chroma(keys.letter_index(step.text), int((octave.text or "4").strip())) + alt
        except ValueError:
            return None

    for (_noa, pa), (_nob, pb) in zip(na, nb):
        ca, cb = chroma(pa), chroma(pb)
        if ca is None or cb is None:
            continue
        if cb - ca != want:
            return False
    return True


# ---------------------------------------------------------------- 对外
def source_meta(path, title=""):
    """给页面自动填表用：曲名、调号、谱号、小节数、有没有缺调号、几个声部。"""
    score = load(path)
    segs = score.key_segments()
    clefs = score.clefs()
    measures = 0
    for part in score.parts[:1]:
        measures = len(score.measures(part))
    part_count = len(score.parts)
    clef_code = ""
    if clefs:
        sign, line = clefs[0][1], clefs[0][2]
        clef_code = {"G": "treble", "F": "bass"}.get(sign, "")
        if sign == "C":
            clef_code = "tenor" if line == 4 else "alto"
    declared = score.transpose_chromatic()
    return {
        "title": title,
        "measures": measures,
        "part_count": part_count,
        "multi_part": part_count > 1,
        "key_segments": [{"measure": no, "fifths": f, "key": keys.key_name(f, m),
                          "label": keys.key_signature_label(f)} for no, f, m in segs],
        "key_confident": bool(segs),
        "clef": clef_code,
        "clef_label": instruments.CLEF_LABELS.get(clef_code, ""),
        "declared_transpose": declared,
        "parts": score.part_names(),
        "engine": "builtin",
    }


def describe(p, rng, verified):
    """把 plan 翻成人话，前端直接拿去显示。"""
    return {
        "ok": True,
        "delta": p["delta"],
        "steps": p["steps"],
        "engine": "builtin",
        "spelling_ok": True,   # 内置引擎的拼写是算出来的，天然校准
        "verified": bool(verified),
        "missing_key": p["missing_key"],
        "source_key": keys.key_name(p["source_segments"][0][1], p["source_segments"][0][2]),
        "target_key": keys.key_name(p["target_segments"][0][1], p["target_segments"][0][2]),
        "target_label": keys.key_signature_label(p["target_segments"][0][1]),
        "key_changes": [{"measure": no, "key": keys.key_name(f, m),
                         "label": keys.key_signature_label(f)}
                        for no, f, m in p["target_segments"]],
        "clef": p.get("clef") or "",
        "clef_label": instruments.CLEF_LABELS.get(p.get("clef") or "", ""),
        "clef_octave": p.get("clef_octave") or 0,
        "instrument": instruments.label(p.get("target_instrument")) if p.get("target_instrument") else "",
        "range": rng,
    }


def transpose_file(src_path, dst_path, opts):
    """读 src、按 opts 移调、写到 dst，返回 (结果说明, 预览行)。"""
    score = load(src_path)
    p = plan(score, opts)
    prefer_flat = (p["target_segments"][0][1] < 0)
    lows, highs = _apply_notes(score, p, prefer_flat)
    _apply_keys(score, p)
    _apply_clef(score, p)
    _apply_transpose_element(score, p)
    score.save(dst_path)

    ok = _verify(src_path, dst_path, p)
    rng = instruments.range_check(p.get("target_instrument"), lows, highs)

    result = describe(p, rng, ok)
    return result, _preview(load(dst_path))
