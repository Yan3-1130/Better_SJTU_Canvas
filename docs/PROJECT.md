# 项目地图与已定方向

校园时间轴是面向上海交通大学学生的本机只读信息工具。先打开 [README](../README.md) 的虚构示例。新会话从 [AGENTS.md](../AGENTS.md) 与[看板](../tasks/README.md)接手，无须查看聊天或历史抓取结果。

## 从消息到通知

| 工作位置 | 输入和输出 | 先看的测试 |
| --- | --- | --- |
| [Canvas](../collector/canvas-http.cjs) | 课程并集、多个学习计划窗口、个人待办和缺交，保留来源与覆盖缺口 | [侧栏与分页](../tests/canvas-todos.test.cjs) |
| [AI 好课](../collector/aihaoke-http.cjs) | 发现课程，核对班号和学期，任务、公告各自分页和回退 | [逐课覆盖](../tests/aihaoke-coverage.test.cjs)、[历史回归](../tests/sync-regressions.test.cjs) |
| [同步](../collector/sync.cjs)、[会话](../collector/session.cjs)、[构建](../collector/build.cjs) | 单轮发布私有快照，`onPacks` 传递本轮有效结果。区分已确认空、失败沿用、跳过和未接入 | [集成](../tests/sync-integration.test.cjs)、[隔离夹具](../tests/sync-fixture.cjs) |
| [解析](../app/feeds.js)、[日程与提醒](../app/campus.js) | 按来源、课程或班级、类型和编号合并。保留本地完成、已读、变更、简报和投递记录 | [解析](../tests/feeds.test.cjs)、[简报](../tests/campus.test.cjs) |
| [后台](../collector/daemon.cjs)、[存储](../collector/store.cjs)、[通知](../collector/notifier.cjs) | 采集与到点检查分别计时，默认 15 分钟和 1 分钟。本机页面实时更新，由后台负责投递 | [后台](../tests/e-daemon.test.cjs)、[进程与页面](../tests/e-process-and-ui.test.cjs) |
| [页面](../app/page.js)、[多入口存储](../app/local.js)、[扩展](../app/background.js) | 实时页面、静态网页和扩展的状态归属见 README。扩展闹钟检查已导入的本地数据 | [浏览器](../tests/browser.cjs) |

## 决策摘要

- D01、D02　个人独立部署优先，先接收作业、测验、考试和重要通知。只做本地操作，不代提交或报名。
- D03、D04　采用校园时间轴，课表可隐藏。所有时间用北京时间。每天默认 20:00 一份简报，允许修改。当天紧急事项及时提醒，未给出的截止时刻不补造。
- D05　每门适用课程同时检查 Canvas 和 AI 好课。只有明确的编号关系才合并。保留原始来源、正常截止和补交期限。
- D06、D08　日常采集采用纯 HTTP。认证仅使用本人在本机配置的授权。Playwright 用于隔离测试。区分单课受限和账号过期。
- D07　主规划负责范围、优先级、隐私和成本。子对话负责独立可验收的任务。Git 分工见[贡献指南](../CONTRIBUTING.md)。

## 验证与未决事项

`npm test` 在本地模拟服务器和临时目录验证核心逻辑。`npm run test:ui` 验证浏览器及独立后台进程。模拟通知、Windows 接口受理、用户看到横幅、真实学校数据覆盖、手机送达分别记录。

当前产品需要用户主动启动。开机自启、手机远程访问、云端持续运行、跨平台语义去重和更多校院来源均须单独立项。不得将课程正文、账号信息或密钥发给外部模型。
