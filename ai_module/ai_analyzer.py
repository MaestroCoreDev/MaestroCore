"""MaestroCore 模块 3：AI 谱面讲解引擎（豆包已接好，DeepSeek 留口子）

流程：Homr 的 MusicXML -> 结构化摘要 -> 模型通道 -> 练琴方案(JSON + 人话版)

直接跑（自动找项目里最新的 .musicxml）：
    python ai_module/ai_analyzer.py
指定文件、指定模型：
    python ai_module/ai_analyzer.py test_rectified.musicxml doubao
    python ai_module/ai_analyzer.py test_rectified.musicxml deepseek
"""

import glob
import json
import os
import sys

sys.dont_write_bytecode = True  # 不生成 __pycache__

AI_DIR = os.path.dirname(os.path.abspath(__file__))
APP_ROOT = os.path.dirname(AI_DIR)
if AI_DIR not in sys.path:
    sys.path.insert(0, AI_DIR)

from maestro_config import ARK_MODEL, DEEPSEEK_MODEL  # noqa: E402
from providers import PROVIDERS, ask_model  # noqa: E402
from xml_summary import apply_tempo_override, summarize_musicxml  # noqa: E402

SYSTEM_PROMPT = (
    "你是 MaestroCore 的乐谱辅导老师，服务对象是学乐器的学生。"
    "你只依据用户提供的乐谱结构化数据作答，数据里没有的内容不要编造。"
    "如果这是乐团/室内乐的总谱而不是独奏曲，要站在指定乐器的声部角度讲，"
    "重点指出该声部的独奏段、重要旋律段和与乐队配合的关键点。"
    "必须返回纯 JSON，不要 markdown 代码块，不要任何多余解释。"
)

USER_TEMPLATE = """这是一份乐谱的机器识别摘要，请据此制定练琴方案。

演奏者身份：{instrument_note}

谱面 OCR 文字（标题、作者、编者等，可能有识别错误）：
{score_text}

摘要：
{summary}

严格按下面 JSON 结构返回，字段名不要改：
{{
  "level": "入门 / 初级 / 中级 / 中高级 / 高级",
  "overview": "两三句话概括这首曲子练什么、难点在哪",
  "background": "乐曲风格与背景，简短；不确定就写保守推测并注明是推测",
  "piece_guess": {{
    "name": "据标题/作者推断的曲名，查不到就写原文标题",
    "composer": "作曲家或编者；不知道就写「未知」，不许编",
    "confidence": "确定 / 较可能 / 推测 / 无法判断",
    "reason": "凭什么这么判断，一句话"
  }},
  "ensemble_role": "这份谱里演奏者声部的角色：独奏 / 主力旋律 / 伴奏 / 齐奏 / 无法判断；说明依据",
  "solo_highlights": [
    {{"measures": "5-9", "type": "SOLO / 重要旋律 / 华彩段 / 与乐队呼应", "note": "这段要突出什么、气息或把位怎么处理"}}
  ],
  "practice_blocks": [
    {{"measures": "1-8", "tempo_bpm": 70, "focus": "这一块练什么", "tips": "怎么练，要具体可操作"}}
  ],
  "hard_spots": [
    {{"measures": "9-12", "why": "难点原因", "how": "分解练法"}}
  ],
  "tempo_notes": "速度变化处怎么处理，先慢到什么速度再回原速",
  "metronome_plan": [
    {{"start_measure": 1, "end_measure": 8, "bpm": 70, "beats": 4, "beat_type": 4}}
  ]
}}

硬要求：
1. practice_blocks 按由易到难、由慢到快排序；小节号必须来自摘要里真实存在的小节，不许超过第 {total_measures} 小节；
2. 慢练速度取原速的 60%~75%，取整数；
3. metronome_plan 从第 1 小节开始、到第 {total_measures} 小节结束，分段首尾相接、不重叠；
4. 如果谱面数据分不出是不是独奏段（例如只有单声部旋律、没有 SOLO 标记），
   solo_highlights 就给最像主旋律/最难上手的段落，并在 note 里写「依据旋律位置推测，需对谱确认」，不许硬说成 SOLO；
5. 要结合「谱面 OCR 文字」里的标题、作者、编者、乐器去推断是哪一首曲子：
   能对上是名曲的写「确定」或「较可能」，只有风格线索的写「推测」，查不到就写「无法判断」；
   composer 不知道就写「未知」，绝不编造作曲家和作品号；OCR 可能把字认错，判断时说明依据在哪个词上；
6. 中文作答，句子短，能直接照着练。"""


