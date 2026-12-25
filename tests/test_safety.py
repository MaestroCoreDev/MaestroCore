"""MaestroCore 安全底线回归测试（无需起服务，直接调函数）。

跑法：在项目根目录执行
    python -m unittest discover -s tests -v

覆盖三块曾经真出过问题的地方：
1. 静态文件路径穿越（第二轮审查同批 P0）
2. 模型输出里该是字典却是字符串（第二轮审查 C-01 回归）
3. 模型顶层返回 list/str 而不是对象（H-01）
"""

import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
# server.py 里是 `import accounts` 这种平级导入，得把 api_server 也放进路径
sys.path.insert(0, os.path.join(ROOT, "api_server"))

from api_server import server            # noqa: E402
from ai_module import ai_analyzer        # noqa: E402


def _summary(total=20):
    return {
        "total_measures": total,
        "tempo_map": [{"measure": 1, "bpm": 96}],
        "time_map": [{"measure": 1, "beats": 3, "beat_type": 4}],
    }


class StaticPathTest(unittest.TestCase):
    """越界路径必须在读盘之前就被拒掉，一律返回 False。"""

    BAD = [
        "/assets/../privacy.html",
        "/assets/../../api_server/api_key.txt",
        "/assets/%2e%2e/x.js",
        "/../server.py.html",
        "/assets/sub/../app.js",
        "/assets/./app.js",
        "/assets//app.js",
        "/",
        "/api_key.txt",
        "/assets/../../.env",
    ]

    def test_rejects_traversal(self):
        handler = object.__new__(server.Handler)
        for route in self.BAD:
            with self.subTest(route=route):
                self.assertFalse(handler._static(route),
                                 f"越界路径被试通过了：{route}")

    def test_suffix_whitelist(self):
        handler = object.__new__(server.Handler)
        # 就算留在前端目录里，txt/json/py 也不该被当静态资源发出去
        for route in ("/assets/key.txt", "/assets/data.json", "/assets/run.py"):
            with self.subTest(route=route):
                self.assertFalse(handler._static(route))

    def test_backslash_and_nul(self):
        handler = object.__new__(server.Handler)
        self.assertFalse(handler._static("/assets\\app.js"))
        self.assertFalse(handler._static("/assets/app.js\x00.png"))


class ModelOutputTest(unittest.TestCase):
    """模型返回的东西永远可能畸形，这里保证不抛异常、还能给出能用的结构。"""

    def test_normal_payload_survives(self):
        raw = {
            "title": "测试曲",
            "solo_highlights": [{"measures": "5-9", "type": "SOLO", "note": "突出"}],
            "hard_spots": [{"measures": "12", "note": "连续十六分"}],
            "practice_blocks": [{"measures": "1-4", "note": "慢练"}],
            "metronome_plan": [
                {"start_measure": 1, "end_measure": 4, "bpm": 96}
            ],
        }
        out = ai_analyzer._normalize(raw, _summary())
        self.assertIsInstance(out.get("solo_highlights", [])[0], dict)
        plan = ai_analyzer._align_plan_to_tempo(out, _summary())
        self.assertTrue(plan.get("metronome_plan"))
        first = plan["metronome_plan"][0]
        self.assertEqual(int(first.get("bpm")), 96)
        self.assertEqual(int(first.get("beats")), 3)
        self.assertEqual(int(first.get("beat_type")), 4)

    def test_strings_instead_of_dicts(self):
        raw = {
            "solo_highlights": ["第 5-9 小节是独奏"],
            "hard_spots": ["12 小节难"],
            "practice_blocks": ["先慢练 1-4"],
            "metronome_plan": "从 96 开始",
        }
        out = ai_analyzer._normalize(raw, _summary())   # 不许抛异常
        self.assertIsInstance(out, dict)
        for key in ("solo_highlights", "hard_spots", "practice_blocks"):
            for item in out.get(key) or []:
                self.assertIsInstance(item, dict, f"{key} 里还漏出非字典")

    def test_plan_falls_back_to_tempo_map(self):
        out = ai_analyzer._normalize({}, _summary())
        plan = out.get("metronome_plan") or []
        self.assertTrue(plan, "没有 plan 时必须按 tempo_map 兜底生成")
        self.assertEqual(int(plan[0]["bpm"]), 67)   # 96 * 0.7 取整

    def test_top_level_not_dict(self):
        for bad in ([], ["a"], "字符串", 3, None):
            with self.subTest(bad=bad):
                out = ai_analyzer._normalize(bad, _summary())
                self.assertIsInstance(out, dict)

    def test_as_int_edges(self):
        self.assertEqual(ai_analyzer._as_int("96", 0), 96)
        self.assertEqual(ai_analyzer._as_int("96.7", 0), 96)
        self.assertEqual(ai_analyzer._as_int("nan", 7), 7)
        self.assertEqual(ai_analyzer._as_int("inf", 7), 7)
        self.assertEqual(ai_analyzer._as_int("1e400", 7), 7)
        self.assertEqual(ai_analyzer._as_int(None, 7), 7)

    def test_dict_items_helper(self):
        got = ai_analyzer._dict_items(["一句话说明", {"note": "正常"}, 5], 10)
        self.assertEqual(len(got), 2)
        self.assertTrue(all(isinstance(x, dict) for x in got))


