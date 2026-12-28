"""移调模块回归：调号算术、拼写、谱号语义、乐器记谱、缺调号兜底、两个引擎对拍。

跑法：在项目根目录执行
    python -m unittest discover -s tests -v

背景（2026-12-28 新功能）：前端加「移调」页，后端 transpose_module 只做 MusicXML 后处理，
不碰 HOMR 识别主流程。这里钉住几条容易回归的语义：
1. 目标调：C 大调降到降 B 是 -2 个半音、写「降 2 个」，中途那一段 F 调跟着变降 E；
2. 换谱号本身不改音高：只换 <clef> 时 delta 必须 0，加 clef_octave 才整体挪八度；
3. 乐器适配按记谱规则：长号（实音）转小号（降 B）记谱要 +2、谱号换高音谱；
4. 谱面里没有调号也能转：按 C 大调兜底，并明确告诉前端 missing_key。
"""

import os
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from transpose_module import engine, keys, instruments  # noqa: E402

try:
    from transpose_module import music21_engine
    HAS21 = music21_engine.available()
except Exception:  # noqa: BLE001
    music21_engine = None
    HAS21 = False

# 一份最小的单声部谱：C 大调、低音谱号、2/4，第 3 小节起转 F 大调
SRC = """<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="4.0">
 <part-list><score-part id="P1"><part-name>Trombone</part-name></score-part></part-list>
 <part id="P1">
  <measure number="1">
   <attributes><divisions>2</divisions>
    <key><fifths>0</fifths></key><time><beats>2</beats><beat-type>4</beat-type></time>
    <clef><sign>F</sign><line>4</line></clef></attributes>
   <note><pitch><step>B</step><alter>-1</alter><octave>2</octave></pitch><duration>1</duration><type>eighth</type></note>
   <note><pitch><step>D</step><octave>3</octave></pitch><duration>1</duration><type>eighth</type></note>
  </measure>
  <measure number="2">
   <note><pitch><step>F</step><alter>1</alter><octave>3</octave></pitch><duration>1</duration><type>eighth</type></note>
   <note><pitch><step>A</step><octave>3</octave></pitch><duration>1</duration><type>eighth</type></note>
  </measure>
  <measure number="3">
   <attributes><key><fifths>-1</fifths></key></attributes>
   <note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration><type>eighth</type></note>
   <note><pitch><step>E</step><octave>4</octave></pitch><duration>1</duration><type>eighth</type></note>
  </measure>
 </part>
</score-partwise>
"""

NO_KEY = SRC.replace("<key><fifths>0</fifths></key>", "").replace(
    "<attributes><key><fifths>-1</fifths></key></attributes>", "")

# 两段谱（钢琴那种双谱表）：第一声部照旧，第二声部只有一小节低音
TWO_PART = (
    SRC
    .replace('<part-list><score-part id="P1"><part-name>Trombone</part-name></score-part></part-list>',
             '<part-list><score-part id="P1"><part-name>Right</part-name></score-part>'
             '<score-part id="P2"><part-name>Left</part-name></score-part></part-list>')
    .replace(""" </part>
</score-partwise>""", """ </part>
 <part id="P2">
  <measure number="1">
   <attributes><divisions>2</divisions>
    <key><fifths>0</fifths></key>
    <clef><sign>F</sign><line>4</line></clef></attributes>
   <note><pitch><step>C</step><octave>3</octave></pitch><duration>1</duration><type>eighth</type></note>
  </measure>
 </part>
</score-partwise>""")
)


class TransposeCase(unittest.TestCase):
    """每个用例自己一份临时目录 + 一首谱。"""

    source = SRC

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmpdir = self._tmp.name
        self.src = os.path.join(self.tmpdir, "src.musicxml")
        with open(self.src, "w", encoding="utf-8") as fh:
            fh.write(self.source)

    def tearDown(self):
        self._tmp.cleanup()

    def run_opts(self, opts, name="out"):
        dst = os.path.join(self.tmpdir, name + ".musicxml")
        result, preview = engine.transpose_file(self.src, dst, opts)
        self.assertTrue(os.path.isfile(dst))
        return result, preview


