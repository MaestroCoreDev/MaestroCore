"""MaestroCore 一条龙流水线：图像矫正 -> HOMR 识别 -> 豆包 AI 讲解 -> 归档

用法：
    py main_app\\run_pipeline.py                       # 默认处理根目录的 test.png
    py main_app\\run_pipeline.py 第一页.png 第二页.png   # 多页一起上，合并成一份谱子
    py main_app\\run_pipeline.py 谱.png --tempo 1:96,13:120 --instrument 长号

跑完之后：
    - 识别出的 .musicxml 自动收进 history\\NN_曲名\\score.musicxml（根目录不再堆文件）
    - 矫正图、放大图、页眉裁剪等副产物全部进 temp_debug\\<时间_曲名>\\
    - history\\index.json 是给以后 UI 历史记录页读的清单
"""

import os
import shutil
import subprocess
import sys
import time

sys.dont_write_bytecode = True  # 不生成 __pycache__，左侧目录保持干净

current_dir = os.path.dirname(os.path.abspath(__file__))
app_root = os.path.dirname(current_dir)

input_img = os.path.join(app_root, "test.png")


def _import_ai_module():
    ai_dir = os.path.join(app_root, "ai_module")
    if ai_dir not in sys.path:
        sys.path.insert(0, ai_dir)


def _clean_up(rectified_paths, session=None):
    """把矫正图、teaser 图挪进 temp_debug 本次会话的 preview/。"""
    print("\n>>> 收拾副产物（矫正图/预览图 -> temp_debug）...")
    folder = session
    if folder is None:
        try:
            import debug_store
            folder = debug_store.path()
        except Exception:  # noqa: BLE001
            folder = None
    if folder is None:
        folder = os.path.join(app_root, "temp_debug")
        os.makedirs(folder, exist_ok=True)

    for path in rectified_paths:
        teaser = os.path.splitext(path)[0] + "_teaser.png"
        for src in (teaser, path):
            if not os.path.exists(src):
                continue
            dst = os.path.join(str(folder), "preview", os.path.basename(src))
            # 这次矫正图本来就写在会话的 preview/ 里，别自己搬给自己
            if os.path.abspath(src) == os.path.abspath(dst):
                continue
            try:
                shutil.move(src, dst)
            except (OSError, FileNotFoundError):
                try:
                    shutil.move(src, os.path.join(str(folder), os.path.basename(src)))
                except (OSError, FileNotFoundError):
                    pass
    print("副产物已归类，根目录只留成品。")


def _archive_score(xml_path, payload, session=None):
    """谱面文件用完就收进历史记录文件夹；AI 没跑成的话先塞进本次副产物文件夹。"""
    if not (payload and payload.get("history_folder")):
        if session and os.path.exists(xml_path):
            target = os.path.join(str(session), "未归档")
            os.makedirs(target, exist_ok=True)
            shutil.move(xml_path, os.path.join(target, os.path.basename(xml_path)))
            print(f"[归档] AI 未完成，谱面先放进副产物：{target}")
        else:
            print("[归档] 没有历史记录编号，谱面文件先留在根目录。")
        return xml_path

    _import_ai_module()
    from history_store import HISTORY_DIR, finalize_score

    folder = HISTORY_DIR / payload["history_folder"]
    moved = finalize_score(xml_path, folder)
    if moved:
        print(f"[归档] 谱面已收进历史记录：{moved}")
        return str(moved)
    return xml_path


def _count_score(xml_path):
    """粗数一下这份谱有多少小节、多少音（不引库，正则够用，只用来填历史卡片）。"""
    try:
        text = open(xml_path, encoding="utf-8", errors="ignore").read()
    except OSError:
        return 0, 0
    return text.count("<measure"), text.count("<pitch>")


def _bare_payload(xml_path, title=None, instrument=None):
    """只识别不讲解时用的壳：字段跟 AI 结果对齐，历史页才不会因为缺字段报错。"""
    measures, notes = _count_score(xml_path)
    return {
        "summary": {
            "title": (title or "").strip() or "未命名乐曲",
            "total_measures": measures,
            "total_notes": notes,
        },
        "ai": {},
        "no_ai": True,
        "provider": "",
        "instrument": (instrument or "").strip(),
        "source_file": os.path.basename(xml_path or ""),
    }


def run_pipeline(input_paths=None, tempo_spec=None, instrument=None, provider="doubao",
                 title=None, role=None, no_ai=False):
    """流水线入口：不管成功、失败还是中途 return，都保证收掉这次的调试会话。

    no_ai=True 时不跑第 3 步（豆包讲解），只出谱面并照样进历史记录——
    移调页的「拍照」入口走这条，省一次模型调用，也让用户拿到能直接转的谱子。
    """
    try:
        return _run_pipeline_impl(input_paths, tempo_spec=tempo_spec, instrument=instrument,
                                  provider=provider, title=title, role=role, no_ai=no_ai)
    finally:
        try:
            import debug_store  # 同一个模块对象，会话是全局的
            debug_store.end_session()
        except Exception:  # noqa: BLE001
            pass


