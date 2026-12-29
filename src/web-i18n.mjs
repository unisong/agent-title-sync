export function mountWebI18n() {
  const STORAGE_KEY = 'ats.uiLang';
  const SKIP_SELECTOR = '.title-main, .title-sub, #logsContainer, #codexCommand, #previewRows > div > span:last-child, td[data-label="原标题"], td[data-label="建议标题"], code, #langToggle, script, style, textarea';
  const ATTRS = ['placeholder', 'title', 'aria-label'];

  const EXACT = {
    'Agent Title Sync · 本地管理台': 'Agent Title Sync · Local Console',
    '版本未知': 'Unknown version',
    '正在核对本机版本…': 'Checking local version…',
    '本机版本一致': 'Local version in sync',
    '需重启面板': 'Restart console required',
    '页面可刷新': 'Reload page available',
    '连接已断开': 'Disconnected',
    '无法核实本地版本': 'Unable to verify local version',
    '请确认面板可用并重新检查。': 'Ensure the local console is running and check again.',
    '请退出面板后重新打开。': 'Close the console and open it again.',
    '仅表示页面、管理台与本机文件一致。点击检查更新可查询 GitHub 正式版。': 'Confirms page, server, and local files match. Click Check updates for GitHub releases.',
    '请用浏览器重新加载本页。': 'Reload this page in your browser.',
    '请确认本地面板正在运行。': 'Verify the local console is running.',
    '检查更新': 'Check updates',
    '全局开关已开启': 'Sync enabled',
    '已全局暂停': 'Sync paused',
    '加载中...': 'Loading...',
    '刷新': 'Refresh',
    '诊断': 'Diagnostics',
    'GitHub 仓库': 'GitHub Repo',
    '在新标签页打开 unisong/agent-title-sync': 'Open unisong/agent-title-sync in a new tab',
    '会话': 'Sessions',
    '设置': 'Settings',

    // Codex setup
    '挂载 Codex 钩子': 'Install Codex hooks',
    '正在挂载并核验…': 'Installing & verifying…',
    '打开 Codex CLI': 'Open Codex CLI',
    '复制 /hooks': 'Copy /hooks',
    '重新检查': 'Re-check',
    '完成': 'Done',
    '第一项 Review hooks 怎么看？': 'How to read "Review hooks"?',
    '每行是一种触发时机。Installed 是已安装数，Active 是已启用数，Review 是待审核数。只看 Review 大于 0 的行，用方向键选中，按 Enter 查看命令，核对 Agent Title Sync 后按提示信任。': 'Each row is a hook trigger. Installed is configured count, Active is enabled count, Review is pending approval. Open rows with Review > 0, inspect the Agent Title Sync command, and trust it.',
    'UserPromptSubmit 是发送消息，PermissionRequest 是等待授权，Stop 是本轮结束，Interrupt 是中断。完成后按 Esc 返回。': 'UserPromptSubmit fires on prompt submit, PermissionRequest on approval prompt, Stop on turn end, Interrupt on abort. Press Esc when done.',
    '在 PowerShell 中手动启动': 'Launch manually in PowerShell',
    '复制启动命令': 'Copy command',
    '已复制，请粘贴到 PowerShell': 'Copied. Paste the command into PowerShell.',
    '请选中并复制下方启动命令': 'Select and copy the launch command below.',
    '已复制 /hooks，请粘贴到 Codex CLI': 'Copied /hooks. Paste it into Codex CLI.',
    '请在 Codex CLI 中手动输入 /hooks': 'Enter /hooks in Codex CLI.',

    // Sessions toolbar & table
    '筛选客户端': 'Filter client',
    '全部 Agent': 'All agents',
    '筛选进度': 'Filter status',
    '筛选进度或标题保护': 'Filter by status or title protection',
    '标题来源待核实': 'Unverified title source',
    '后台会复核标题来源，确认是自动标题后再生成摘要。': 'The background service checks the title source before generating a summary.',
    '缺少自动命名记录。确认可以改名时，在「更多」里选择「未锁定」，再点「AI 重算」。': 'The title source is unverified. To allow changes, choose More → Unlocked, then Regenerate with AI.',
    '首次摘要待补算': 'First summary pending retry',
    '已达后台补算次数上限，可在「更多」里点「AI 重算」。': 'Background retries exhausted. Choose More → Regenerate with AI.',
    '全部状态': 'All statuses',
    '需要我处理': 'Needs attention',
    '⏳ 进行中': '⏳ Running',
    '⏸️ 待确认': '⏸️ Waiting',
    '🔐 待授权': '🔐 Approval needed',
    '📋 待验收': '📋 Ready for review',
    '✅ 已完成': '✅ Done',
    '❌ 异常/中断': '❌ Error / Interrupted',
    '❌ 异常': '❌ Error',
    '⏹️ 已中断': '⏹️ Interrupted',
    '⚪ 未知状态': '⚪ Unknown',
    '未标记': 'Untagged',
    '无标记': 'No marker',
    '搜索标题、目录或会话 ID': 'Search title, directory, or session ID',
    '显示子任务': 'Show subtasks',
    '按当前客户端和搜索范围统计，不受状态筛选影响': 'Counted across current client and search scope, ignoring status filter',
    '仅看同名': 'Duplicates only',
    '查询': 'Search',
    '整理已有标题': 'Organize titles',
    '按待处理原因筛选': 'Filter by attention reason',
    '待授权': 'Approval',
    '待选择': 'Waiting',
    '待验收': 'Review',
    '执行失败': 'Failed',
    '疑似停滞': 'Stalled',
    '需要批准操作才能继续': 'Approval is required to continue',
    '需要你回复或选择下一步': 'Reply or choose the next step',
    '等待你检查并确认本轮结果': 'Review and confirm the result',
    '本轮执行失败，请查看会话中的报错': 'Check the session for the error',
    '等待授权推送仓库': 'Approve pushing to the repository',
    '等待授权安装依赖': 'Approve installing dependencies',
    '等待授权修改文件': 'Approve editing files',
    '等待授权执行命令': 'Approve running a command',
    '需要你完成登录或身份验证': 'Complete sign-in or verification',
    '需要你确认冲突处理方式': 'Confirm how to resolve the conflict',
    '需要你选择后续方案': 'Choose how to proceed',
    '等待你补充所需信息': 'Provide the missing information',
    '请求或任务执行超时': 'The request or task timed out',
    '权限不足，操作未完成': 'Insufficient permissions',
    '测试未通过，请检查失败项': 'Review the failed tests',
    '无法连接到所需服务': 'Could not connect to the required service',
    '当前标题 / 工作目录': 'Title / Working Directory',
    '状态': 'Status',
    '最近活动': 'Last Activity',
    '会话更新时间': 'Session updated at',
    '操作': 'Actions',
    '正在读取各 Agent 会话...': 'Loading agent sessions...',
    '正在更新…': 'Updating…',
    '总览可见时每 20 秒自动更新': 'Auto-refreshes every 20s while visible and idle',
    '没有匹配的会话记录': 'No matching sessions',
    '当前筛选范围没有同名会话': 'No duplicate titles in current scope',
    '每页会话数': 'Sessions per page',
    '上一页': 'Previous',
    '下一页': 'Next',
    '标题候选': 'Title candidates',
    '区分同名': 'Distinguish',
    '离线缓存': 'Offline cache',
    '客户端离线': 'Client offline',
    '客户端离线，重新连接后才能恢复。': 'The client is offline. Reconnect before restoring a title.',
    'Antigravity 当前离线。当前显示的是本地缓存标题。启动后点击刷新即可重新连接。': 'Antigravity is offline. Showing cached titles. Start Antigravity, then click Refresh to reconnect.',
    '更新失败，稍后重试': 'Refresh failed. Try again later.',
    '子任务': 'Subtask',
    '工具执行中': 'Running tool',
    '切换进度': 'Change status',
    '更多': 'More',
    '改名': 'Rename',
    '重生成': 'Regenerate',
    'AI 重算': 'Regenerate with AI',
    '生成中…': 'Generating…',
    '请先解锁标题并确认客户端在线': 'Unlock the title and make sure the client is online.',
    '请先保存设置，再生成候选标题。': 'Save your settings before generating suggestions.',
    '正在生成候选，请稍候': 'Generating a suggestion. Please wait.',
    'AI 建议与当前标题相同。': 'The AI suggestion matches the current title.',
    '已采用新标题': 'New title applied',
    '已恢复标题': 'Title restored',
    '已采用同名建议': 'Suggested title applied',
    '标题历史': 'Title history',
    '锁定正文': 'Lock title text',
    '完全锁定': 'Full lock',
    '解除锁定': 'Unlock',
    '标题受保护': 'Title protected',
    '正文已锁定': 'Title text locked',
    '手动命名': 'Named manually',
    '外部改名': 'Renamed outside the tool',
    '标题来源未知': 'Unknown title source',
    '正在核实来源': 'Checking title source',
    '无法核实 Codex 手动命名标记，已保留原名': 'Cannot verify the Codex manual rename marker. The current title was kept.',
    'DSH 会话与记录不匹配': 'The DSH session does not match the stored record.',
    'DSH 会话已变化，已保留原名': 'The DSH session changed. The current title was kept.',
    'DSH 正在使用此会话，请在客户端关闭该会话后重试': 'DSH is using this session. Close the session in the client and retry.',
    'DSH 会话不匹配、属于子任务或仍在运行，已跳过': 'Skipped a mismatched, delegated or active DSH session.',
    'DSH 标题写入后校验失败': 'Could not verify the DSH title after writing.',
    '未找到本机 DSH CLI 的存储接口，已保留原名。请通过 DSH 插件更新或安装兼容的 DSH CLI。': 'DSH storage is unavailable. The current title was kept. Use the DSH plugin or install a compatible DSH CLI.',
    '已解除锁定': 'Title unlocked',
    '已锁定正文，仍会同步进度': 'Title text locked. Progress will still sync.',
    '已锁定正文和进度': 'Title and progress locked',
    '锁定失败': 'Could not lock the title',
    '此标题已受保护，请先解锁': 'This title is protected. Unlock it first.',
    '会话完全锁定，请先解锁': 'This session is fully locked. Unlock it first.',
    '会话已完全锁定，解除后才能恢复。': 'Unlock this session before restoring a title.',
    '会话来源不匹配，请刷新后重试': 'The session source has changed. Refresh and try again.',
    '标题、会话或保护状态已改变，请刷新后重试': 'The title, session or lock has changed. Refresh and try again.',
    '写入期间会话已变化，请刷新检查': 'The session changed during the write. Refresh to check the result.',
    '锁定期间会话已变化，请刷新检查': 'The session changed while the lock was being updated. Refresh to check the result.',
    '生成期间标题或会话状态已改变，已保留当前标题': 'The title or session status changed during generation. The current title was kept.',
    '允许自动同步': 'Auto-sync enabled',
    '锁定正文，允许更新进度': 'Title text locked; progress updates allowed',
    '完全锁定，标题与进度均保持不变': 'Fully locked; title and progress frozen',
    '(无标题)': '(Untitled)',
    '（无标题）': '(Untitled)',

    // Diagnostics / Hooks tab
    '客户端与同步诊断': 'Clients & Sync Diagnostics',
    '设置摘要模型': 'Configure summary model',
    'Codex 同步诊断': 'Codex Sync Diagnostics',
    '检查遗漏状态': 'Check missing statuses',
    '暂无诊断记录': 'No diagnostics recorded yet',
    '已挂载': 'Installed',
    '部分挂载': 'Partial',
    '待信任': 'Pending trust',
    '未核实': 'Unverified',
    '未挂载': 'Not installed',
    '未检测到客户端': 'Client not detected',
    '已禁用': 'Disabled',
    '配置异常': 'Config error',
    '挂载 / 修复': 'Install / Repair',
    '卸载': 'Uninstall',
    '正在处理钩子并核验状态…': 'Updating hooks and verifying status…',
    '版本与更新': 'Version & Updates',
    '下载正式版': 'Download release',
    '回退版本': 'Roll back',
    '查询 GitHub 最新正式版': 'Check latest GitHub release',
    '尚未检查 GitHub 正式版': 'GitHub release not checked yet',
    '本机版本详情': 'Local build details',
    '最近的同步记录': 'Recent sync logs',
    '(暂无事件日志)': '(No event logs yet)',
    '高级操作': 'Advanced Actions',
    '全部挂载或修复': 'Install / Repair all',
    '全部卸载': 'Uninstall all',
    '退出面板': 'Shut down console',
    '管理面板已退出，可关闭此标签页。': 'Console shut down. You may close this tab.',

    // Settings tab
    '标题与进度': 'Titles & Progress',
    '更改仅在保存后用于后续标题，现有标题不变。': 'Changes apply to future titles after saving. Existing titles stay untouched.',
    '保存后仅影响后续标题；已有标题不会改变。': 'Applies to future titles after saving; existing titles stay unchanged.',
    '尚未保存': 'Unsaved changes',
    '启用自动同步': 'Enable auto-sync',
    '管理客户端': 'Manage clients',
    '保存设置': 'Save settings',
    '全局样式': 'Global Style',
    '选择推荐标题效果': 'Choose recommended style preset',
    '日常推荐': 'Daily',
    '项目加当前任务，显示执行阶段。': 'Project + current task with live execution stage.',
    '窄侧栏': 'Compact sidebar',
    '简洁标题，只显示状态标记。': 'Short titles with status markers only.',
    '少打扰': 'Quiet',
    '保留阶段，完成后隐藏标记。': 'Keep live stage, hide marker when done.',
    '当前为自定义组合。': 'Custom combination active.',
    '调整标题与进度': 'Adjust title & progress',
    '应用范围': 'Scope',
    '全局默认': 'Global default',
    '启用客户端同步': 'Enable client sync',
    '自动命名': 'Auto-rename',
    '显示进度': 'Show progress',
    '提示助手同步 Codex 桌面侧栏': 'Prompt assistant to sync Codex desktop sidebar',
    '需要当前会话提供 codex_app.set_thread_title 工具并实际调用；此选项不能直接刷新客户端界面。': 'Requires codex_app.set_thread_title in the active session; does not refresh the desktop UI directly.',
    '后台补齐进度和遗漏的首次摘要': 'Recover missed progress and first summaries in the background',
    '核实来源后才会补算，最多重试 3 次，可能产生模型费用。': 'Retries require a verified title source. Up to 3 model attempts may incur charges.',
    '命名方式': 'Naming style',
    '标题详略': 'Detail level',
    '表达详略': 'Detail level',
    '命名风格': 'Naming style',
    '简洁模式尽量精简，标准模式正常概括，详细模式补充关键背景。标题总字数上限统一设置。': 'Short is concise, Standard summarizes normally, Detailed adds key context. Shared max length applies to all.',
    '标题总字数上限': 'Max title length',
    '8–80 字，默认 60 字': '8–80 chars, default 60',
    '包含进度标记和空格。手动名称不裁剪。DeepSeek Harness 另限 UTF-8 字节数，默认 80 字节。': 'Includes status marker and space. Manual titles are never clipped. DeepSeek Harness also enforces an 80-byte UTF-8 cap.',
    '进度详略': 'Progress detail',
    '已隐藏进度，侧栏仅显示标题正文。': 'Progress hidden; sidebar shows title text only.',
    '进行中标记为空，侧栏不会显示阶段或步数。': 'Running marker is empty; stage/step counts are hidden.',
    '客户端提供执行记录时可显示阶段。仅在有明确计划时显示已完成步数和总数。': 'Shows execution stage when recorded. Step counts appear only with an explicit plan.',
    '进度标记': 'Marker style',
    '标记位置': 'Marker position',
    '名称保护': 'Title protection',
    '自定义进度标记，留空可隐藏该状态。': 'Custom markers; leave blank to hide a status.',
    '进行中': 'Running',
    '等回复': 'Waiting',
    '已完成': 'Done',
    '异常': 'Error',
    '已中断': 'Interrupted',
    '未知状态': 'Unknown',
    '未锁定': 'Unlocked',
    '严格保护': 'Strict',
    '智能识别': 'Smart',
    '只更新进度': 'Status only',
    '仅手动修改': 'Manual only',
    '简洁': 'Short',
    '标准': 'Standard',
    '详细': 'Detailed',
    '主题': 'Topic',
    '动作': 'Action',
    '提问': 'Question',
    '结果': 'Result',
    '自然表达': 'Natural',
    '关键词＋项目摘要': 'Keywords • Summary',
    '项目名': 'Project prefix',
    '· 小圆点': '· Middle dot',
    '‧ 中点': '‧ Hyphenation dot',
    '• 中等圆点（默认）': '• Bullet (default)',
    '● 大圆点': '● Black circle',
    '▪ 小方块': '▪ Small square',
    '› 箭头': '› Angle bracket',
    '│ 竖线': '│ Vertical bar',
    '表情符号': 'Emoji',
    '简洁符号': 'Plain symbols',
    '中文标签': 'Bracket labels',
    '专注模式': 'Focus (hide done)',
    '隐藏进度': 'Hidden',
    '自定义': 'Custom',
    '基础 · 仅状态': 'Basic · status only',
    '阶段 · 当前操作': 'Stage · active phase',
    '详细 · 阶段与完成步数': 'Detailed · stage & steps',
    '标题前': 'Prefix (before)',
    '标题后': 'Suffix (after)',
    'AI 摘要模型': 'AI Summary Model',
    '启用 AI 摘要': 'Enable AI summarization',
    '目标语言': 'Title language',
    '快捷预设': 'Quick presets',
    '接口快捷预设': 'Provider quick presets',
    'Ollama 本地': 'Ollama (Local)',
    '接口地址': 'Base URL',
    'API 密钥（可选）': 'API Key (optional)',
    '留空则保持已保存密钥或使用环境变量': 'Leave blank to keep saved key or use env var',
    '可用模型': 'Available models',
    '列表选中后填入': 'Select a model for',
    '主模型': 'Primary model',
    '备选模型': 'Fallback model',
    '搜索可用模型': 'Search available models',
    '按名称或 ID 搜索': 'Filter by name or ID',
    '读取可用模型': 'Load available models',
    '可用模型列表': 'Available models list',
    '点「读取可用模型」查看已保存接口中的模型': 'Click "Load available models" to query the saved endpoint',
    '正在读取当前已保存接口的可用模型…': 'Loading models from saved endpoint…',
    '接口未返回模型 ID；仍可手动输入模型名称。': 'Endpoint returned no model IDs; enter a model ID manually.',
    '接口地址已更改，请重新读取模型列表。': 'Base URL changed; reload the model list.',
    '没有匹配的模型，可清空搜索或手动输入模型 ID。': 'No matches. Clear the search or type a model ID.',
    '主模型 ID': 'Primary model ID',
    '备选模型 ID': 'Fallback model ID',
    '留空关闭备选': 'Leave blank to disable',
    '备选模型须与主模型不同': 'Choose a different fallback model.',
    '预留进度标记后，全部候选均超过标题长度上限': 'All candidates exceed the title limit with the status marker included.',
    '可直接输入模型 ID': 'Enter model ID directly',
    '测试主模型': 'Test primary',
    '测试备选模型': 'Test fallback',
    '请检查接口密钥、供应商登录状态和模型权限。': 'Check your API key, provider sign-in and model access.',
    '正在用示例文本测试模型…': 'Testing model with sample conversation…',
    '先保存新接口地址，再读取模型或测试。': 'Save the new Base URL before loading models or testing.',
    '主模型失败时，用同一接口和密钥尝试一次备选模型。使用 Magpie 时，建议选另一个供应商的模型。': 'If the primary fails, the fallback runs once using the same endpoint and key. With Magpie, choose a model from another provider for better coverage.',
    '示例测试只调用所选模型，可能产生费用。': 'Sample tests use only the selected model and may incur charges.',
    '无可用候选': 'No candidate',
    '自动更新轮次': 'Retitle on turns',
    '额外命名要求': 'Custom instruction',
    '例如，保留核心模块名称': 'e.g., preserve core module names',
    '启用 AI 摘要时，请填写接口地址和模型名称。': 'Enter Base URL and Model ID when AI summarization is enabled.',
    '启用 AI 摘要时，请填写接口地址与模型名称。': 'Enter Base URL and Model ID when AI summarization is enabled.',
    '请用逗号分隔正整数轮次，例如 1, 3。': 'Enter positive turn numbers separated by commas, e.g. 1, 3.',
    '已删除这项偏好统计。': 'Preference statistics deleted.',
    '已清空学习数据，命名设置和标题历史未变。': 'Preference data cleared. Naming settings and title history are unchanged.',
    '更多设置': 'More Settings',
    '关键词摘要分隔符': 'Keyword separator',
    '分隔符': 'Separator',
    '仅用于“关键词＋项目摘要”格式，默认使用中等圆点 •。选择后，旧标题可通过“仅调整标题样式”重排。': 'Used only for "Keywords • Summary" style (default •). Restyle existing titles in Organize titles.',
    '管理台运行时间': 'Console idle lifetime',
    '无活动自动退出': 'Auto-exit when idle',
    '分钟，填 0 始终运行': 'minutes (0 = keep running)',
    '默认 45 分钟。更改保存后生效；退出按钮仍可随时手动关闭管理台。': 'Default 45 min. Takes effect after saving; Shut down closes it anytime.',
    '版本更新': 'Version updates',
    '打开管理台时自动检查更新': 'Auto-check updates on open',
    '每天最多查询一次 GitHub 正式版。发现新版仅在页眉提示，由你决定是否安装。': 'Checks GitHub at most once per 24 hours. Updates always require confirmation.',
    '项目简称': 'Project aliases',
    '所有客户端共用。按项目名或目录设置简称，只影响之后生成的标题。': 'Shared across clients. Applies only to future titles.',
    '添加简称': 'Add alias',
    '项目名或绝对目录': 'Project name or absolute path',
    '简称': 'Alias',
    '移除': 'Remove',
    '保存后只影响未来生成的标题。': 'Applies only to future titles after saving.',
    '其他提醒与偏好': 'Alerts & Preferences',
    '疑似停滞提醒': 'Stall alert',
    '分钟，填 0 关闭': 'minutes (0 = off)',
    '无活动超过设定时间后提醒检查，不会终止任务。': 'Flags inactive tasks for review without stopping them.',
    '在本机学习手动改名': 'Learn from manual renames locally',
    '此项默认关闭，仅根据你的手动改名生成可选建议。': 'Off by default. Builds optional local suggestions from manual renames.',
    '清空学习数据': 'Clear learning data',
    '侧栏预览': 'Sidebar Preview',
    '预览客户端': 'Preview client',
    '显示宽度': 'Width',
    '当前宽度可能遮住进度标记。可改放标题前，或选择更短的标题。': 'Current width may clip the marker. Place it as a prefix or use shorter titles.',
    '部分标题显示不全。将鼠标停在标题上可查看全文。': 'Some titles are clipped. Hover to see full text.',
    '中文示例，只展示进行中、待验收和已完成。不会读取真实会话。': 'Sample preview (running, review, done). Does not read real sessions.',
    '中文示例，不会读取或修改真实会话。': 'Sample preview. Does not read or modify real sessions.',
    '少打扰模式会隐藏已完成、已中断和未知状态的标记。': 'Quiet mode hides markers for done, interrupted, and unknown sessions.',
    '此客户端仅支持基础状态。': 'This client supports basic statuses only.',
    '正在读取配置…': 'Loading settings…',
    '已保存，已有标题尚未改动。': 'Saved. Existing titles remain unchanged.',

    // Backfill / Organize tab
    '扫描和恢复预览不会调用模型。': 'Scanning and loading saved previews do not call the model.',
    '客户端': 'Client',
    '整理哪个客户端': 'Select client to organize',
    '整理方式': 'Organize mode',
    '按当前设置全部重新生成': 'Regenerate all with current rules',
    '仅更新旧版标题': 'Update legacy titles only',
    '仅调整标题样式': 'Restyle existing titles only',
    '刷新名单': 'Refresh list',
    '核对 Codex 遗漏': 'Check Codex missing',
    '批量整理进度': 'Batch progress',
    '暂停': 'Pause',
    '已保存的标题预览': 'Saved title previews',
    '当前预览': 'Current preview',
    '为缺少预览的标题生成建议': 'Generate missing previews',
    '生成所选预览': 'Generate selected',
    '重试失败项': 'Retry failed',
    '重试所选失败项': 'Retry selected failed',
    '重新生成失效预览': 'Regenerate stale',
    '重新生成所选失效预览': 'Regenerate selected stale',
    '采用所选预览': 'Apply selected',
    '全选待生成项': 'Select all pending',
    '全选失败项': 'Select all failed',
    '全选失效项': 'Select all stale',
    '全选可采用项': 'Select all ready',
    '选择': 'Select',
    '原标题': 'Current title',
    '新标题预览': 'New title preview',
    '处理结果': 'Result',
    '采用': 'Apply',
    '生成': 'Generate',
    '重算': 'Refresh',
    '重试': 'Retry',
    '已采用': 'Applied',
    '待生成': 'Pending',
    '预览已失效': 'Stale',
    '已跳过': 'Skipped',
    '失败': 'Failed',
    '写入失败': 'Write failed',
    '保留上次预览': 'Kept previous preview',
    '可写入': 'Ready',
    '已写入': 'Written',
    '定位会话': 'Locate session',
    '正在生成预览…': 'Generating preview…',
    '正在核对名单和已保存的预览，不调用模型。': 'Checking session list and saved previews (no model call).',
    '当前范围没有可整理的标题。': 'No titles to organize in this scope.',
    '未发现遗漏的 Codex 状态。': 'No missing Codex statuses found.',
    '没有需要调整样式的标题。': 'No titles need restyling.',
    '可勾选已核实的客户端自动标题和插件生成的标题。先生成预览，再选择要采用的标题。': 'Select verified auto-generated or tool-generated titles. Preview first, then choose which to apply.',
    '仅列出本插件按旧规则生成的标题。要处理 Codex 自动命名的会话，请切换到「按当前设置全部重新生成」。': 'Lists only titles generated under older rules. For Codex auto-titles, switch to "Regenerate all".',
    '用本地缓存调整标题和进度样式，不调用模型。': 'Adjusts title and marker formatting from local cache without calling the model.',
    '核对 Codex 已记录的会话，确认后仅补齐遗漏的状态。': 'Checks recorded Codex sessions and fills only missing statuses after confirmation.',
    '勾选要采用或重新生成的标题，默认不选中。': 'Select titles to apply or generate. None are selected by default.',
    '未完成的生成任务已保存。': 'Unfinished generation job saved.',
    '正在写入…': 'Writing…',
    '撤销这次写入': 'Undo write',
    '写入前快照': 'Pre-write snapshot',
    '内容已恢复、变更或锁定，未覆盖': 'Already restored, changed or locked; not overwritten',
    '原名为空，无法安全恢复': 'The original title is empty and cannot be safely restored',
    '进度读取失败，可刷新名单恢复已生成的预览。': 'Could not read progress. Refresh the list to recover saved previews.',
    '该操作已停用，请先生成预览并选择要处理的项目。': 'This action is no longer available. Generate previews and select the items to process.',
    '上一批仍在处理中，请稍后再试。': 'Another batch is still running. Please wait.',
    '请先到「设置」保存修改，再继续操作。': 'Save changes in Settings before continuing.',

    // Dialogs
    '输入新名称。保存后将锁定文字，只更新状态图标。': 'Enter a new title. Saving locks the text. Only the status icon will update.',
    '将重新生成范围内全部标题的预览，成功后替换已有全量预览，原名不变': 'Regenerate previews for all titles in scope. Successful previews replace previous suggestions without changing titles.',
    '继续生成本批剩余预览，不写入': 'Resume generating previews for the remaining sessions without changing titles.',
    '只为勾选的标题生成建议，不写入': 'Generate suggestions only for selected titles without changing them.',
    '只重试勾选的失败标题，保留其他预览，不写入': 'Retry only the selected failures. Other previews and titles stay unchanged.',
    '只重新生成勾选的失效预览，保留其他预览，不写入': 'Regenerate only the selected stale previews. Other previews and titles stay unchanged.',
    '还原这次写入前的标题？已锁定或另有修改的会话可能被跳过。': 'Restore the titles from before this write? Locked or modified sessions may be skipped.',
    '立即清空本机的命名偏好统计？此操作无法撤销。标题历史、当前设置和学习开关都将保留。': 'Clear local naming preference statistics? This cannot be undone. Title history, current settings and the learning toggle will be kept.',
    '退出后各客户端的钩子仍可运行。如果没有运行 MCP 服务，Codex 和 Claude Code 的阶段更新与 Codex 自动校正将暂停。确定退出？': 'Client hooks will keep running. Without an MCP service, stage updates for Codex and Claude Code and automatic corrections for Codex will pause. Exit the console?',
    '选择要恢复的标题': 'Select title to restore',
    '加载更早记录': 'Load earlier',
    '建议正文': 'Suggested title text',
    '恢复后锁定正文': 'Lock title text after restore',
    '关闭': 'Close',
    '手动改名': 'Rename manually',
    '确认恢复': 'Confirm restore',
    '采用新标题？': 'Adopt new title?',
    '当前标题': 'Current title',
    'AI 建议': 'AI suggestion',
    '保留原名': 'Keep current',
    '采用新标题': 'Adopt title',
    '完整更新日志 ↗': 'Full release notes ↗',
    '下载 ZIP ↗': 'Download ZIP ↗',
    '立即更新': 'Update now',
    '稍后再说': 'Later',
    '确认回退': 'Confirm rollback',
    '取消': 'Cancel',
    '后台继续': 'Continue in background',
    '发现新版本': 'Update available',
    '已是最新正式版': 'Up to date',
    '本机版本较新': 'Local version is newer',
    '本机为开发版本': 'Development build',
    '正在下载': 'Downloading',
    '正在校验': 'Verifying',
    '正在安装': 'Installing',
    '正在重启管理台': 'Restarting console',
    '正在回退': 'Rolling back',
    '暂无标题历史。': 'No title history yet.',
    '正在读取标题历史…': 'Loading title history…',
    '恢复所选正文，保留当前任务进度。': 'Restores the selected text while keeping current progress.',
    '当前记录中没有可恢复的其他标题。': 'No other restorable titles in history.',
  };

  const labelFor = label => Object.hasOwn(EXACT, label) ? EXACT[label] : label;
  const preferenceLabel = label => label.split(' · ').map(labelFor).join(' · ');
  const PATTERNS = [
    [/^(.+)。请在「设置 → AI 摘要模型」中分别测试已配置的模型，再通过「更多 → AI 重算」重试。$/, '$1. Test each configured model in Settings → AI Summary Model, then retry via More → Regenerate with AI.'],
    [/^主模型 (.+)，备选模型 (.+)$/, 'Primary model $1, fallback model $2'],
    [/^疑似停滞 · 已 (\d+) 分钟没有新活动，未见工具执行或结束记录$/, 'Stalled · No activity for $1 min. No active tool or completion recorded.'],
    [/^(待授权|待选择|待验收|执行失败) · (.+)$/, (_, label, reason) => labelFor(label) + ' · ' + labelFor(reason)],
    [/^卸载(.+)的标题同步钩子？$/, (_, client) => 'Uninstall title sync hooks for ' + (client === '所有客户端' ? 'all clients' : client) + '?'],
    [/^(.+)。将调用摘要模型处理 (\d+) 条会话，可能产生费用。确认继续？$/, (_, action, count) => labelFor(action) + ' The summary model will process ' + count + (count === '1' ? ' session.' : ' sessions.') + ' Charges may apply. Continue?'],
    [/^确认采用已勾选的 (\d+) 条标题？不调用模型，写入前会保存快照。$/, 'Apply the selected titles ($1)? No model calls will be made. A snapshot will be saved before writing.'],
    [/^删除「(.+)」这项偏好统计？其他统计、标题和设置都会保留。$/, (_, label) => 'Delete preference statistics for “' + preferenceLabel(label) + '”? Other statistics, titles and settings will be kept.'],
    [/^已填入全局默认的「(.+)」，可继续修改，保存配置后生效。$/, (_, label) => 'Set “' + preferenceLabel(label) + '” as the global default. Save to apply.'],
    [/^已更新：([\s\S]+)$/, 'Updated: $1'],
    [/^状态已切换：([\s\S]+)$/, 'Status changed: $1'],
    [/^(写入失败|失败|切换失败|还原失败|保存失败|操作失败|读取状态失败|加载失败|摘要生成失败|读取配置失败|清空学习数据失败|读取学习数据失败|读取模型失败|测试失败)[：，]([\s\S]+)$/, (_, action, reason) => {
      const failures = { 写入失败: 'Write failed', 失败: 'Failed', 切换失败: 'Status change failed', 还原失败: 'Restore failed', 保存失败: 'Save failed',
        操作失败: 'Action failed', 读取状态失败: 'Could not read status', 加载失败: 'Load failed', 摘要生成失败: 'Summary generation failed',
        读取配置失败: 'Could not load settings', 清空学习数据失败: 'Could not clear preference data', 读取学习数据失败: 'Could not read preference data',
        读取模型失败: 'Could not read models', 测试失败: 'Test failed' };
      return failures[action] + ': ' + labelFor(reason);
    }],
    [/^(.+) · (正文已锁定|手动命名|外部改名|标题来源未知|完全锁定|正在核实来源|标题受保护)$/, (_, label, reason) => labelFor(label) + ' · ' + labelFor(reason)],
    [/^Antigravity 当前离线。待处理总数中有 (\d+) 条来自离线缓存，状态可能已变化。启动后点击刷新即可重新连接。$/, 'Antigravity is offline. Cached sessions needing attention: $1. Their status may have changed. Start Antigravity, then click Refresh to reconnect.'],
    [/^(.+) 离线，启动后可刷新名单$/, '$1 is offline. Start the client and refresh the list.'],
    [/^(.+) · 写入前快照$/, '$1 · Pre-write snapshot'],
    [/^已还原 (\d+) 条，跳过 (\d+) 条，失败 (\d+) 条。(.*)$/, (_, restored, skipped, failed, reasons) =>
      'Restored: ' + restored + '. Skipped: ' + skipped + '. Failed: ' + failed + '.' + (reasons ? ' ' + reasons.split('。').map(labelFor).join('.') : '')],
    [/^写入未完成，预览和选择仍保留。(.+)$/, (_, reason) => 'Write incomplete. Previews and selections were kept. ' + labelFor(reason)],
    [/^更新于 (.+)$/, 'Updated at $1'],
    [/^第 (\d+)–(\d+) 条$/, 'Showing $1–$2'],
    [/^每页 (\d+) 条$/, '$1 / page'],
    [/^(\d+)\/(\d+) 条钩子已启用并受信任$/, '$1/$2 hooks enabled & trusted'],
    [/^继承全局 · (.+)$/, (_, rest) => 'Inherit global · ' + (EXACT[rest] || rest)],
    [/^已完成 (\d+\/\d+)$/, 'Done $1'],
    [/^(\d+) 条同名$/, '$1 duplicates'],
    [/^生成全部预览（(\d+)）$/, 'Generate all previews ($1)'],
    [/^继续生成（剩余 (\d+) 条）$/, 'Resume ($1 remaining)'],
    [/^采用所选预览 (\d+) 条$/, 'Apply selected ($1)'],
    [/^已选 (\d+) \/ (\d+) 条，已跳过 (\d+) 条，失败 (\d+) 条$/, 'Selected $1 / $2, skipped $3, failed $4'],
    [/^查看 (\d+) 条受保护的标题和原因$/, 'View $1 protected titles & reasons'],
    [/^只看(.+)的会话，再次点击取消筛选$/, (_, label) => 'Show only ' + (EXACT[label] || label) + ' sessions; click again to clear'],
    [/^已填入 (.+) 预设，保存设置后生效。$/, 'Filled $1 preset. Save settings to apply.'],
    [/^已选择「(.+)」，保存后生效。$/, (_, label) => 'Selected "' + (EXACT[label] || label) + '". Save to apply.'],
    [/^显示 (\d+) \/ (\d+) 个模型。清空搜索可滚动浏览完整列表。$/, 'Showing $1 / $2 models. Clear search to browse all.'],
    [/^已读取 (\d+) 个模型。$/, 'Loaded $1 models.'],
    [/^(简洁|标准|详细) · (.+)$/, (_, length, title) => labelFor(length) + ' · ' + labelFor(title)],
    [/^下载 ZIP（(\d+) KB）↗$/, 'Download ZIP ($1 KB) ↗'],
    [/^本机 v(.+) · GitHub 正式版 v(.+)$/, 'Local v$1 · GitHub release v$2'],
    [/^当前名称 · (.+)$/, (_, rest) => 'Current · ' + (EXACT[rest] || rest)],
    [/^连接(.+) · 格式(.+) · 主题(.+) · (.+) ms$/, (_, a, b, c, ms) => {
      const m = { '通过': 'OK', '未通过': 'FAIL', '未检验': 'N/A' };
      return 'Transport ' + (m[a] || a) + ' · Schema ' + (m[b] || b) + ' · Topic ' + (m[c] || c) + ' · ' + ms + ' ms';
    }],
    [/^(.+) 使用「(.+)」。切换样式会保留保护规则和客户端单独设置。$/, (_, ag, prot) => ag + ' uses "' + (EXACT[prot] || prot) + '". Switching presets keeps protection & per-client overrides.'],
    [/^已统计 (\d+) 个会话(.*)$/, (_, n, tail) => n + ' sessions analyzed' + (tail.includes('至少 3 个会话') ? '. At least 3 needed for suggestions.' : tail.includes('暂无新的调整建议') ? '. No new suggestions yet.' : '')],
    [/^回退至 (.+)$/, 'Roll back to $1'],
  ];

  function translateText(raw) {
    if (!raw || !raw.trim()) return raw;
    const match = raw.match(/^(\s*)([\s\S]*?)(\s*)$/);
    const core = match[2];
    if (Object.hasOwn(EXACT, core)) return match[1] + EXACT[core] + match[3];
    for (const [re, rep] of PATTERNS) {
      if (re.test(core)) return match[1] + core.replace(re, rep) + match[3];
    }
    return raw;
  }

  function isSkipped(node) {
    const el = node.nodeType === 1 ? node : node.parentElement;
    return Boolean(el && el.closest && el.closest(SKIP_SELECTOR));
  }

  function detectInitialLang() {
    try {
      const q = new URLSearchParams(location.search).get('lang');
      if (q === 'en' || q === 'zh') {
        localStorage.setItem(STORAGE_KEY, q);
        return q;
      }
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === 'en' || saved === 'zh') return saved;
    } catch {}
    const nav = String((typeof navigator !== 'undefined' && navigator.language) || '').toLowerCase();
    return nav && !nav.startsWith('zh') ? 'en' : 'zh';
  }

  let lang = detectInitialLang();
  let applying = false;
  let observer = null;
  let pendingTimer = null;

  function processTextNode(node, toEn) {
    if (isSkipped(node) || node.parentElement?.matches?.('#protectedList > div > span')) return;
    if (toEn) {
      if (node.__zh === undefined || (node.nodeValue !== node.__en && /[\u4e00-\u9fff]/.test(node.nodeValue || ''))) {
        node.__zh = node.nodeValue;
      }
      const next = translateText(node.__zh);
      if (next !== node.nodeValue) {
        node.__en = next;
        node.nodeValue = next;
      }
    } else if (node.__zh !== undefined && node.nodeValue === node.__en) {
      node.nodeValue = node.__zh;
    }
  }

  function processElementAttrs(el, toEn) {
    if (!el || el.nodeType !== 1 || el.matches?.(SKIP_SELECTOR)) return;
    for (const attr of ATTRS) {
      if (!el.hasAttribute(attr)) continue;
      const val = el.getAttribute(attr);
      el.__zhAttrs ??= {};
      el.__enAttrs ??= {};
      if (toEn) {
        if (el.__zhAttrs[attr] === undefined || (val !== el.__enAttrs[attr] && /[\u4e00-\u9fff]/.test(val || ''))) {
          el.__zhAttrs[attr] = val;
        }
        const next = translateText(el.__zhAttrs[attr]);
        if (next !== val) {
          el.__enAttrs[attr] = next;
          el.setAttribute(attr, next);
        }
      } else if (el.__zhAttrs[attr] !== undefined && val === el.__enAttrs[attr]) {
        el.setAttribute(attr, el.__zhAttrs[attr]);
      }
    }
  }

  function applyTree(root) {
    if (!root) return;
    const toEn = lang === 'en';
    applying = true;
    try {
      if (root.nodeType === 3) {
        processTextNode(root, toEn);
        return;
      }
      if (root.nodeType === 1) processElementAttrs(root, toEn);
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      let current = walker.nextNode();
      while (current) {
        if (current.nodeType === 3) processTextNode(current, toEn);
        else if (current.nodeType === 1) processElementAttrs(current, toEn);
        current = walker.nextNode();
      }
    } finally {
      applying = false;
    }
  }

  function updateToggle() {
    const btn = document.getElementById('langToggle');
    if (btn) {
      btn.textContent = lang === 'en' ? '中文' : 'EN';
      btn.setAttribute('aria-pressed', String(lang === 'en'));
    }
    if (document.documentElement) {
      document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    }
    if (!document.__zhTitle) document.__zhTitle = document.title;
    document.title = lang === 'en' ? (EXACT[document.__zhTitle] || 'Agent Title Sync · Local Console') : document.__zhTitle;
  }

  function syncObserver() {
    if (typeof MutationObserver === 'undefined' || !document.body) return;
    if (lang === 'en' && !observer) {
      observer = new MutationObserver(() => {
        if (applying || lang !== 'en') return;
        clearTimeout(pendingTimer);
        pendingTimer = setTimeout(() => applyTree(document.body), 16);
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    } else if (lang === 'zh' && observer) {
      observer.disconnect();
      observer = null;
      clearTimeout(pendingTimer);
    }
  }

  function applyLang() {
    updateToggle();
    if (document.body) applyTree(document.body);
    syncObserver();
  }

  const toggle = document.getElementById('langToggle');
  if (toggle) {
    toggle.addEventListener('click', () => {
      lang = lang === 'en' ? 'zh' : 'en';
      try { localStorage.setItem(STORAGE_KEY, lang); } catch {}
      applyLang();
    });
  }

  applyLang();
  return text => lang === 'en' ? translateText(text) : text;
}
