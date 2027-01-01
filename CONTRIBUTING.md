# 校园时间轴 · Git 团队流程

适用于 Codex、Antigravity、DeepSeek harness 与人工维护者。使用短期分支和 Pull Request（PR）。`main` 保存通过验证的版本，首次导入以后的功能、修复、文档和紧急改动都走 PR。

## 1. 分工与任务边界

| 角色 | 交付物 |
| --- | --- |
| 主规划 | 在[看板](tasks/README.md)或 Issue 明确任务编号、优先级、允许修改的文件、依赖、验收场景、负责人和复核者 |
| 执行者 | 一个任务、一位写入者、一个独立工作目录、一条短期分支、一个 PR。更新[任务记录](tasks/TEMPLATE.md)和测试 |
| 复核者 | 依据基线和验收条件检查差异，复现重要情景，在 PR 或任务记录写明结论与验证过的提交 |
| 集成负责人 | 检查依赖、复核意见、CI 和最新提交，合并、复查主线并更新看板。并行时只有这一位修改共享登记页 |

同一 GitHub 账号下的多个 Agent 用「工具名 + 编号 + 会话短名」区分。复核可以由另一会话完成，但不得把同一账号的自查写成其他人的 GitHub Approve。没有独立复核时如实注明自查，由集成负责人判断剩余风险。公开创建 Issue、推送和合并须在用户的授权范围内。

## 2. 开工与并行

先查任务、已有远端分支和打开的 PR。重入旧任务时先找原工作树和负责人。以下为 PowerShell 示例，替换编号与描述后执行。

```powershell
git status --short --branch
git fetch --prune origin
git worktree list
git branch --all --list "*sync-002*"
git worktree add -b fix/sync-002-retry .worktrees/sync-002 origin/main
Set-Location -LiteralPath .worktrees/sync-002
git rev-parse HEAD
```

- 分支名为 `类型/小写任务编号-英文短描述`。可用 `feat`、`fix`、`test`、`docs`、`refactor`、`chore`、`ci`、`hotfix`。GitHub Issue 可用 `fix/issue-42-retry`。
- 在任务记录写下起点 SHA、范围和复现步骤。为不同任务分配不同文件。共享接口先约定输入、输出、失败语义和旧版本兼容性，指定一人落地。依赖未合并时用合成夹具开发。
- 不在共享目录替同伴切换分支、执行清理、重置、暂存或覆盖。工作树间不复制个人配置、真实快照和浏览器目录。测试使用隔离目录，不能指向日常后台状态。

## 3. 提交前检查

在自己的工作树中使用 Node.js 24。应用运行无 npm 依赖。首次准备 UI 测试时在本任务工作树执行以下命令。

```powershell
npm ci --ignore-scripts
npm exec -- playwright install chromium
```

修复问题先增加可复现的失败用例。正常、数据缺失、失败恢复和重复执行都要覆盖。只暂存本任务文件，以下路径为例。

```powershell
git diff
git add -- app/campus.js tests/campus.test.cjs
git diff --cached --stat
git diff --cached --check
git diff --cached
npm run check:public
npm test
npm run test:ui
git commit -m "fix(reminders): 修复通知重试时的重复提醒"
git push -u origin HEAD
```

提交标题与 PR 标题采用 `type(scope): 中文动词短句`，范围可省略。一次提交表达一个可回退的意图。提交前检查 Git 署名及邮箱隐私。完整本地检查也可运行 `npm run verify`。没有浏览器环境时报告未跑项目，由 CI 补验。

**公开仓库的边界**　推送前人工读完整差异和待推送提交。检查脚本扫描 Git 索引中的路径、二进制和部分密钥格式，不能识别所有个人信息，也不扫描完整历史。禁止在提交、PR、Issue、测试日志中放真实课程内容、凭证、私有快照或可识别个人的截图。CI 只用模拟服务。若私有信息已进入本地历史，先停止推送并处理所有受影响的提交。若已公开，立即报告并撤销相关授权，协调历史清理。仅删除最新版中的文件不能消除旧提交里的内容。

## 4. 复核和合并

1. 向 `main` 发 PR，按[模板](.github/PULL_REQUEST_TEMPLATE.md)说明任务、影响、验证、未测项和回退。准备阶段标记 Draft。PR 关联 Issue 时只在确实完成该问题时使用 `Closes #编号`。
2. 复核者运行 `git fetch origin`、`git diff --stat origin/main...HEAD` 和 `git diff origin/main...HEAD`。核对范围、数据迁移、状态回退、权限与测试证据。查看分支从起点以来的提交。问题标明文件、复现输入、预期和实际结果。
3. 主线变化时由执行者在自己的分支运行 `git merge origin/main`，同一文件有冲突先与责任人核对，再重跑受影响的验证。新增提交后按新 SHA 复核。禁止强推主线或改写他人分支。
4. [Verify](.github/workflows/verify.yml) 在 Windows 上运行公开范围检查、核心及浏览器测试。只有最新提交检查通过、阻塞问题解决、依赖满足后才由集成负责人执行 **Squash and merge**。CI 配置和权限变更要单独审查。此处是团队约定，仓库规则集的实际启用情况以 GitHub 设置为准。
5. 合并后核对远端 SHA 与主线 CI，记录 PR、剩余风险和下一步。回到主工作树，确认无本地冲突后执行 `git switch main` 和 `git pull --ff-only origin main`。只在确认任务内容均已合入、工作树干净且无人使用后，按授权移除该工作树和分支。Squash 后 Git 可能不认为原分支已合并，先比对 PR 和差异，不自动强删。

## 5. 发布与故障处理

- 仅对通过验证的主线提交建带说明的 `vX.Y.Z` 标签。修复递增补丁版本，兼容功能递增次版本，破坏性变更递增主版本。发布说明包含兼容性、迁移、已知限制和恢复步骤。未经发布决定不创建版本或分发安装包。
- 主线回归优先从最新 `origin/main` 建立 `hotfix/...`，对问题的 squash 提交执行 `git revert <SHA>` 或做最小修复，补回归并走同一 PR 流程。不能用重设主线替代回滚。涉及存档格式时先保全本机数据并验证回退版本能读旧档。
- 独立验证真实账号、桌面实际可见性、持续运行与手机送达。涉及云端、收费、自启或真实数据外发的方案交主规划决定。
