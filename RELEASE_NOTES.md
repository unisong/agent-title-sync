## v1.6.1

- 管理台可以检查正式版，确认后下载安装、重启并核对版本。每日检查可在「设置 → 更多设置」中开启，默认关闭。
- 正式版 ZIP 支持校验和回退。检测到本地文件改动时保留当前目录，Git 安装仅允许安全快进。
- 修复 Windows 使用短路径时误判 Git 仓库根目录、无法在线更新的问题。
- 修复 Codex 将已重试通过的任务误判为异常的问题，保留本轮已确认的完成或待验收标记。

**首次升级**

使用 Node.js 24 LTS 或 22.15 以上的 22.x 版本。v1.5.4 及更早版本请先退出旧管理台，下载带版本号的 ZIP，完整解压到新目录。Windows 可双击 `launch-ui.vbs`。其他平台在该目录运行 `node --no-warnings ./bin/agent-title-sync.mjs ui`。从旧目录迁移后，重新连接 MCP，并重新加载直接引用旧路径的常驻插件。设置和标题历史仍在用户目录。

**English**

The console can check for releases and install an update after confirmation. Daily checks are opt-in. ZIP installs support rollback, and Git installs require a clean fast-forward. The updater now recognizes Windows short paths to the same repository. Codex no longer treats a successful retry as a failure.

When upgrading from v1.5.4 or earlier, close the old console, download the named ZIP and extract it to a new folder. With Node.js 24 LTS or 22.15+ on the 22.x line, run `node --no-warnings ./bin/agent-title-sync.mjs ui`. On Windows you can double-click `launch-ui.vbs`. Reconnect MCP and update any plugins that point to the old path.