class TestKeyMath(unittest.TestCase):
    def test_c_to_bflat_is_minus_two(self):
        self.assertEqual(keys.transpose_key(0, -2), keys.chroma_to_fifths(keys.chroma_of_key("Bb", "major")))
        self.assertEqual(keys.key_name(keys.transpose_key(0, -2), "major"), "Bb")

    def test_label_counts_accidentals(self):
        self.assertEqual(keys.key_signature_label(0), "没有升降号")
        self.assertEqual(keys.key_signature_label(2), "升 2 个")
        self.assertEqual(keys.key_signature_label(-2), "降 2 个")

    def test_interval_steps(self):
        # 大二度 = 1 级，纯四度 = 3 级，纯五度 = 4 级，纯八度 = 7 级
        self.assertEqual(keys.diatonic_steps(2), 1)
        self.assertEqual(keys.diatonic_steps(5), 3)
        self.assertEqual(keys.diatonic_steps(7), 4)
        self.assertEqual(keys.diatonic_steps(12), 7)

    def test_spelling(self):
        # 字母该跟着音程走：F 位置上写升 F，不许换成降 G
        letter, alter, _octave = keys.spell(keys.letter_index("F"), 66, keep_letter=True)
        self.assertEqual(letter, "F")
        self.assertEqual(alter, 1)
        # B♭ 不能因为"升号调脸好看"被换成 A♯（2026-12-28 修的坑）
        letter, alter, _octave = keys.spell(keys.letter_index("B"), 82, False, keep_letter=True)
        self.assertEqual((letter, alter), ("B", -1))
        self.assertEqual(keys.pitch_name("B", -1, 2), "B♭2")


class TestTranspose(TransposeCase):
    def test_key_change_follows_midway_modulation(self):
        result, preview = self.run_opts({"mode": "key", "target_key": "Bb", "target_mode": "major"})
        self.assertEqual(result["delta"], -2)
        self.assertTrue(result["verified"])
        changes = result["key_changes"]
        self.assertEqual((changes[0]["measure"], changes[0]["key"]), (1, "Bb"))
        self.assertEqual((changes[1]["measure"], changes[1]["key"]), (3, "Eb"))
        # B♭2 往下降全音 → A♭2
        self.assertEqual(preview[0]["notes"][0], "A♭2")
        self.assertEqual(preview[2]["key"], "Eb")

    def test_clef_switch_keeps_pitch(self):
        result, _ = self.run_opts({"mode": "key", "target_key": "C", "clef": "treble"})
        self.assertEqual(result["delta"], 0)
        self.assertEqual(result["clef"], "treble")
        self.assertTrue(result["verified"])

    def test_clef_octave_shifts(self):
        result, preview = self.run_opts({"mode": "key", "target_key": "C", "clef": "treble", "clef_octave": 1})
        self.assertEqual(result["delta"], 0)
        self.assertTrue(result["verified"])
        # 音名不变、只是整体高八度：B♭2 → B♭3
        self.assertEqual(preview[0]["notes"][0], "B♭3")

    def test_instrument_trombone_to_trumpet(self):
        result, _ = self.run_opts({
            "mode": "instrument", "source_instrument": "trombone", "target_instrument": "trumpet_bflat",
        })
        self.assertEqual(result["delta"], 2)
        self.assertEqual(result["clef"], "treble")
        self.assertEqual(result["target_key"], "D")
        self.assertTrue(result["verified"])

    def test_semitones_down(self):
        result, _ = self.run_opts({"mode": "semitones", "semitones": -3})
        self.assertEqual(result["delta"], -3)
        self.assertEqual(result["target_key"], "A")

    def test_hand_filled_key_segments(self):
        result, _ = self.run_opts({
            "mode": "key", "target_key": "Eb", "target_mode": "major",
            "source_keys": [{"measure": 1, "key": "C", "mode": "major"},
                            {"measure": 3, "key": "F", "mode": "major"}],
        })
        self.assertEqual(result["delta"], 3)
        self.assertEqual([(c["measure"], c["key"]) for c in result["key_changes"]],
                         [(1, "Eb"), (3, "Ab")])

    def test_source_meta(self):
        meta = engine.source_meta(self.src, "测移调")
        self.assertTrue(meta["key_confident"])
        self.assertEqual(meta["clef"], "bass")
        self.assertEqual([s["key"] for s in meta["key_segments"]], ["C", "F"])