def _run_pipeline_impl(input_paths=None, tempo_spec=None, instrument=None, provider="doubao",
                       title=None, role=None, no_ai=False):
    print("========================================")
    print("         启动 MaestroCore 引擎          ")
    print("========================================")

    _import_ai_module()
    try:
        import debug_store
        debug_store.begin_session("流水线")
    except Exception:  # noqa: BLE001
        debug_store = None

    if not input_paths:
        input_paths = [input_img]

    missing = [p for p in input_paths if not os.path.exists(p)]
    if missing:
        print(f"找不到这些图片：{missing}")
        return None

    page_count = len(input_paths)
    print(f"本次共有 {page_count} 页谱子：{[os.path.basename(p) for p in input_paths]}")

    # --- 步骤 1：图像矫正（逐页矫正）---
    print(f"\n>>> [模块 1/3] 启动图像自动矫正（{page_count} 页）...")
    rectify_script = os.path.join(app_root, "rectify_module", "rectify.py")
    # 每次运行单独一个 ASCII 目录：HOMR 里的 OpenCV 读不了中文路径，
    # 会话文件夹名带曲名/“流水线”就会直接报「file format is not supported」。
    # 目录用时间戳 + PID 保证不撞，收尾再统一挪进 temp_debug 的中文会话目录。
    out_dir = os.path.join(app_root, "temp_debug", f"_run_{time.strftime('%Y%m%d_%H%M%S')}_{os.getpid()}")
    try:
        os.makedirs(out_dir, exist_ok=True)
    except OSError:
        out_dir = app_root
    rectified_paths = []
    for idx, src in enumerate(input_paths, start=1):
        out = os.path.join(out_dir, f"page{idx}_rectified.png")
        print(f"   第 {idx}/{page_count} 页：{os.path.basename(src)}")
        # 先删旧的：否则这次矫正失败时，会拿上一次的旧图去识别，谱子直接错成另一首
        try:
            if os.path.exists(out):
                os.remove(out)
        except OSError as exc:
            print(f"    [警告] 旧矫正图删不掉：{exc}")
        try:
            proc = subprocess.run([sys.executable, rectify_script, src, out], timeout=180)
        except subprocess.TimeoutExpired:
            print(f"    [中断] 第 {idx} 页矫正超过 180 秒，先停下。")
            return None
        if proc.returncode != 0:
            print(f"    [中断] 第 {idx} 页矫正进程退出码 {proc.returncode}，先停下。")
            return None
        if not os.path.exists(out):
            print(f"    [中断] 第 {idx} 页矫正没有产出图片，先停下。")
            return None
        rectified_paths.append(out)

    # --- 步骤 2：HOMR 识别（多页会合并成一份 MusicXML）---
    print(f"\n>>> [模块 2/3] 启动 HOMR 谱面识别（{page_count} 页合并）...")
    homr_dir = os.path.join(app_root, "homr_module", "homr-main")

    # 识别过程很吵，日志收进 temp_debug，终端只留一行会跳秒的进度
    log_path = os.path.join(str(debug_store.path()), "homr.log") if debug_store and debug_store.path() else None
    if log_path:
        try:
            open(log_path, "w", encoding="utf-8", errors="ignore").close()
        except OSError:
            log_path = None
    try:
        from progress import Ticker
        ticker = Ticker("正在识别中", "已识别")
    except Exception:  # noqa: BLE001
        ticker = None

    # 关键：只给子进程设 cwd，绝不 os.chdir 改自己的进程。
    # 以前识别一开始就把整个服务的工作目录挪进 homr，异常时还回不来，
    # 别的页面/任务读相对路径就会全部错位。
    env = os.environ.copy()
    env["PYTHONPATH"] = homr_dir + os.pathsep + env.get("PYTHONPATH", "")

    def _homr_once(paths):
        """跑一遍 HOMR，返回 (xml 路径, 是否超时, 退出码)。日志追加进同一个 homr.log。"""
        # homr 的输出文件名跟着第一张图走；先删上一次的同名 XML，
        # 否则这次失败时会误把旧谱当成新结果
        xml = os.path.splitext(paths[0])[0] + ".musicxml"
        try:
            if os.path.exists(xml):
                os.remove(xml)
        except OSError as exc:
            print(f"    [警告] 旧 MusicXML 删不掉：{exc}")
        lf = open(log_path, "a", encoding="utf-8", errors="ignore") if log_path else None
        p = subprocess.Popen([sys.executable, "-m", "homr.main", *paths],
                             cwd=homr_dir, env=env,
                             stdout=lf or subprocess.DEVNULL,
                             stderr=subprocess.STDOUT)
        if ticker:
            ticker.start()
        # 加死线：以前 homr 卡住（坏图/内存不足）会一直等下去，前端就永远停在
        # 「识别中」，用户只能刷新，锁也一直不释放。
        # 单页给 10 分钟：CPU 跑整页总谱时一个谱表就要几秒，300 秒会在第 7 个谱表被砍。
        max_wait = max(600, 420 * len(paths))
        deadline = time.time() + max_wait
        timed_out = False
        while p.poll() is None:
            if time.time() > deadline:
                timed_out = True
                try:
                    p.kill()
                    p.wait(timeout=10)
                except (OSError, subprocess.TimeoutExpired):
                    pass
                break
            time.sleep(0.2)
        if ticker:
            ticker.stop()
        if lf:
            lf.close()
        return xml, timed_out, p.returncode

    def _rotate_pages(paths, deg):
        """把矫正图整体转一个角度再喂 HOMR；读不到图就返回 None 放弃这轮。"""
        try:
            import cv2
        except ImportError:
            return None
        code = {180: cv2.ROTATE_180, 90: cv2.ROTATE_90_CLOCKWISE,
                270: cv2.ROTATE_90_COUNTERCLOCKWISE}[deg]
        outs = []
        for src in paths:
            im = cv2.imread(src)
            if im is None:
                return None
            dst = os.path.splitext(src)[0] + f"_r{deg}.png"
            if not cv2.imwrite(dst, cv2.rotate(im, code)):
                return None
            outs.append(dst)
        return outs

    result_xml, timed_out, rc = _homr_once(rectified_paths)
    if timed_out:
        print(f"    [中断] HOMR 超过 {max(600, 420 * page_count)} 秒没出结果，已强制结束。")
        print(f"    识别日志留在：{log_path}" if log_path else "")
        return None
    print(f"    识别完成（进程退出码 {rc}）")

    # 手机倒着拍、横着拍太常见了：HOMR 报「一个音符/谱号都没找到」时，
    # 把矫正图转 180/90/270 再各试一遍，谁先出谱用谁，别让用户自己对方向。
    if not os.path.exists(result_xml):
        sig = ""
        if log_path and os.path.exists(log_path):
            try:
                sig = open(log_path, encoding="utf-8", errors="ignore").read()[-2000:]
            except OSError:
                sig = ""
        if "No noteheads or clefs found" in sig or "Found 0 noteheads" in sig:
            for deg in (180, 90, 270):
                rot = _rotate_pages(rectified_paths, deg)
                if not rot:
                    break
                print(f"    这一遍没认出音符，把图转 {deg}° 再试…")
                xml2, to2, rc2 = _homr_once(rot)
                if to2:
                    continue
                if os.path.exists(xml2):
                    rectified_paths = rot
                    result_xml = xml2
                    print(f"    转 {deg}° 后认出来了（退出码 {rc2}）")
                    break

    if not os.path.exists(result_xml):
        print("[中断] HOMR 没有生成 MusicXML，后面两步跳过。")
        if log_path and os.path.exists(log_path):
            print(f"    识别日志留在：{log_path}，最后几行：")
            try:
                tail = open(log_path, encoding="utf-8", errors="ignore").read().splitlines()[-8:]
                for line in tail:
                    print("      " + line)
            except OSError:
                pass
        return None

    # --- 步骤 3：豆包 AI 讲解（读刚识别出的 XML，出练琴方案）---
    payload = None
    if no_ai:
        # 只有谱面、不叫模型：谱子照样进历史记录，曲名先按用户填的或“未命名乐曲”
        print("\n>>> [模块 3/3] 按请求跳过 AI 讲解（只出谱面）")
        payload = _bare_payload(result_xml, title=title, instrument=instrument)
        try:
            _import_ai_module()
            from history_store import save_record
            save_record(payload, result_xml)
            print(f"[归档] 已建历史记录：{payload.get('history_folder')}")
        except Exception as exc:  # noqa: BLE001
            print(f"[模块 3] 历史记录建不起来：{exc}")
            payload = None
    else:
        print(f"\n>>> [模块 3/3] 启动 AI 谱面讲解（{provider}）...")
        try:
            from ai_analyzer import analyze_music_with_ai
            # 速度 OCR 必须用矫正后的图，坐标才和 homr 记下的一致
            payload = analyze_music_with_ai(result_xml, provider, tempo_spec=tempo_spec,
                                            image_path=rectified_paths[0], instrument=instrument,
                                            image_paths=list(rectified_paths),
                                            title=title, role=role)
        except Exception as exc:
            print(f"[模块 3] 跳过 AI 讲解：{exc}")

    # --- 收尾：谱面进历史记录，副产物进 temp_debug ---
    result_xml = _archive_score(result_xml, payload,
                                debug_store.path() if debug_store else None)
    _clean_up(rectified_paths, debug_store.path() if debug_store else None)
    if debug_store:
        try:
            debug_store.end_session()
        except Exception:  # noqa: BLE001
            pass

    print("\n========================================")
    print("           MaestroCore 运行结束         ")
    print("========================================")
    return payload


if __name__ == "__main__":
    args = sys.argv[1:]
    options = {"--tempo": None, "--instrument": None, "--provider": "doubao",
               "--title": None, "--role": None}
    images = []
    i = 0
    while i < len(args):
        if args[i] in options and i + 1 < len(args):
            options[args[i]] = args[i + 1]
            i += 2
            continue
        images.append(os.path.abspath(args[i]))
        i += 1

    run_pipeline(images or None, tempo_spec=options["--tempo"],
                 instrument=options["--instrument"], provider=options["--provider"],
                 title=options["--title"], role=options["--role"])
