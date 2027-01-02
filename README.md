# 校园时间轴

把 Canvas 和 AI 好课的作业、测验、公告放在同一份时间轴里。Windows 本机后台可以在浏览器关闭时定期读取学校消息并发送桌面提醒。项目还支持单轮同步、静态快照和 Chromium 浏览器扩展。

**先看示例**。将仓库下载到本机，打开 [app/index.html](app/index.html) 即可查看虚构数据。试用示例无需学校账号。后台功能需要 Windows 和 Node.js 24。请只在自己有权使用的账户和设备上配置真实同步。

[开发入口](AGENTS.md) · [项目地图](docs/PROJECT.md) · [团队 Git 流程](CONTRIBUTING.md) · [任务看板](tasks/README.md)

## 一、配置学校访问令牌（一次性，纯 HTTP 零浏览器）

后台与单轮采集只依赖 Node.js 24 内置能力，使用纯 HTTP 只读请求，不启动或接触日常 Chrome。请勿把凭证、个人快照或本机状态目录发给他人。

1. 登录交大 Canvas（`https://oc.sjtu.edu.cn/profile/settings`），在「已批准的集成（Approved Integrations）」点击「+ 新建访问令牌」，生成只读用途的个人访问令牌。
2. 在项目根目录创建本地 `.env`（已在 `.gitignore` 中忽略，切勿提交或分享），写入：
   - `SJTU_CANVAS_TOKEN=你的令牌`
   - 如需同时采集 AI 好课，补充 `SJTU_AIHAOKE_TOKEN=你的令牌`（校验或同步后会自动换取滚动续期票据存入本机私有状态目录 `%LOCALAPPDATA%\CampusTimeline`，无需频繁手动更新）。
3. 首次核对课程对应关系时，可运行一次 `node collector/refresh.cjs --sync --discover-ai`。之后日常自动同步复用本机缓存，选课变化会自动重查。

## 二、启动 Windows 本机自动同步与主动提醒（推荐日常使用）

本版本采用**用户主动启停、随时可撤销**的本机守护进程方案，不安装系统服务，不修改开机自启注册表。

1. **一键启动与打开实时页面**：
   - 双击根目录 `校园时间轴后台.cmd`（或运行 `node collector/daemon.cjs start --open`）：
     后台静默启动（重复运行只保留单一实例），并在默认浏览器打开连接到本机后台的**实时配套页面**（`http://127.0.0.1:<本机端口>`，受同源会话令牌保护）。
   - 关闭浏览器和时间轴窗口后，只要电脑未关机/休眠、网络和授权有效：
     - 默认每 **15 分钟**纯 HTTP 自动检查一次 Canvas 与 AI 好课更新；
     - 默认每 **1 分钟**独立检查一次临近截止待办与每日简报（默认北京时间 **20:00**）；
     - 发现当天紧急作业、安排改期或生成简报时，直接通过 **Windows 原生系统通知**提醒；网络中断期间，已获取的本地待办仍按时提醒。
2. **日常管理与自检命令**：
   - 查看状态：`node collector/daemon.cjs status`（显示是否运行、上次尝试/成功时间、下次检查时间、失败退避状态、来源状态、通知受理/失败统计与恢复指引；加 `--probe-notify` 可同时检测 Windows 系统通知开关）。
   - 打开实时页面：`node collector/daemon.cjs open`（或在配套页面的「校园消息」点击「立即同步刷新」）。
   - 立即刷新：`node collector/daemon.cjs refresh`（与自动轮次互斥保护，完成后正在打开的配套页面自动刷新）。
   - 测试本机通知：`node collector/daemon.cjs test-notify`（或在配套页面「设置 → 发送虚构测试通知」，发送一条明确标注虚构示例的测试通知，确认 Windows 通知中心可见）。
   - 开关本机通知：`node collector/daemon.cjs enable-notify` / `disable-notify`（也可直接在配套页面「设置」中切换「桌面通知」）。
   - 停止后台：双击 `停止后台助手.cmd`（或运行 `node collector/daemon.cjs stop`），立即清理守护进程与锁文件，不留常驻进程。

## 三、数据统一、通知归属与各入口区别

| 使用入口 | 数据存储位置 | 自动更新与同步方式 | 谁负责发送通知 |
| --- | --- | --- | --- |
| **本机后台 + 配套页面**（`daemon open` / `校园时间轴后台.cmd`） | `%LOCALAPPDATA%\CampusTimeline\personal-state.json` | **双向自动同步**：后台采到新消息后页面通过 SSE 自动更新；页面标记完成、改提醒时间或增删日程实时同步回后台 | **仅 Node 后台发送 Windows 系统通知**（页面端自动抑制浏览器 `Notification`，防止重复提醒） |
| **单轮生成页 / 静态网页**（`private/我的校园时间轴.html`、`app/index.html`） | 当前浏览器 `localStorage` | 停止后台后仍可独立查看；生成页需刷新读取新内嵌快照，静态原网页需在「校园消息」手动导入 `private/校园消息.json` | 仅在页面保持打开且开启网页通知时由浏览器提示 |
| **Chromium 浏览器扩展版**（加载 `app/` 目录） | 当前浏览器扩展 `chrome.storage.local` | 与后台及普通网页存储独立；停止 Node 后台后，扩展闹钟仍每分钟检查已导入数据，也支持手动读取已登录的 Canvas | 浏览器运行且开启扩展通知时由扩展后台发送（建议日常只开启本机后台或扩展其中一处的通知，避免双端重复提醒） |