def _instrument_note(instrument, role=None):
    name = (instrument or "").strip()
    role = (role or "").strip()
    if not name and not role:
        return "未指定乐器，按谱面声部通用讲解"
    head = f"{name}演奏者" if name else "演奏者"
    if role == "伴奏":
        describe = (
            "这是一次伴奏（不是独奏）。请按伴奏的角度讲："
            "怎么跟主旋律对上拍子、进出点落在哪一小节、音量与音色怎么跟随，"
            "哪些段落只是铺垫、哪些地方要托住旋律，别把伴奏段说成 SOLO"
        )
    elif role == "独奏":
        describe = (
            "这是一次独奏。请按独奏的角度讲："
            "把旋律线、乐句呼吸、强弱的开口收口讲清楚，独奏段按 SOLO 处理"
        )
    else:
        describe = "按谱面声部实际角色讲解"
    if not name:
        return describe
    return (
        f"{head}（{role}）。{describe}，"
        f"技巧提示用{name}的说法（气息、把位、音准、音色）"
    )


def find_musicxml(app_root=APP_ROOT):
    """自动找 Homr 刚导出（最新）的 MusicXML。"""
    candidates = glob.glob(os.path.join(app_root, "*.musicxml"))
    if not candidates:
        for path in glob.glob(os.path.join(app_root, "**", "*.musicxml"), recursive=True):
            if os.sep + "homr-main" + os.sep in path:
                continue  # Homr 自带的示例文件不算
            candidates.append(path)
    if not candidates:
        return None
    return max(candidates, key=os.path.getmtime)


def _strip_fence(text):
    text = (text or "").strip()
    if text.startswith("```"):
        lines = text.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        while lines and lines[-1].strip().startswith("```"):
            lines = lines[:-1]
        text = "\n".join(lines)
    start, end = text.find("{"), text.rfind("}")
    if start >= 0 and end > start:
        text = text[start:end + 1]
    return text.strip()


def build_summary_payload(summary):
    """给模型的精简版摘要（去掉逐小节明细，只留轮廓）。"""
    payload = {k: v for k, v in summary.items() if k != "measures"}
    payload["measures_outline"] = [
        {k: m[k] for k in ("measure", "notes", "shortest_note", "bpm") if k in m}
        for m in summary.get("measures", [])
    ]
    return payload


def _try_repair_json(text):
    """模型输出被截断时，尽力把括号/引号补全，救回前面已经完整的字段。"""
    depth = []
    in_str = False
    escape = False
    for ch in text:
        if in_str:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch in "{[":
            depth.append("}" if ch == "{" else "]")
        elif ch in "}]" and depth:
            depth.pop()

    fixed = text.rstrip().rstrip(",")
    if in_str:
        fixed += '"'
    # 截断可能停在 “键:” 后面，补个 null 让它合法
    if fixed.endswith(":"):
        fixed += "null"
    fixed += "".join(reversed(depth))
    fixed = fixed.replace(",}", "}").replace(",]", "]")
    try:
        return json.loads(fixed)
    except json.JSONDecodeError:
        return None