class TempAlignTest(unittest.TestCase):
    """改速度不能让相邻段 BPM 断崖，也不能把 40-208 之外的数写出去。"""

    def test_bpm_clamped(self):
        summary = {"total_measures": 4,
                   "tempo_map": [{"measure": 1, "bpm": 500}],
                   "time_map": [{"measure": 1, "beats": 4, "beat_type": 4}]}
        out = {"metronome_plan": [{"start_measure": 1, "end_measure": 2, "bpm": 500}]}
        res = ai_analyzer._align_plan_to_tempo(out, summary)
        for seg in res.get("metronome_plan") or []:
            self.assertLessEqual(int(seg.get("bpm")), 208)
            self.assertGreaterEqual(int(seg.get("bpm")), 40)


class PlanCoverageTest(unittest.TestCase):
    """R-04：AI 分段必须首尾相接铺满全曲，缺口/重叠/没从 1 开始都不算。"""

    def test_plan_covers(self):
        good = [{"start_measure": 1, "end_measure": 4},
                {"start_measure": 5, "end_measure": 10}]
        self.assertTrue(ai_analyzer._plan_covers(good, 10))
        gap = [{"start_measure": 1, "end_measure": 4},
               {"start_measure": 6, "end_measure": 10}]      # 缺第 5 小节
        self.assertFalse(ai_analyzer._plan_covers(gap, 10))
        overlap = [{"start_measure": 1, "end_measure": 5},
                   {"start_measure": 5, "end_measure": 10}]  # 第 5 小节叠了
        self.assertFalse(ai_analyzer._plan_covers(overlap, 10))
        late = [{"start_measure": 2, "end_measure": 10}]     # 没从 1 开始
        self.assertFalse(ai_analyzer._plan_covers(late, 10))
        short = [{"start_measure": 1, "end_measure": 8}]     # 没铺到结尾
        self.assertFalse(ai_analyzer._plan_covers(short, 10))
        self.assertFalse(ai_analyzer._plan_covers([], 10))


class TempoRangeTest(unittest.TestCase):
    """R-05：手填速度越界要明确报错；谱面真值仍走宽范围再由节拍器夹取。"""

    def test_strict_manual_range(self):
        from ai_module import xml_summary
        for bad in ("1:30", "1:220", "1:39", "1:209"):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    xml_summary.parse_tempo_spec(bad, strict=True)
        ok = xml_summary.parse_tempo_spec("1:96,13:120", strict=True)
        self.assertEqual(len(ok), 2)

    def test_score_truth_wide_range(self):
        from ai_module import xml_summary
        wide = xml_summary.parse_tempo_spec("1:30,9:240")   # 谱面真值允许 30–300
        self.assertEqual(wide[0]["bpm"], 30)
        with self.assertRaises(ValueError):
            xml_summary.parse_tempo_spec("1:29")
        with self.assertRaises(ValueError):
            xml_summary.parse_tempo_spec("1:301")

    def test_tempo_basis_by_source(self):
        # ocr 也是谱面真值，文案按来源区分（边角补修 1）
        for src, want in (("manual", "手填速度"),
                          ("image", "谱面速度（版面分析）"),
                          ("ocr", "谱面速度（自动识别）")):
            with self.subTest(src=src):
                summary = {"total_measures": 4,
                           "tempo_map": [{"measure": 1, "bpm": 96}],
                           "time_map": [{"measure": 1, "beats": 4, "beat_type": 4}],
                           "tempo_source": src}
                out = ai_analyzer._align_plan_to_tempo({"metronome_plan": []}, summary)
                self.assertEqual(out.get("tempo_basis"), want)

    def test_ocr_multi_tempo_really_aligned(self):
        # 分支测试：ocr + 多个速度标记时，AI 的整曲计划必须被 OCR 真值重排，
        # 不能只改文案。常量里少了 ocr 这条就会挂。
        self.assertIn("ocr", ai_analyzer.SCORE_TRUTH_SOURCES)
        summary = {
            "total_measures": 12,
            "tempo_source": "ocr",
            "tempo_map": [{"measure": 1, "bpm": 96}, {"measure": 7, "bpm": 120}],
            "time_map": [{"measure": 1, "beats": 3, "beat_type": 4},
                         {"measure": 7, "beats": 4, "beat_type": 4}],
        }
        ai = {"metronome_plan": [
            {"start_measure": 1, "end_measure": 12, "bpm": 60, "beats": 4, "beat_type": 4}]}
        out = ai_analyzer._align_plan_to_tempo(ai, summary)
        plan = out["metronome_plan"]
        self.assertEqual([(p["start_measure"], p["end_measure"], p["bpm"]) for p in plan],
                         [(1, 6, 96), (7, 12, 120)])
        self.assertEqual(plan[0]["beats"], 3)    # 拍号也跟 OCR 真值
        self.assertEqual(plan[1]["beats"], 4)


if __name__ == "__main__":
    unittest.main()