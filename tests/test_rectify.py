"""矫正模块回归：细长的「四边形」不许裁成空矫正图。

跑法：在项目根目录执行
    python -m unittest discover -s tests -v

背景（2026-12-26 真事故）：手机倒拍的谱子，装订条/桌边被 Canny 圈成一个四边形，
warp 出来一张几百字节的灰条，HOMR 报「No noteheads or clefs found」，
前端只看到「识别失败」。现在四边形面积不足整图 1/4 就不裁，直接输出整图。
"""

import os
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "rectify_module"))

try:
    import cv2
    import numpy as np
except ImportError:  # 没装 cv2 的机器跳过，不让整组测试红
    cv2 = None
    np = None

if cv2 is not None:
    import rectify  # noqa: E402


@unittest.skipIf(cv2 is None, "没装 cv2/numpy，跳过矫正回归")
class RectifyQuadGuardTest(unittest.TestCase):
    def _run(self, img):
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "in.png")
            dst = os.path.join(td, "out.png")
            self.assertTrue(cv2.imwrite(src, img))
            self.assertTrue(rectify.rectify_image(src, dst))
            out = cv2.imread(dst)
            self.assertIsNotNone(out)
            return out

    def test_thin_strip_falls_back_to_full_image(self):
        """只有左侧一条装订条：以前会被 warp 成灰条，现在必须输出整图。"""
        img = np.full((1200, 900, 3), 245, np.uint8)
        img[:, 20:60] = 40
        out = self._run(img)
        h, w = out.shape[:2]
        self.assertGreater(h * w, 0.9 * 1200 * 900)

    def test_full_page_quad_still_warps(self):
        """整页纸的大四边形照常矫正，不能因噎废食把正常裁剪也关掉。"""
        img = np.full((1200, 900, 3), 245, np.uint8)
        cv2.rectangle(img, (50, 50), (850, 1150), 60, 3)
        out = self._run(img)
        h, w = out.shape[:2]
        self.assertGreater(h * w, 0.5 * 1200 * 900)


if __name__ == "__main__":
    unittest.main()