def ask_with_provider(provider, summary, instrument=None, score_text=None, role=None):
    """选通道 -> 拼提示词 -> 拿回答 -> 尽力解析 JSON（截断会自动重试一次）。"""
    text_lines = [t["text"] for t in (score_text or [])]
    user = USER_TEMPLATE.format(
        summary=json.dumps(build_summary_payload(summary), ensure_ascii=False),
        total_measures=summary["total_measures"],
        instrument_note=_instrument_note(instrument, role),
        score_text=" / ".join(text_lines) if text_lines else "（没读到文字）",
    )

    last_raw = ""
    for attempt in (1, 2):
        raw = ask_model(provider, SYSTEM_PROMPT, user)
        last_raw = raw
        cleaned = _strip_fence(raw)
        try:
            parsed = json.loads(cleaned)
        except json.JSONDecodeError:
            parsed = None
        if isinstance(parsed, dict):
            return parsed, raw
        if parsed is not None:
            # JSON 合法但不是对象（[] / "ok" / 123）：下游全都按字典用，
            # 以前这里直接 return，一进 _normalize 就 AttributeError
            print(f"[警告] 模型返回的顶层是 {type(parsed).__name__}，不是对象，按解析失败处理")
        repaired = _try_repair_json(cleaned)
        if repaired and isinstance(repaired, dict) and len(repaired) >= 3:
            print("[警告] 模型输出不完整，已补全括号救回可用字段（建议复核一次）")
            return repaired, raw
        if attempt == 1:
            print("[重试] 模型没返回合法 JSON 对象，重新请求一次...")

    return {"raw": last_raw, "parse_error": "模型未返回合法 JSON，已保留原文"}, last_raw


def _as_int(value, default=0, lo=None, hi=None):
    try:
        n = float(value)
        if n != n or n in (float("inf"), float("-inf")):     # NaN / inf 直接当无效
            return default
        n = int(n)
    except (TypeError, ValueError, OverflowError):
        return default
    if lo is not None:
        n = max(lo, n)
    if hi is not None:
        n = min(hi, n)
    return n


def _dict_items(value, limit, key_note="note"):
    """集合字段统一成「字典列表」。

    模型经常把对象列表写成字符串列表，或者混进数字、None。下游（后端打印、
    前端 renderResult）全都按字典读 .get()，所以这里只放字典出去：
    字符串救成 {key_note: 原文}，其它一律丢掉。
    """
    if not isinstance(value, list):
        return []
    out = []
    for x in value:
        if isinstance(x, dict):
            out.append(dict(x))
        elif isinstance(x, str) and x.strip():
            out.append({key_note: x.strip()[:300]})
        if len(out) >= limit:
            break
    return out


