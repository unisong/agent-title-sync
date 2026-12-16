export const updateStyles = `
  #headerUpdate { color: #9bc0ff; padding: 3px 6px; margin-left: 2px; line-height: 1.4; font-size: 13px; background: none; border: none; }
  #headerUpdate:hover { text-decoration: underline; text-underline-offset: 3px; }
  #headerUpdate.notice { color: #efd08a; }
  #updateHealth, #updateHistory, #updateNotice { margin-top: 5px; overflow-wrap: anywhere; }
  #updateDialog { width: min(480px, calc(100% - 24px)); gap: 14px; }
  #updateDialog a { color: #9bc0ff; text-underline-offset: 3px; }
  #updateDialog h2 { font-size: 18px; }
  #updateVersions { font-size: 14px; color: var(--muted); margin-top: -10px; }
  #updateSummary { max-height: 34dvh; overflow: auto; overscroll-behavior: contain; white-space: pre-line; overflow-wrap: anywhere; }
  #updateLinks { font-size: 13px; }
  #updateProgress { width: 100%; height: 10px; }
  #updateButtons { padding-top: 14px; border-top: 1px solid var(--border); }
`;

export const updateDialog = `
<dialog id="updateDialog" aria-labelledby="updateHeading" aria-describedby="updateMessage">
  <h2 id="updateHeading"></h2>
  <div id="updateVersions" hidden></div>
  <div id="updateSummary" hidden></div>
  <div class="switch-row" id="updateLinks" hidden>
    <a id="updateLog" target="_blank" rel="noopener noreferrer">完整更新日志 ↗</a>
    <a id="updateZip" target="_blank" rel="noopener noreferrer" hidden>下载 ZIP ↗</a>
  </div>
  <progress max="100" id="updateProgress" aria-labelledby="updateHeading" hidden></progress>
  <div id="updateMessage" class="note" role="status"></div>
  <div id="updateButtons" class="toolbar">
    <button type="button" id="dismissUpdate" autofocus>关闭</button>
    <button type="button" id="confirmUpdate" class="primary" hidden>立即更新</button>
  </div>
</dialog>`;

