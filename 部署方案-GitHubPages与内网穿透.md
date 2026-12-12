# MaestroCore 零成本上线方案（GitHub Pages + 内网穿透）

> 目标：前端托管在 GitHub Pages，用你自己的 `maestrocore.cn` 访问；后端（识谱、AI、账号、历史）继续跑在你这台电脑上，通过内网穿透对外提供。
> 预算：**0 元**。代价是稳定性不如正经服务器，下面「坑」那一节写清楚了，先看再决定。

---

## 一、这套东西是怎么跑起来的

```
手机 / 同学浏览器
      │  https://maestrocore.cn          （HTML/CSS/JS，静态，走 GitHub）
      ▼
GitHub Pages（境外 CDN）
      │  页面里所有 /api/xxx 请求，被 config.js 改道到 ↓
      ▼
https://xxxx.cpolar.top  （内网穿透，回到你家电脑）
      │
      ▼
你电脑上的 127.0.0.1:8765  ← Python 服务（识别、AI、账号、历史全在这）
```

两点关键设计，决定了这套能跑通：

1. **鉴权不走 cookie，走请求头。** 项目本来就是 `X-MC-Auth` 头 + `localStorage` 存 token，所以前端在 `maestrocore.cn`、后端在 `cpolar.top` 时，浏览器不会因为「第三方 cookie 被拦」而登不上（Safari / Firefox 会拦这种 cookie，这是硬伤）。之前那版 cookie 只是副产物。
2. **后端加了跨域白名单。** 只放行 `maestrocore.cn`、`www.maestrocore.cn`、`maestrocoredev.github.io`，别的源一律不给 `Access-Control-Allow-Origin`。

---

## 二、我已经做完并实机验证过的部分

### 改动的文件

| 文件 | 改了什么 |
|---|---|
| `frontend_module/assets/config.js` | **新增**。前端配置层，最先加载。负责：① 把 `/api/xxx` 改道到后端地址；② 自动带 `X-MC-Auth`；③ 跨域时补一张远端 `theme.css`；④ 支持 `localStorage.mc.apiBase` 临时覆盖，不用重新打包就能换后端地址 |
| `frontend_module/*.html`（6 个） | 在 `<head>` 最前面插入 `config.js`，保证早于其它脚本 |
| `api_server/server.py` | 新增 CORS 白名单 + `do_OPTIONS` 预检（允许 `Content-Type`、`X-MC-Auth`、`X-MC-User`、`X-MC-Session`）；全部响应按 Origin 回跨域头；`MC_ALLOW_ORIGINS` 环境变量可临时追加源 |
| `deploy/build_pages.py` | **新增**。一键把前端打成可上传的静态站点：拷页面和资源、复制 `theme.css` 兜底、注入后端地址、写 `CNAME` 和 `.nojekyll`、把 `/theme.css` 改成相对路径 |

### 验证记录（今天实际跑出来的）

- `python deploy\build_pages.py --api https://demo.natapp4.cc --domain maestrocore.cn` → 输出 37 个文件 / 0.61 MB，`CNAME` 内容正确
- 本地起静态站（`python -m http.server 8899 --directory deploy\site`）模拟 Pages，后端指到 `127.0.0.1:8765`
- 跨域预检：`OPTIONS /api/meta` → 204，`Access-Control-Allow-Methods: GET, POST, HEAD, OPTIONS`
- 白名单生效：`Origin: https://evil.example.com` → **不回** `Allow-Origin`
- 跨域接口真跑：历史页从 `127.0.0.1:8899` 打开，成功读到后端「还没有历史记录，先跑一次谱子」和页脚 `v1.1.1 · 2026-12-03 19:59`（数据来自后端，说明跨域通了）
- 令牌鉴权：`/api/account/me` 带 `X-MC-Auth` 返回 `logged_in: true, admin: true`
- 同源零影响：`127.0.0.1:8765` 打开完全照旧，仍然只加载本地 `/theme.css`，接口全部 200

> 中间踩到过一个坑，已经修了：前端会给每个请求加 `X-MC-Session`，一开始没放进 `Allow-Headers`，浏览器预检直接拒。现在四个头都放行了。

---

## 三、你要做的（按顺序，一共 5 步）

### 第 1 步：把打好的站点传到 GitHub

先在你电脑上生成带**真实隧道地址**的版本（隧道地址第 4 步才拿到也行，先用占位，回头再重新打包一次）：

```
cd C:\Users\A\Desktop\MaestroCore
python deploy\build_pages.py --api https://你的隧道地址 --domain maestrocore.cn
```

产物在 `deploy\site\`。

然后打开 `https://github.com/MaestroCoreDev/MaestroCore`：

1. 点 **Add file → Upload files**
2. 把 `deploy\site` **整个文件夹拖进浏览器窗口**（Chrome / Edge 支持拖文件夹，会保留目录结构）
3. 在上传框上方路径那里输入 `docs/`，这样文件会落到 `docs/` 目录下，而不是仓库根
4. Commit message 随便写，点 **Commit changes**

> 为什么放 `docs/`：GitHub Pages 只允许「根目录」或「/docs」，而仓库根已经有 Python 代码，不能当站点根。放 `docs/` 最干净。

### 第 2 步：打开 Pages

仓库 → **Settings → Pages**：

- Source：**Deploy from a branch**
- Branch：**main**，文件夹选 **/docs**
- 点 **Save**

等 1 分钟左右，页面上会出现 `Your site is live at https://maestrocoredev.github.io/MaestroCore/`。先用这个地址打开确认页面出来了（样式可能有点怪，因为主题色和接口还没接上，正常）。

### 第 3 步：绑定域名

还在 **Settings → Pages**：