def _normalize(result, summary):
    """补齐缺字段，并用摘要兜底节拍器分段，保证下游不因缺键报错。

    AI 的 JSON 是“尽力解析”出来的，形状不能信：plan 可能是 dict、条目可能是字符串、
    bpm 可能是 "快一点"、小节号可能是 9999。以前这些直接进节拍器和前端，
    一个字段不对整页就白屏。这里按类型逐个捏一遍，捏不出来的丢掉。
    """
    if not isinstance(result, dict):          # 兜底：上层万一给了非字典
        result = {}
    for key, default in (
        ("level", "未评定"), ("overview", ""), ("background", ""),
        ("ensemble_role", "无法判断"), ("solo_highlights", []),
        ("piece_guess", {}),
        ("practice_blocks", []), ("hard_spots", []), ("tempo_notes", ""),
    ):
        if not isinstance(result.get(key), type(default)):
            result[key] = default
    for key in ("level", "overview", "background", "ensemble_role", "tempo_notes"):
        if not isinstance(result.get(key), str):
            result[key] = str(result.get(key) or "")
    # 这三组下游都在 .get()，只放字典出去（字符串救成 {note: 原文}）
    result["solo_highlights"] = _dict_items(result.get("solo_highlights"), 12)
    result["hard_spots"] = _dict_items(result.get("hard_spots"), 20)
    result["practice_blocks"] = _dict_items(result.get("practice_blocks"), 20)

    total = max(1, _as_int(summary.get("total_measures"), 1))
    raw_plan = result.get("metronome_plan")
    if not isinstance(raw_plan, list):
        raw_plan = []
    plan = []
    for item in raw_plan:
        if not isinstance(item, dict):
            continue
        entry = {k: v for k, v in item.items() if isinstance(k, str)}
        start = _as_int(entry.get("start_measure"), 1, 1, total)
        end = _as_int(entry.get("end_measure"), start, start, total)
        entry["start_measure"] = start
        entry["end_measure"] = max(start, end)
        entry["bpm"] = _as_int(entry.get("bpm"), 60, 40, 208)     # 节拍器能跑的区间
        entry["beats"] = _as_int(entry.get("beats"), 4, 1, 16)
        entry["beat_type"] = _as_int(entry.get("beat_type"), 4, 1, 32)
        plan.append(entry)
    result["metronome_plan"] = plan

    if not plan:
        total = summary["total_measures"]
        tempos = summary["tempo_map"]
        times = summary["time_map"]
        for i, t in enumerate(tempos):
            start = t["measure"]
            end = tempos[i + 1]["measure"] - 1 if i + 1 < len(tempos) else total
            beats, beat_type = 4, 4
            for ts in times:
                if ts["measure"] <= start:
                    beats, beat_type = ts["beats"], ts["beat_type"]
            plan.append({"start_measure": start, "end_measure": end,
                         "bpm": max(40, int(t["bpm"] * 0.7)),
                         "beats": beats, "beat_type": beat_type})
        result["metronome_plan"] = plan

    # 练琴顺序可以乱，节拍器必须按小节从头到尾排
    result["metronome_plan"].sort(key=lambda p: p.get("start_measure", 1))
    return result


def _align_plan_to_tempo(result, summary):
    """谱面速度已经识别出来了，节拍器分段就不许再用 AI 猜的数。

    按 tempo_map 把每段的小节号和速度校正成谱面真值，AI 只保留它的练习提示。
    """
    tempos = summary.get("tempo_map") or []
    total = int(summary.get("total_measures") or 0)
    # 以前这里是 len(tempos) < 2 直接返回：全曲只有一个速度（最常见的情况）
    # 反而完全不对齐，AI 猜的 bpm 原封不动进了节拍器。一段速度也是真值。
    if not tempos or not total:
        return result

    tempos = sorted(tempos, key=lambda t: int(t.get("measure") or 1))
    if int(tempos[0].get("measure") or 1) > 1:
        # 第一处速度不在第一小节：开头那几小节按同一个速度算，别留空洞
        tempos = [{"measure": 1, "bpm": tempos[0]["bpm"]}] + tempos

    segs = []
    for i, t in enumerate(tempos):
        start = int(t["measure"])
        end = int(tempos[i + 1]["measure"]) - 1 if i + 1 < len(tempos) else total
        if end < start:
            continue
        # 节拍器只认 40～208（metronome.py / metronome.js 的夹取范围），
        # 谱面识别出的 30 或 240 直接塞进去，指针会跑到范围外
        bpm = max(40, min(208, int(round(t["bpm"]))))
        segs.append({"start_measure": start, "end_measure": end, "bpm": bpm})

    old = result.get("metronome_plan") or []
    times = summary.get("time_map") or []
    plan = []
    for seg in segs:
        tip = None
        for item in old:
            if not isinstance(item, dict):
                continue
            a = int(item.get("start_measure", 1))
            b = int(item.get("end_measure", 1))
            overlap = min(b, seg["end_measure"]) - max(a, seg["start_measure"]) + 1
            if overlap > 0 and (tip is None or overlap > tip[0]):
                tip = (overlap, item)
        entry = dict(tip[1]) if tip else {}
        entry.update({"start_measure": seg["start_measure"],
                      "end_measure": seg["end_measure"],
                      "bpm": seg["bpm"]})
        # 拍号也跟着谱面真值走：以前只改 bpm，AI 把 3/4 说成 4/4 时，
        # 节拍器整段按 4 拍重音，听着就是错的。
        beats, beat_type = 4, 4
        for ts in times:
            if int(ts.get("measure") or 1) <= seg["start_measure"]:
                beats, beat_type = int(ts.get("beats") or 4), int(ts.get("beat_type") or 4)
        entry["beats"] = beats
        entry["beat_type"] = beat_type
        plan.append(entry)

    result["metronome_plan"] = plan
    # R-05：文案按速度来源说真话，手填/版面分析/自动识别不再一律写「版面分析」
    src = summary.get("tempo_source")
    result["tempo_basis"] = {"manual": "手填速度",
                             "image": "谱面速度（版面分析）"}.get(src, "谱面速度（自动识别）")
    print("    [分段] 按谱面真值重排：" + "；".join(
        f"{p['start_measure']}-{p['end_measure']} {p['bpm']}BPM" for p in plan))
    return result


