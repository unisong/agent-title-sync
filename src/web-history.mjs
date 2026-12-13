export const titleDialog = `
<dialog id="titleDialog" aria-labelledby="titleDialogHeading">
  <h2 id="titleDialogHeading"></h2>
  <div id="titleContext" class="note"></div>
  <div class="title-comparison">
    <div class="note" id="currentTitleLabel"></div>
    <div class="title-main" id="currentTitle"></div>
  </div>
  <div id="historyPanel">
    <div id="historyList" role="radiogroup" aria-label="选择要恢复的标题"></div>
    <button class="sm" id="historyMore" hidden>加载更早记录</button>
  </div>
  <div class="title-comparison" id="duplicateProposal" hidden>
    <div class="note">建议正文</div>
    <div class="title-main" id="suggestedTitle"></div>
  </div>
  <div id="titleFeedback" class="note" role="status"></div>
  <div class="toolbar">
    <label class="check" id="historyLockOption"><input type="checkbox" id="historyLock" checked>恢复后锁定正文</label>
    <button id="dismissTitleDialog">关闭</button>
    <button id="manualTitleChange" hidden>手动改名</button>
    <button id="confirmTitleChange" class="primary" disabled>确认恢复</button>
  </div>
</dialog>`;

export function mountTitleDialog({ get, esc, api, toast, reload, rename }) {
  const sources = { manual: '手动改名', external: '客户端改名', tool: '工具写入', automatic: '客户端自动命名',
    unknown: '来源未知', model: 'AI 摘要', fallback: '本地规则', lock: '调整名称保护', status: '更新状态',
    restyle: '标题重排', restore: '历史恢复', rollback: '批量撤销', duplicate: '区分同名', legacy: '旧版记录' };
  const dialog = get('titleDialog');
  const list = get('historyList');
  const more = get('historyMore');
  const feedback = get('titleFeedback');
  const confirm = get('confirmTitleChange');
  const dismiss = get('dismissTitleDialog');
  const manual = get('manualTitleChange');
  const lock = get('historyLock');
  let active;

  const protection = item => item.fullyLocked ? '完全锁定' : item.locked ? '锁定正文' : '未锁定';
  const report = (text, error = false) => {
    feedback.className = error ? 'issue' : 'note';
    feedback.textContent = text;
  };

  function versionRow(item, readOnly, coreTitle) {
    const timestamp = item.at ? new Date(item.at).toLocaleString('zh-CN', { hour12: false }) : '时间未知';
    const source = Object.hasOwn(sources, item.source) ? sources[item.source] : sources.unknown;
    const current = item.coreTitle === coreTitle;
    const enabled = !readOnly && !current && item.restorable;
    const meta = [timestamp, source, protection(item)];
    if (current) meta.push('与当前同名');
    else if (!item.restorable) meta.push('仅供查看');
    return `<label class="history-entry">
      <input type="radio" name="titleVersion" value="${esc(String(item.id))}" ${enabled ? '' : 'disabled'}>
      <span><span class="note">${esc(meta.join(' · '))}</span><span class="title-main">${esc(item.coreTitle || '（无标题）')}</span></span>
    </label>`;
  }

  async function loadVersions(state) {
    more.disabled = true;
    confirm.disabled = true;
    report('正在读取标题历史…');
    try {
      const data = await api('/api/history', { method: 'POST', body: { ...state.target, beforeId: state.beforeId }, signal: AbortSignal.timeout(15000) });
      if (state !== active || !dialog.open) return;
      if (state.beforeId && (state.expectedTitle !== data.currentTitle || state.eventId !== data.eventId || state.readOnly !== Boolean(data.offline || data.fullyLocked))) {
        more.hidden = true;
        list.replaceChildren();
        confirm.hidden = get('historyLockOption').hidden = true;
        return report('会话已变化，请关闭并重新打开历史。', true);
      }
      state.expectedTitle = data.currentTitle;
      state.eventId = data.eventId;
      const readOnly = Boolean(data.offline || data.fullyLocked);
      state.readOnly = readOnly;
      get('currentTitleLabel').textContent = '当前名称 · ' + protection(data);
      get('currentTitle').textContent = data.currentTitle || '（无标题）';
      const items = data.items.map(item => versionRow(item, readOnly, data.coreTitle));
      list.insertAdjacentHTML('beforeend', items.join(''));
      state.beforeId = data.items.at(-1)?.id;
      more.hidden = !data.hasMore || !state.beforeId;
      more.textContent = '加载更早记录';
      const selectable = Boolean(list.querySelector('input:enabled')) && !readOnly;
      confirm.hidden = get('historyLockOption').hidden = !selectable;
      confirm.disabled = !list.querySelector('input:checked:enabled');
      if (!list.children.length) return report('暂无标题历史。');
      if (data.offline) return report('客户端离线，重新连接后才能恢复。');
      if (data.fullyLocked) return report('会话已完全锁定，解除后才能恢复。');
      report(selectable ? '恢复所选正文，保留当前任务进度。' : '当前记录中没有可恢复的其他标题。');
    } catch (error) {
      if (state !== active || !dialog.open) return;
      more.hidden = false;
      more.textContent = '重试读取';
      report('读取历史失败，' + error.message, true);
    } finally {
      if (state === active) more.disabled = false;
    }
  }

  dismiss.onclick = () => dialog.close();
  dialog.oncancel = event => { if (dismiss.disabled) event.preventDefault(); };
  list.onchange = () => { confirm.disabled = more.disabled || !list.querySelector('input:checked:enabled'); };
  more.onclick = () => loadVersions(active);
  manual.onclick = () => dialog.close('rename');
  confirm.onclick = async () => {
    const { target, history, session, expectedTitle, eventId } = active;
    const selected = list.querySelector('input:checked:enabled');
    if (history && !selected) return;
    const change = history ? { id: selected.value.startsWith('legacy-') ? selected.value : Number(selected.value), lock: lock.checked }
      : { coreTitle: session.duplicateSuggestion, scope: get('fAgent').value };
    const path = history ? '/api/history/restore' : '/api/duplicates/apply';
    confirm.disabled = dismiss.disabled = manual.disabled = lock.disabled = more.disabled = true;
    list.inert = true;
    report('正在写入…');
    try {
      const result = await api(path, { method: 'POST', body: { ...target, expectedTitle, eventId, ...change }, signal: AbortSignal.timeout(30000) });
      if (!result.ok) throw new Error(result.error || '未能写入，请刷新后重试。');
      report('已写入，正在更新列表…');
      await reload();
      dialog.close();
      toast(history ? '已恢复标题' : '已采用同名建议');
    } catch (error) {
      report(error.name === 'TimeoutError' ? '写入超时，请刷新列表核对结果。' : error.message, true);
    } finally {
      confirm.disabled = dismiss.disabled = manual.disabled = lock.disabled = more.disabled = false;
      list.inert = false;
    }
  };

  return async function openTitleDialog(session, history) {
    const target = { agent: session.agent, sessionId: session.id, variant: session.variant };
    active = { session, history, target, expectedTitle: session.storedTitle ?? session.title, eventId: session.eventId };
    get('titleDialogHeading').textContent = history ? '标题历史' : '区分同名会话';
    get('titleContext').textContent = [session.agentLabel, session.cwd, session.id].filter(Boolean).join(' · ');
    get('currentTitleLabel').textContent = '当前名称 · ' + protection(session);
    get('currentTitle').textContent = session.title || '（无标题）';
    list.replaceChildren();
    more.hidden = true;
    lock.checked = true;
    get('historyPanel').hidden = !history;
    get('duplicateProposal').hidden = manual.hidden = history;
    get('suggestedTitle').textContent = session.duplicateSuggestion || '';
    get('historyLockOption').hidden = true;
    confirm.hidden = confirm.disabled = history;
    confirm.textContent = history ? '确认恢复' : '采用建议';
    dismiss.textContent = history ? '关闭' : '保留原名';
    report(history ? '' : '采用建议会锁定这条会话的正文，保留当前进度。');
    dialog.returnValue = '';
    dialog.showModal();
    if (history) loadVersions(active);
    await new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
    if (dialog.returnValue === 'rename') await rename(session.agent, session.id, session.coreTitle || session.title || '', session.variant);
  };
}
