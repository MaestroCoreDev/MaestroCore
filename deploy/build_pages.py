# -*- coding: utf-8 -*-
"""
把 frontend_module 打成可以直接丢到 GitHub Pages 的静态站点。

用法（在项目根目录）：
    python deploy\\build_pages.py --api https://xxxx.natapp4.cc --domain maestrocore.cn

产物：deploy\\site\\
    - 六个页面 + assets（原样搬，保持相对路径）
    - theme.css（从 theme_module 拷一份做兜底配色）
    - CNAME（写好自定义域名，Pages 认这个文件）
    - .nojekyll（别让 Jekyll 处理 _ 开头的文件）

--api 是后端穿透地址，会被写进 config.js 前面的 window.MC_API_BASE。
不给 --api 就打成同源版本（只能配合本地/同域后端用）。
"""
import argparse
import shutil
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FRONT = ROOT / "frontend_module"
OUT = ROOT / "deploy" / "site"


def build(api_base: str, domain: str) -> None:
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True, exist_ok=True)

    # 1) 页面
    for html in sorted(FRONT.glob("*.html")):
        text = html.read_text(encoding="utf-8")
        # 根路径改成相对：Pages 的项目站点没有站点根，"/theme.css" 会 404
        text = text.replace('href="/theme.css"', 'href="theme.css"')
        text = text.replace("href='/theme.css'", "href='theme.css'")
        # 注入后端地址（必须排在 config.js 之前）
        if api_base:
            inject = '<script>window.MC_API_BASE=%s;</script>\n' % _js_str(api_base)
            text = re.sub(
                r'(<script src="assets/config\.js[^"]*"></script>)',
                lambda m: inject + m.group(1),
                text,
                count=1,
            )
        (OUT / html.name).write_text(text, encoding="utf-8")

    # 2) 静态资源
    shutil.copytree(FRONT / "assets", OUT / "assets")

    # 3) 主题色兜底
    theme = ROOT / "theme_module" / "theme.css"
    if theme.exists():
        shutil.copy2(theme, OUT / "theme.css")
    else:
        (OUT / "theme.css").write_text("/* 没找到 theme_module/theme.css */", encoding="utf-8")

    # 4) Pages 需要的两个标记文件
    (OUT / ".nojekyll").write_text("", encoding="utf-8")
    if domain:
        (OUT / "CNAME").write_text(domain.strip() + "\n", encoding="utf-8")

    files = sum(1 for _ in OUT.rglob("*") if _.is_file())
    size = sum(p.stat().st_size for p in OUT.rglob("*") if p.is_file()) / 1024 / 1024
    print(f"[ok] 输出 {OUT}")
    print(f"     文件 {files} 个，共 {size:.2f} MB")
    print(f"     API  : {api_base or '（同源，未注入）'}")
    print(f"     域名 : {domain or '（未写 CNAME）'}")


def _js_str(s: str) -> str:
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default="", help="后端穿透地址，例如 https://xxxx.natapp4.cc")
    ap.add_argument("--domain", default="maestrocore.cn", help="CNAME 域名")
    args = ap.parse_args()
    api = args.api.rstrip("/")
    if api and not api.startswith(("http://", "https://")):
        print("[错误] --api 要以 http:// 或 https:// 开头")
        return 2
    build(api, args.domain)
    return 0


if __name__ == "__main__":
    sys.exit(main())