# 谱面真值来源：这些来源下节拍器分段必须按 tempo_map 对齐，AI 只保留练习提示。
# 抽成常量是为了让「ocr 也要对齐」这条分支能被回归测试钉住。
SCORE_TRUTH_SOURCES = ("image", "manual", "ocr")


def _plan_covers(plan, total):
    """R-04：AI 分段必须从第 1 小节起、首尾相接、一直铺到最后一小节。
    缺一段、叠一段、不从 1 开始，都不算覆盖全曲，不能拿去当节拍器方案。"""
    if not plan or total < 1:
        return False
    try:
        if int(plan[0].get("start_measure", 0)) != 1:
            return False
        cur = 1
        for p in plan:
            s = int(p.get("start_measure", 0))
            e = int(p.get("end_measure", 0))
            if s != cur or e < s:
                return False
            cur = e + 1
        return cur == total + 1
    except (TypeError, ValueError):
        return False


def _tempo_from_layout(page_paths):
    """版面分析版速度识别：谱行 → 小节线 → 小节号 → 速度标记落位。

    homr 不吐 imgpos，靠坐标落小节的老办法全部塌到第 1 小节，这里自己算。
    返回 (marks, total_measures) 或 (None, 0)。
    """
    if not page_paths:
        return None, 0
    try:
        from tempo_map import build_tempo_map
        marks, info = build_tempo_map(page_paths)
    except Exception as exc:  # noqa: BLE001
        print(f"    [速度] 版面分析跳过：{exc}")
        return None, 0
    total = int(info.get("total_measures") or 0)
    if total < 10:
        return None, 0
    # 两处以上速度：可靠，直接用。
    if len(marks) >= 2:
        return marks, total
    # 全曲只有一个速度、而且就标在开头：这也是真值（最常见的一种谱面），
    # 以前这里一律当失败扔掉，整段节拍器就退化成 AI 猜的数了。
    if len(marks) == 1 and int(marks[0].get("measure") or 0) <= 1:
        return marks, total
    return None, 0