class TestMissingKey(TransposeCase):
    source = NO_KEY

    def test_missing_key_falls_back_to_c(self):
        meta = engine.source_meta(self.src, "无调号")
        self.assertFalse(meta["key_confident"])
        self.assertEqual(meta["key_segments"], [])
        result, _ = self.run_opts({"mode": "key", "target_key": "D", "target_mode": "major"})
        self.assertTrue(result["missing_key"])
        self.assertEqual(result["target_key"], "D")


class TestReviewFixes(TransposeCase):
    """2026-12-28 复核提的四条（单声部限制、补第 1 小节、拼写校准、音域提示）。"""

    def test_no_measure_one_gets_prepended(self):
        # 只填了第 3 小节的 F，接口直接传进来也得从第 1 小节的 C 起算
        result, _ = self.run_opts({
            "mode": "key", "target_key": "Eb", "target_mode": "major",
            "source_keys": [{"measure": 3, "key": "F", "mode": "major"}],
        })
        self.assertEqual(result["delta"], 3)
        self.assertEqual([(c["measure"], c["key"]) for c in result["key_changes"]],
                         [(1, "Eb"), (3, "Ab")])

    def test_spelling_ok_reported(self):
        result, _ = self.run_opts({"mode": "key", "target_key": "Bb", "target_mode": "major"})
        self.assertTrue(result["spelling_ok"])

    def test_range_has_total(self):
        result, _ = self.run_opts({
            "mode": "instrument", "source_instrument": "trombone", "target_instrument": "trumpet_bflat",
        })
        self.assertEqual(result["range"]["total"], 6)


class TestNoKeyNoMeasureOne(TransposeCase):
    source = NO_KEY

    def test_refuses_when_nothing_to_anchor(self):
        # 谱面没调号、用户又只给中途变调点：不许猜，直接报错让前端把原调填上
        with self.assertRaises(engine.TransposeError):
            engine.plan(engine.load(self.src), {
                "mode": "key", "target_key": "Eb", "target_mode": "major",
                "source_keys": [{"measure": 3, "key": "F", "mode": "major"}],
            })


class TestMultiPart(TransposeCase):
    source = TWO_PART

    def test_multi_part_flagged(self):
        meta = engine.source_meta(self.src, "双谱表")
        self.assertEqual(meta["part_count"], 2)
        self.assertTrue(meta["multi_part"])

    def test_single_part_not_flagged(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "one.musicxml")
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(SRC)
            meta = engine.source_meta(path, "单声部")
        self.assertEqual(meta["part_count"], 1)
        self.assertFalse(meta["multi_part"])


class TestInstruments(unittest.TestCase):
    def test_offsets(self):
        cat = {i["key"]: i for i in instruments.catalogue()}
        self.assertEqual(cat["trombone"]["offset"], 0)
        self.assertEqual(cat["trumpet_bflat"]["offset"], 2)
        self.assertEqual(cat["trombone_tc"]["offset"], 14)
        self.assertGreaterEqual(len(cat), 15)

    def test_range_check(self):
        # 小号实音音域 52–82：50 低一个，60 在范围内
        res = instruments.range_check("trumpet_bflat", [50], [60])
        self.assertEqual(res["below"], 1)
        self.assertEqual(res["above"], 0)
        self.assertEqual(res["total"], 1)

    def test_catalogue_carries_range(self):
        cat = {i["key"]: i for i in instruments.catalogue()}
        self.assertEqual(cat["trumpet_bflat"]["range"], [52, 82])
        self.assertEqual(cat["trombone"]["range"], [40, 70])


@unittest.skipUnless(HAS21, "没装 music21，跳过对拍")
class TestCrossEngine(TransposeCase):
    def test_two_engines_agree(self):
        opts = {"mode": "key", "target_key": "Bb", "target_mode": "major"}
        a, _ = engine.transpose_file(self.src, os.path.join(self.tmpdir, "a.musicxml"), opts)
        b, _ = music21_engine.transpose_file(self.src, os.path.join(self.tmpdir, "b.musicxml"), opts)
        self.assertTrue(music21_engine.cross_check(
            self.src, os.path.join(self.tmpdir, "a.musicxml"), os.path.join(self.tmpdir, "b.musicxml")))
        self.assertEqual(a["delta"], b["delta"])
        self.assertEqual(b["engine"], "music21")


if __name__ == "__main__":
    unittest.main()
