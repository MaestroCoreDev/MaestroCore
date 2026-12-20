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


if __name__ == "__main__":
    unittest.main()