def analyze_music_with_ai(xml_path=None, model_name="doubao", save=True,
                          tempo_spec=None, image_path=None, instrument=None,
                          image_paths=None, title=None, role=None):
    """Homr 出了 XML 就能直接跑。返回 {source_file, summary, ai}。

    tempo_spec：人工指定速度，格式 "1:96,13:120"，优先级最高；
    image_path：给了就自动 OCR 谱面上的速度标记（Largo ♩=96 这类），不用手填；
    instrument：演奏乐器（如 长号）。乐队总谱会按这个声部讲独奏段和重点。
    title：人工填的曲名，填了就压过谱面推断（历史记录也按它命名）；
    role：独奏 / 伴奏，决定 AI 站在什么角度讲这段谱。
    """
    provider = (model_name or "doubao").lower()
    print("\n>>> [模块 3] AI 谱面讲解引擎")
    print(f"    通道：{provider}｜模型：{ARK_MODEL if provider != 'deepseek' else DEEPSEEK_MODEL}")

    if provider not in PROVIDERS:
        print(f"[中断] 不认识的模型通道：{provider}，可选 {', '.join(PROVIDERS)}")
        return None

    if xml_path is None:
        xml_path = find_musicxml()
    if not xml_path or not os.path.exists(xml_path):
        print("[中断] 项目里没找到 Homr 导出的 .musicxml，先把流水线跑到第二步。")
        return None
    print(f"    谱面文件：{xml_path}")

    try:
        summary = summarize_musicxml(xml_path)
    except Exception as exc:
        print(f"[中断] MusicXML 解析失败：{exc}")
        return None

    # 人工填的曲名最可靠：谱面 OCR/推断经常把标题认成乱码（比如单个字母）
    manual_title = (title or "").strip()
    if manual_title:
        summary["title"] = manual_title
        summary["title_source"] = "manual"
        print(f"    [曲名] 用人工填的：{manual_title}")

    # 本次运行的副产物（放大图、页眉裁剪、OCR 原文）统一进 temp_debug
    debug_owner = False
    try:
        import debug_store
        debug_owner = debug_store.path() is None   # 流水线已开会话就复用它
        debug_store.begin_session(summary.get("title") or "")
    except Exception:  # noqa: BLE001
        debug_store = None
        debug_owner = False

    if tempo_spec:
        try:
            summary = apply_tempo_override(summary, tempo_spec, strict=True)
            print("    [速度] 人工指定：" + "；".join(
                f"第 {t['measure']} 小节起 {t['bpm']} BPM" for t in summary["tempo_map"]))
        except ValueError as exc:
            print(f"[中断] {exc}")
            if debug_owner and debug_store:
                debug_store.end_session()
            return None
    else:
        pages = list(image_paths or [])
        if not pages and image_path and os.path.exists(image_path):
            pages = [image_path]
        marks, layout_total = _tempo_from_layout(pages)
        if marks:
            # 谱面版式自己数出来的小节数比 homr 靠谱（homr 会把多小节休止当成小节）
            if layout_total:
                summary["total_measures"] = layout_total
            summary = apply_tempo_override(summary, ",".join(
                f"{int(m['measure'])}:{int(round(m['bpm']))}" for m in marks))
            summary["tempo_source"] = "image"
            summary["tempo_ocr"] = marks
            summary["tempo_note"] = "按谱面版式定位到小节（版面分析，不需要 homr 坐标）"
            print("    [速度] 版面分析识别：" + "；".join(
                f"第 {m['measure']} 小节起 {int(m['bpm'])} BPM（{m['text']}）" for m in marks))
            # 拍子骨架：空拍（整小节休止）/ 起拍（弱起），给节拍器和界面用
            try:
                from score_structure import analyze as _structure
                structure = _structure(pages)
                summary["structure"] = structure
                if structure.get("pickup"):
                    print(f"    [拍子] 开头是起拍：约 {structure['pickup']['beats']} 拍")
                if structure.get("empty"):
                    print("    [拍子] 整小节空拍：" + "、".join(
                        f"{r['from']}–{r['to']}" if r["to"] != r["from"] else str(r["from"])
                        for r in structure["empty"]))
            except Exception as exc:
                print(f"    [拍子] 结构分析跳过：{exc}")
        elif image_path and os.path.exists(image_path):
            try:
                from tempo_ocr import detect_tempos, tempos_to_spec
                tempos = detect_tempos(image_path, summary)
                if tempos:
                    summary = apply_tempo_override(summary, tempos_to_spec(tempos))
                    summary["tempo_ocr"] = tempos
                    summary["tempo_source"] = "ocr"
                    print("    [速度] 从谱面自动识别：" + "；".join(
                        f"第 {t['measure']} 小节起 {int(t['bpm'])} BPM（{t['text']}，{t['source']}）"
                        for t in tempos))
                else:
                    print("    [速度] 谱面没识别到速度标记，沿用 homr 默认 120")
            except Exception as exc:
                print(f"    [速度] 自动识别跳过：{exc}")

    print(f"    {summary['title']}｜{summary['total_measures']} 小节｜"
          f"{summary['total_notes']} 音符｜约 {summary['estimated_duration_sec']} 秒")

    print(f"    演奏乐器：{instrument or '未指定'}")

    score_text = None
    if image_path and os.path.exists(image_path):
        try:
            from tempo_ocr import page_text
            score_text = page_text(image_path)
            if score_text:
                print("    [页眉文字] " + " / ".join(t["text"] for t in score_text))
        except Exception as exc:
            print(f"    [页眉文字] 识别跳过：{exc}")

    ai_error = None
    try:
        from progress import Ticker
        with Ticker("正在思考", "已思考"):
            result, _raw = ask_with_provider(provider, summary, instrument=instrument,
                                             score_text=score_text, role=role)
    except RuntimeError as exc:
        # 识别已经成功、只是讲解没连上：以前这里直接 return None，
        # 结果整首谱子白认一遍，历史里什么都不留。现在退化成“只有谱面数据”的记录。
        ai_error = str(exc)
        print(f"[提醒] AI 讲解没连上，先保留识别结果：{exc}")
        result = {}

    result = _normalize(result, summary)
    if ai_error:
        result["ai_error"] = ai_error
        result["overview"] = result.get("overview") or "这次 AI 讲解没连上，谱面识别与节拍器分段已保存。"

    # 谱面速度是真值：小节分段和 BPM 一律按它来，AI 的 BPM 只当参考。
    # ocr 也是谱面真值（detect_tempos 读出 ≥2 个标记时），同样要对齐，
    # 不然 tempo_map 是 OCR 的、metronome_plan 还是 AI 猜的，前后打架。
    if summary.get("tempo_source") in SCORE_TRUTH_SOURCES:
        result = _align_plan_to_tempo(result, summary)

    # 只在谱面真没读出速度（0 或 1 个标记、也不是版面分析/手填/OCR）时，才拿 AI 的分段兜底
    if summary.get("tempo_source") not in SCORE_TRUTH_SOURCES \
            and len(summary.get("tempo_ocr") or []) <= 1 and not tempo_spec:
        plan = result.get("metronome_plan") or []
        total = summary.get("total_measures") or 0
        covered = _plan_covers(plan, total)
        if covered:
            spec = ",".join(
                f"{int(p['start_measure'])}:{int(p['bpm'])}" for p in plan)
            try:
                summary = apply_tempo_override(summary, spec)
                summary["tempo_source"] = "ai"
                summary["tempo_note"] = "谱面速度标记不完整，按 AI 判断的段落速度"
                result["tempo_basis"] = "AI 判断的分段速度（谱面未标清）"
                print("    [速度] 谱面没写清楚，改用 AI 的分段速度："
                      + "；".join(f"{p['start_measure']}-{p['end_measure']} 小节 {p['bpm']}BPM"
                                  for p in plan))
            except ValueError as exc:
                print(f"    [速度] AI 分段速度套用失败：{exc}")
        elif plan and total:
            # R-04：AI 分段有缺口/重叠/没铺满，不能直接用，回退按谱面 tempo_map 的整曲方案
            tempos = summary.get("tempo_map") or [{"measure": 1, "bpm": 120}]
            times = summary.get("time_map") or []
            fb = []
            for i, t in enumerate(tempos):
                start = int(t.get("measure") or 1)
                end = int(tempos[i + 1]["measure"]) - 1 if i + 1 < len(tempos) else total
                if end < start:
                    continue
                beats, beat_type = 4, 4
                for ts in times:
                    if int(ts.get("measure") or 1) <= start:
                        beats, beat_type = int(ts.get("beats") or 4), int(ts.get("beat_type") or 4)
                fb.append({"start_measure": start, "end_measure": end,
                           "bpm": max(40, min(208, int(round(float(t.get("bpm") or 120)) * 0.7))),
                           "beats": beats, "beat_type": beat_type})
            if fb:
                result["metronome_plan"] = fb
                result["tempo_basis"] = "谱面速度（AI 分段不完整，已回退整曲方案）"
                print("    [分段] AI 分段有缺口/重叠，回退按谱面速度的整曲方案")

    payload = {
        "source_file": os.path.basename(xml_path),
        "provider": provider,
        "instrument": instrument or "",
        "role": role or "",
        "score_text": [t["text"] for t in (score_text or [])],
        "summary": summary,
        "ai": result,
        "ai_error": ai_error or "",
    }

    print("\n[AI 讲解]")
    print(f"    难度：{result['level']}")
    guess = result.get("piece_guess") or {}
    if guess.get("name"):
        print(f"    曲目推测：{guess.get('name')}｜{guess.get('composer', '未知')}"
              f"｜把握度：{guess.get('confidence', '')}（{guess.get('reason', '')}）")
    if result["overview"]:
        print(f"    概览：{result['overview']}")
    if result["background"]:
        print(f"    背景：{result['background']}")
    if result["ensemble_role"]:
        print(f"    声部角色：{result['ensemble_role']}")
    for solo in result["solo_highlights"]:
        if not isinstance(solo, dict):
            continue
        print(f"    ★ {solo.get('type', '重点段')} {solo.get('measures')}｜{solo.get('note')}")
    for blk in result["practice_blocks"]:
        if not isinstance(blk, dict):
            continue
        print(f"    第 {blk.get('measures')} 小节｜{blk.get('tempo_bpm')} BPM｜"
              f"{blk.get('focus')}｜{blk.get('tips')}")
    for spot in result["hard_spots"]:
        if not isinstance(spot, dict):
            continue
        print(f"    难点 {spot.get('measures')}：{spot.get('why')} -> {spot.get('how')}")
    if result["tempo_notes"]:
        print(f"    速度：{result['tempo_notes']}")
    print("    节拍器分段：" + "；".join(
        f"{p['start_measure']}-{p['end_measure']} 小节 {p['bpm']}BPM {p['beats']}/{p['beat_type']}"
        for p in result["metronome_plan"]))

    if save:
        # 先归档到 history/（编号 + 曲名），再把根目录的 ai_result.json 写成最新指针
        folder = None
        try:
            from history_store import save_record
            folder = save_record(payload, xml_path)
            print(f"[归档] 已存入历史记录：{folder}（曲名：{payload['summary']['title']}）")
        except Exception as exc:
            print(f"[归档] 历史记录保存失败（不影响本次结果）：{exc}")

        out = os.path.join(APP_ROOT, "ai_result.json")
        with open(out, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
        print(f"[保存] 最新结果：{out}")

        try:
            if debug_store:
                debug_store.note("ai_level", result.get("level"))
                debug_store.note("piece_guess", result.get("piece_guess"))
                if debug_owner:          # 流水线开的会话由流水线自己收尾
                    debug_store.end_session()
        except Exception:  # noqa: BLE001
            pass
    return payload


if __name__ == "__main__":
    args = sys.argv[1:]
    options = {"--tempo": None, "--image": None, "--instrument": None}
    positional = []
    i = 0
    while i < len(args):
        if args[i] in options and i + 1 < len(args):
            options[args[i]] = args[i + 1]
            i += 2
            continue
        positional.append(args[i])
        i += 1

    target = positional[0] if positional else None
    model = positional[1] if len(positional) > 1 else "doubao"
    analyze_music_with_ai(target, model, tempo_spec=options["--tempo"],
                          image_path=options["--image"], instrument=options["--instrument"])
    print("\n========================================")
    print("           MaestroCore 运行结束         ")
    print("========================================")