## 四、单轮手动采集与异常保护（保留完整能力）

无需常驻后台时，仍可使用单轮命令或双击 `刷新校园消息.cmd`：

- `node collector/refresh.cjs --check`：仅校验 Canvas 与 AI 好课凭证有效性并刷新滚动票据。
- `node collector/refresh.cjs --sync`：单轮静默同步（支持 `--dry-run`、`--json`、`--discover-ai`、`--skip-learning`、`--force`）。若已初始化后台个人状态文件，单轮同步也会同步更新该状态。
- `node collector/refresh.cjs --status`：查看脱敏凭证、锁、后台运行态与最近一次同步摘要（不联网）。
- `node collector/refresh.cjs --open`：直接打开生成的静态 `private/我的校园时间轴.html`。

**异常与恢复机制**：
- Canvas 必需来源失败时保留上一份可信导出；补充来源或单门 AI 好课失败时显示「部分成功」，正常通道继续更新，失败通道保留旧数据并标明上次成功时间。
- 后台遇到断网或学校服务异常时自动采用有上限的指数退避（默认 5 分钟起，上限 60 分钟），恢复后自动解除；电脑休眠唤醒后自动合并错过的检查轮次，不集中轰炸。
- 账号凭证过期时后台只发送一次重登提醒并短路重复请求，更新 `.env` 中的令牌或执行 `refresh` 后自动恢复；单门课授权运行时长到期不会误要求重新登录。
- 需要从现有源文件重建静态快照时，先停止后台与并发同步、备份私有目录，再执行 `node collector/build.cjs`。**请勿分享 `private` 目录或 `%LOCALAPPDATA%\CampusTimeline` 状态目录。**

## 五、每天怎么用与课表导入

1. 顶部日期条切换日期，「添加日程」支持个人安排、作业与待办、考试和课程（课程支持连续重复 1–32 周）。
2. 「导入课表」支持 2 MB 以内的本地 `.ics` 日历或含具体上课时刻的[交大课表接口](https://developer.sjtu.edu.cn/api/education.html)格式 JSON（最多 3000 节）。关闭「课表」开关只隐藏时间轴上的课程，不影响待办、考试和明日简报。
3. 点击任务圆圈或打开详情标记完成。完成仅为本地操作，不向学校平台提交或修改远端状态。已完成和明确取消的事项立即停止催促；改期后旧提醒停用并按新时间提醒一次。
4. 「每日简报」默认每天北京时间 20:00 生成一份（预览不占用正式简报，当天改时间次日生效）。同日发现的当晚紧急作业即使与简报同刻到达也会立即单独提醒。

## 六、开发验证

在项目根目录使用 Node.js 24。核心、模拟采集和后台调度测试不需要学校账号、浏览器或 npm 依赖。

```powershell
node scripts/test.cjs
```

开发者可在独立工作树中安装锁定的 Playwright 及其 Chromium，运行完整检查。检查包括 Git 索引、核心测试、网页、扩展与后台独立进程。应用日常运行不需要这些开发依赖。

```powershell
npm ci --ignore-scripts
npm exec -- playwright install chromium
npm run verify
```

## 七、F2 手机 PWA 系统推送独立验证入口（实验阶段）

F2 提供了与日常后台完全隔离的手机推送验证工具（仅发送虚构测试提醒，不读取学校账号、课程或 `personal-state.json`，不影响原有 Windows 后台和桌面通知）。

1. **安装隔离工具依赖**（仅在 `tools/f2/` 子目录锁定 `web-push@4.0.0` 与 `qrcode@1.5.4`）：
   ```powershell
   npm --prefix tools/f2 ci --ignore-scripts
   ```
2. **构建静态 PWA 资源包**（动态生成 180/192/512 PNG 图标，仓库不提交二进制图标）：
   ```powershell
   node tools/f2/cli.cjs build-pwa --out <静态发布目录> [--relay-url <HTTPS中继地址>]
   ```
3. **一次性加密配对与测试发送**（本地状态隔离保存在 `%LOCALAPPDATA%\CampusTimeline\f2-push\state.json`）：
   - 初始化本机 VAPID 密钥：`node tools/f2/cli.cjs init`
   - 发起配对（支持独立云中继 `--relay-url`，或开发期短时纯内存加密中继 `--ephemeral-relay`）：
     `node tools/f2/cli.cjs pair --pwa-url <HTTPS入口> --relay-url <HTTPS中继> --local-page`
   - 发送一条带唯一编号的虚构测试推送：`node tools/f2/cli.cjs send`
   - 查看脱敏设备列表：`node tools/f2/cli.cjs devices`
   - 解除配对并立即擦除订阅：`node tools/f2/cli.cjs revoke <设备ID>`
   - 清理全部 F2 测试状态：`node tools/f2/cli.cjs reset`

详细技术架构、iPhone 14 Pro 真机验证结果与 F1 接口约定见 [tasks/F2.md](tasks/F2.md)。