export function mountUpdates({ api, toast, hasUnsavedSettings, pageVersion }) {
  const get = id => document.getElementById(id);
  const header = get('headerUpdate');
  const check = get('releaseCheck');
  const rollback = get('rollbackOpen');
  const dialog = get('updateDialog');
  const confirm = get('confirmUpdate');
  const dismiss = get('dismissUpdate');
  const releases = 'https://github.com/unisong/agent-title-sync/releases/';
  const labels = { update: '发现新版本', current: '已是最新正式版', ahead: '本机版本较新', development: '本机为开发版本' };
  const phases = { download: '正在下载', verify: '正在校验', install: '正在安装', restart: '正在重启管理台', rollback: '正在回退' };
  let state;
  let revision = 0;
  let active;
  let submitting = false;
  let deadline;
  let initiatedHere = false;
  let confirmation;

  function describe(title, message, { versions, summary, release, action, percent, error = false } = {}) {
    get('updateHeading').textContent = title;
    get('updateMessage').className = error ? 'issue' : 'note';
    get('updateMessage').textContent = message;
    get('updateVersions').hidden = !versions;
    get('updateVersions').textContent = versions || '';
    get('updateSummary').hidden = !summary;
    get('updateSummary').textContent = summary || '';
    get('updateLinks').hidden = !release;
    if (release) {
      get('updateLog').href = release.url?.startsWith(releases + 'tag/') ? release.url : releases + 'latest';
      const zip = get('updateZip');
      zip.hidden = release.status !== 'update' || !release.downloadUrl?.startsWith(releases + 'download/');
      if (!zip.hidden) zip.href = release.downloadUrl;
      zip.textContent = release.size > 0 ? '下载 ZIP（' + Math.ceil(release.size / 1024) + ' KB）↗' : '下载 ZIP ↗';
    }
    const progress = get('updateProgress');
    progress.hidden = percent === undefined;
    if (Number.isFinite(percent)) progress.value = percent;
    else progress.removeAttribute('value');
    confirm.hidden = !action;
    confirm.textContent = action === 'rollback' ? '确认回退' : '立即更新';
    confirmation = action && { action, token: state.token, version: action === 'rollback' ? state.rollback.version : state.release.latest };
    confirm.className = action === 'rollback' ? 'danger' : 'primary';
    dismiss.textContent = action === 'install' ? '稍后再说' : action === 'rollback' ? '取消' : active ? '后台继续' : '关闭';
  }

  function showOptions(action) {
    const { installation, release, rollback: backup, token } = state;
    const restoring = action === 'rollback';
    const target = restoring ? backup?.version : release?.latest;
    if (!target || (!restoring && state.checkError)) {
      describe(restoring ? '暂无可回退版本' : '未能检查更新', state.checkError || '请稍后重新检查。', { error: true });
      return;
    }
    const versions = 'v' + pageVersion.version + ' → v' + target;
    if (!restoring && release.status !== 'update') {
      describe(labels[release.status] || '版本信息', '本机 v' + pageVersion.version + ' · GitHub 正式版 v' + target, { release });
      return;
    }
    const details = restoring ? {} : { release, summary: release.notes };
    const title = restoring ? '回退到上一版本？' : labels.update;
    const allowed = restoring ? backup.canRollback : installation.canUpdate && release.installable;
    const reason = restoring ? backup.reason : installation.reason || release.reason;
    if (!allowed || !token || hasUnsavedSettings()) {
      const message = hasUnsavedSettings() ? '请先保存设置，再更新或回退。' : reason || '当前安装不支持自动切换，请手动更新。';
      describe(title, message, { ...details, versions });
      return;
    }
    const method = installation.kind === 'git' ? '将以 Git 快进方式更新。' : '';
    describe(title, (restoring ? '' : method) + '管理台将自动重启，保留现有设置和会话标题。', { ...details, versions, action });
  }

  function renderStatus(data) {
    state = data;
    const { installation, release, rollback: backup, health, progress, checkError } = data;
    const available = release?.status === 'update' && !checkError;
    const working = Object.hasOwn(phases, progress?.phase);
    header.textContent = working ? '查看进度' : available ? '发现 v' + release.latest + ' ↑' : '检查更新';
    header.classList.toggle('notice', available);
    check.textContent = working ? '查看进度' : '检查更新';
    check.disabled = false;
    rollback.hidden = working || !backup?.version;
    if (!rollback.hidden) rollback.textContent = '回退至 v' + backup.version;
    get('releaseResult').textContent = checkError || (release ? 'GitHub 正式版 v' + release.latest + ' · ' + labels[release.status] : '尚未检查 GitHub 正式版');
    const kind = { git: 'Git 工作区', zip: 'ZIP 安装', unknown: '安装来源未确认' }[installation.kind];
    get('updateHealth').textContent = [kind, '后台同步 · ' + health.background, 'MCP · ' + health.mcp].join('　');
    const notice = [...new Set([health.notice, !installation.canUpdate && installation.reason, !backup?.canRollback && backup?.reason].filter(Boolean))].join(' ');
    get('updateNotice').hidden = !notice;
    get('updateNotice').textContent = notice;
    const previous = progress?.phase === 'done' && progress.version !== pageVersion.version;
    get('updateHistory').hidden = !progress?.message;
    get('updateHistory').textContent = previous ? '上次操作 · ' + progress.message : progress?.message || '';
    get('updateHistory').classList.toggle('issue', progress?.phase === 'failed');
    if (progress?.phase === 'done' && progress.version === pageVersion.version) {
      try {
        if (sessionStorage.getItem('finishedUpdate') === progress.id) {
          sessionStorage.removeItem('finishedUpdate');
          toast([progress.message, health.notice].filter(Boolean).join(' '));
        }
      } catch {}
    }
  }

  function getStatus() {
    return api('/api/update/status', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
  }

  async function follow(data) {
    const { progress } = data;
    if (!progress?.id || (active && progress.id !== active)) return false;
    if (!active) {
      deadline = Date.now() + 180000;
      try {
        if (initiatedHere) sessionStorage.setItem('activeUpdate', progress.id);
        else initiatedHere = sessionStorage.getItem('activeUpdate') === progress.id;
      } catch {}
    }
    active = progress.id;
    if (Object.hasOwn(phases, progress.phase)) {
      renderStatus(data);
      describe(phases[progress.phase], progress.message, { percent: progress.percent ?? null });
      setTimeout(poll, 1000);
    } else {
      const done = progress.phase === 'done';
      if (done) {
        describe('正在核对运行版本', '管理台已连接，正在确认版本。', { percent: null });
        const { running } = await api('/api/version', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
        if (!progress.version || running?.version !== progress.version) return false;
      }
      active = null;
      renderStatus(data);
      const dirty = hasUnsavedSettings();
      const reload = done && initiatedHere && !dirty && pageVersion.version !== progress.version;
      if (initiatedHere) {
        try { sessionStorage.removeItem('activeUpdate'); } catch {}
      }
      initiatedHere = false;
      const message = done && !reload && pageVersion.version !== progress.version
        ? progress.message + (dirty ? ' 请保存更改后刷新页面。' : ' 请刷新页面。') : progress.message;
      describe(done ? '版本切换完成' : '未能完成切换', message, { error: !done });
      if (reload) {
        try { sessionStorage.setItem('finishedUpdate', progress.id); } catch {}
        location.reload();
      } else if (!dialog.open) toast(message);
    }
    return true;
  }

  async function poll() {
    if (!dialog.isConnected) return;
    if (Date.now() > deadline) {
      active = null;
      initiatedHere = false;
      const message = '暂时无法确认更新结果，请重新打开管理台核对版本。';
      describe('等待超时', message, { error: true });
      if (!dialog.open) toast(message);
      return;
    }
    try {
      const data = await getStatus();
      if (!dialog.isConnected || await follow(data)) return;
    } catch {
      if (!dialog.isConnected) return;
      describe('正在重新连接管理台', '服务重启后会自动核对版本。', { percent: null });
    }
    setTimeout(poll, 1500);
  }

  async function refreshUpdateStatus(allowAutomatic = false, action = '') {
    if (!dialog.isConnected || active || submitting) return;
    const current = ++revision;
    const valid = () => current === revision && dialog.isConnected;
    try {
      let data = await getStatus();
      if (!valid()) return;
      if (action === 'install' || (allowAutomatic && data.autoCheckUpdates && data.autoDue)) {
        if (!Object.hasOwn(phases, data.progress?.phase)) {
          data = await api('/api/update/check', { method: 'POST', body: { automatic: !action }, signal: AbortSignal.timeout(15000) });
          if (!valid()) return;
        }
      }
      if (Object.hasOwn(phases, data.progress?.phase)) return follow(data);
      renderStatus(data);
      if (action) showOptions(action);
    } catch (error) {
      if (!valid()) return;
      const message = error.name === 'TimeoutError' ? '检查超时，请稍后再试。' : error.message;
      get('releaseResult').textContent = message;
      if (action) describe('检查更新未完成', message, { error: true });
    }
  }

  function open(action) {
    if (!active && !submitting) {
      describe(action === 'install' ? '正在检查更新' : '正在检查备份', '请稍候…', { percent: null });
      refreshUpdateStatus(false, action);
    }
    dialog.showModal();
  }

  header.onclick = check.onclick = () => open('install');
  rollback.onclick = () => open('rollback');
  dismiss.onclick = () => dialog.close();
  window.addEventListener('beforeunload', event => {
    if ((active || submitting) && hasUnsavedSettings()) {
      event.preventDefault();
      event.returnValue = true;
    }
  });
  confirm.onclick = async () => {
    if (!confirmation || active || submitting || !dialog.open) return;
    const { action, version, token } = confirmation;
    if (hasUnsavedSettings()) return showOptions(action);
    ++revision;
    submitting = true;
    describe('正在准备切换版本', '请稍候…', { percent: null });
    try {
      const data = await api('/api/update/' + action, {
        method: 'POST', body: { token, version }, signal: AbortSignal.timeout(15000),
      });
      initiatedHere = true;
      if (!data.progress?.id) throw new Error('未收到操作编号，请在诊断页核对更新状态。');
      if (!await follow(data)) setTimeout(poll, 1500);
    } catch (error) {
      if (active) return setTimeout(poll, 1500);
      initiatedHere = false;
      describe('未能确认更新', error.message, { error: true });
      if (!dialog.open) toast(error.message);
    } finally { submitting = false; }
  };
  return { refreshUpdateStatus };
}