- **Custom domain** 填 `maestrocore.cn` → **Save**
- 等 DNS 检查通过（下面第 4 步做完才会绿），勾上 **Enforce HTTPS**

### 第 4 步：DNS 解析（腾讯云 DNSPod）

`.cn` 的裸域名（`maestrocore.cn` 本身）**不能用 CNAME**，这是 DNS 规范限制，GitHub 官方也要求裸域用 A 记录。所以：

进入腾讯云 → 域名 → `maestrocore.cn` → **解析**，加这些记录：

| 主机记录 | 类型 | 记录值 | 说明 |
|---|---|---|---|
| `@` | A | `185.199.108.153` | GitHub Pages 官方 IP |
| `@` | A | `185.199.109.153` | 同上 |
| `@` | A | `185.199.110.153` | 同上 |
| `@` | A | `185.199.111.153` | 同上 |
| `www` | CNAME | `maestrocoredev.github.io` | www 子域可以 CNAME |

> 注意：域名状态必须先是「正常」（命名审核过了才生效），否则加了也不解析。

### 第 5 步：起内网穿透，拿到 https 地址

**这一步有个硬要求：必须是 https。** 因为 Pages 是 https，页面去请求 http 后端会被浏览器当「混合内容」拦掉，接口全灭。

免费又能给 https 的，推荐 **cpolar**：

1. 注册 cpolar（免费版）
2. 下载 Windows 客户端，登录
3. 建一条隧道：本地地址 `8765`，协议 `http`（客户端会把它暴露成 https）
4. 启动后拿到类似 `https://a1b2c3d4.r2.cpolar.top` 的地址

**验证隧道通不通**：手机流量（关 Wi‑Fi）打开 `https://你的地址/api/meta`，能看到一段 JSON 就成了。

然后两种方式接上：

- **方式 A（推荐，不用重新打包）**：打开 `https://maestrocore.cn`，按 F12 → Console，粘这一行回车，再刷新：
  ```js
  localStorage.setItem("mc.apiBase", "https://a1b2c3d4.r2.cpolar.top"); location.reload();
  ```
  优点：cpolar 免费版每次重启地址会变，地址变了重粘一次就行，不用碰代码。
- **方式 B（固定进代码）**：重新跑一遍 `build_pages.py --api 新地址`，再把 `docs/` 传一遍。

最后，把电脑上的服务用「对外监听」方式启动（这样隧道才连得上）：

```
cd C:\Users\A\Desktop\MaestroCore
python api_server\server.py --host 0.0.0.0
```

---

## 四、必须先知道的坑（重要，别跳过）

1. **`.cn` 未备案解析到境外，属于合规灰区。** 严格说 `.cn` 域名应当实名 + 备案后使用；解析到 GitHub（境外）虽然技术上能跑，但可能会被运营商阻断、被要求整改。**别拿它做正式对外服务**，自己和小范围同学试用可以，风险你清楚。
2. **GitHub Pages 在国内访问不稳。** 有时快有时半天打不开，这是常态，不是你的代码问题。真要做正式站，还是得备案 + 国内服务器。
3. **你电脑必须开着。** 关机、休眠、断网，识别和登录就全废（页面还能打开，但接口报错）。笔记本记得插电、关休眠。
4. **免费隧道又慢又不稳。** 上下行带宽小，传一张几 MB 的谱面照片要等，HOMR 本身又要跑好几分钟，整体体验会比较磨。cpolar 免费版还会有连接数限制。
5. **隧道地址会变。** cpolar 免费版重启就换域名，所以用「方式 A」的 `mc.apiBase` 覆盖最省事。
6. **主题色依赖后端。** 跨域时页面会额外拉一张后端的 `theme.css`；后端连不上就回落成打包时那份默认配色（能用，但不是你选的主题）。
7. **图片资源**：`assets/img` 里 5 张图（favicon、分享封面等）是二进制，只要按第 1 步整文件夹拖上去就一起带上了，别单独漏掉。
8. **登录态是「每台设备各自登录」**：token 存在浏览器 `localStorage`，换设备要重新登录，这是设计如此。
9. **AI 讲解和识别都在这台电脑上跑**，所以并发只能 1（服务里本来就有锁），别指望多人同时识别。

---

## 五、排错对照表

| 现象 | 多半是 |
|---|---|
| 页面打开是白板 / 没样式 | `docs/` 里少了 `assets/`，或者 Pages 选错了目录 |
| 页面正常但「读取失败：Failed to fetch」 | 隧道没开、地址错了，或后端没带 `--host 0.0.0.0` |
| 控制台报 `blocked by CORS policy` | Origin 不在白名单。临时加：启动前 `$env:MC_ALLOW_ORIGINS="https://你的源"` |
| 控制台报 `Mixed Content` | 隧道是 http，换 https 的隧道 |
| `maestrocore.cn` 打不开、`github.io` 能开 | DNS 没生效 / 域名还在审核 / A 记录填错 |
| 登录后刷新又掉登录 | 隧道地址变了，`mc.apiBase` 还指着旧的 |
| 主题颜色变回默认 | 后端连不上，`theme.css` 没拉到，属预期 |

---

## 六、成本清单

| 项目 | 花费 |
|---|---|
| GitHub Pages | 0（公开仓库，流量软限制每月 100GB） |
| cpolar 免费版 | 0（域名会变、带宽小） |
| `maestrocore.cn` | 已付 33 元/年 |
| 服务器 | **不买** |

---

## 七、回滚

这套改动对本地使用是**零影响**的：`config.js` 在没有 `MC_API_BASE` 时直接 `return`，一行都不执行。

想彻底退回原样：删掉 6 个 HTML 里的 `<script src="assets/config.js...">` 那一行，删掉 `config.js`，`server.py` 里的 CORS 留着也不影响（同源时不发跨域头）。
