export const PHASES = { investigate: '排查中', edit: '修改中', test: '测试中', publish: '发布中' };
export const PROGRESS_INTERVAL = 20000;

export function toolPhase(name, command = '') {
  const tool = String(name || '').toLowerCase().split(/__|\./).pop();
  if (/^(apply_patch|edit|multiedit|write|write_file|replace|edit_file|str_replace_editor|notebookedit)$/.test(tool)) return 'edit';
  if (/^(read|glob|grep|list_dir|read_file|search|web_search|websearch|web_fetch|webfetch|view_image|find_symbol|search_for_pattern)$/.test(tool)) return 'investigate';
  if (/^(run_tests?|test|lint|typecheck)$/.test(tool)) return 'test';
  if (/^(deploy|publish|release)$/.test(tool)) return 'publish';
  if (!command || !/^(exec_command|bash|shell|shell_command|powershell|pwsh|run_command|run_shell_command|terminal|command_execution)$/.test(tool)) return '';
  const commands = String(command).slice(0, 16384).toLowerCase().replace(/"(?:[^"\\]|\\.)*(?:"|$)|'[^']*(?:'|$)/g, 'quoted')
    .split(/[\r\n;&|]+/).map(part => part.trim().replace(/^(?:sudo\s+)?(?:[\w.]+=[^\s]+\s+)*/, ''));
  if (commands.some(part => /^(?:git push|gh release create|(?:npm|pnpm|yarn|cargo) publish|(?:vercel|netlify|wrangler) deploy|docker push)(?:\s|$)/.test(part) && !/--dry-run\b|^git push .*?-n\b/.test(part))) return 'publish';
  if (commands.some(part => /^(?:(?:npm|pnpm|yarn|bun)(?: run)? (?:test|lint|typecheck|check|build)|(?:npx )?(?:jest|vitest|playwright test|eslint|tsc)|node\b.*\s--(?:test|check)|(?:python\d* -m )?(?:pytest|unittest)|(?:go|cargo|dotnet) test|mvn test|git diff --check)(?:[\s:]|$)/.test(part))) return 'test';
  if (commands.some(part => /^(?:apply_patch|set-content|add-content|sed -i|patch)(?:\s|$)/.test(part))) return 'edit';
  if (commands.some(part => /^(?:rg|ls|cat|find|grep|head|tail|get-content|get-childitem|get-item|select-string|git (?:log|show|status|diff|blame)|pwd)(?:\s|$)/.test(part))) return 'investigate';
  return '';
}

export function planCount(progress) {
  const { completed, total } = progress || {};
  return Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(completed) && completed >= 0 && completed <= total
    ? `${completed}/${total}` : '';
}

export function stageFields(progress) {
  if (!progress) return;
  const phase = Object.hasOwn(PHASES, progress.phase) ? progress.phase : '';
  if (!phase && !planCount(progress)) return;
  return { phase, ...(planCount(progress) ? { completed: progress.completed, total: progress.total } : {}) };
}

export const ATTENTION_TYPES = ['permission', 'waiting', 'review', 'error', 'stalled'];

const reasons = {
  permission: '需要批准操作才能继续',
  waiting: '需要你回复或选择下一步',
  review: '等待你检查并确认本轮结果',
  error: '本轮执行失败，请查看会话中的报错',
};

export function attentionReason(detail, text = '') {
  const tail = String(text || '').slice(-420);
  if (detail === 'permission') {
    if (/git push|推送/i.test(tail)) return '等待授权推送仓库';
    if (/install|安装/i.test(tail)) return '等待授权安装依赖';
    if (/write|写入|修改文件/i.test(tail)) return '等待授权修改文件';
    if (/exec|命令/i.test(tail)) return '等待授权执行命令';
  }
  if (detail === 'waiting') {
    if (/登录|验证身份|二次验证|sign in/i.test(tail)) return '需要你完成登录或身份验证';
    if (/冲突|conflict/i.test(tail)) return '需要你确认冲突处理方式';
    if (/选择|方案|choose/i.test(tail)) return '需要你选择后续方案';
    if (/提供|补充/i.test(tail)) return '等待你补充所需信息';
  }
  if (detail === 'error') {
    if (/超时|timed? ?out/i.test(tail)) return '请求或任务执行超时';
    if (/权限不足|permission denied/i.test(tail)) return '权限不足，操作未完成';
    if (/测试失败|tests? failed/i.test(tail)) return '测试未通过，请检查失败项';
    if (/连接失败|无法连接|connection refused/i.test(tail)) return '无法连接到所需服务';
  }
  return reasons[detail] || '';
}

export function currentActivity(record, activity) {
  if (!record || !activity?.progress || !Number.isFinite(activity.at) || activity.at <= 0) return;
  if (record.turnId && activity.turnId && record.turnId !== activity.turnId) return;
  if (activity.at < (record.manualAt || 0)) return;
  const latest = Math.max(activity.at, activity.progress.activityAt || 0);
  if (!Number.isFinite(latest) || latest < (record.lastHookAt || 0) - 5000) return;
  return activity;
}

export function describeSession(row, record, activity, config, now = Date.now()) {
  const detail = row.statusDetail || row.status;
  let attention = Object.hasOwn(reasons, detail) ? detail : '';
  let reason = attention && (record?.statusDetail === detail && record?.attentionReason || reasons[detail]);
  const current = !row.internal && !row.offline && !row.fullyLocked && currentActivity(record, activity);
  const result = {};
  if (current && row.status === 'running' && current.event === 'start') {
    const evidence = current.progress;
    const phase = Object.hasOwn(PHASES, evidence.phase) ? evidence.phase : '';
    const activityAt = Math.max(current.at, evidence.activityAt || 0, record.lastHookAt || 0);
    const inFlight = Boolean(evidence.inFlight);
    result.progress = {
      phase, label: PHASES[phase] || '', step: evidence.step || '', activityAt, inFlight,
      ...(planCount(evidence) ? { completed: evidence.completed, total: evidence.total } : {}),
    };
    if (['permission', 'review', 'waiting'].includes(evidence.waiting)) {
      attention = evidence.waiting;
      reason = reasons[attention];
      Object.assign(result, { status: 'waiting', statusDetail: attention });
    } else if (config.stallMinutes >= 5 && now - activityAt >= config.stallMinutes * 60000 &&
        Number.isFinite(evidence.activityAt) && evidence.activityAt >= current.at && evidence.inFlight === false &&
        row.runState !== 'RUN_STATE_RUNNING' && record.status === 'running') {
      attention = 'stalled';
      reason = `已 ${Math.floor((now - activityAt) / 60000)} 分钟没有新活动，未见工具执行或结束记录`;
    }
  }
  if (attention) Object.assign(result, { attention, reason });
  return result;
}
