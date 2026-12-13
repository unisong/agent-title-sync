import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  parseTitlePrefix,
  composeTitle,
  sanitizeCoreTitle,
  needsChineseRetitle,
  extractFallbackCoreTitle,
  heuristicInferFinalState,
} from '../src/title-utils.mjs';
import { buildConversationArc } from '../src/llm.mjs';
import { decompressZstdFrames, parseDshSessionFile, writeTitle as writeDshTitle } from '../src/adapters/dsh.mjs';
import { parseClaudeTranscript } from '../src/adapters/claude.mjs';
import { parseRollout as parseCodexRollout } from '../src/adapters/codex.mjs';
import { getHooksStatus, installHooks, uninstallHooks } from '../src/hooks-installer.mjs';
import { defaultConfig, SUPPORTED_AGENTS } from '../src/config.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

test('parseTitlePrefix & composeTitle handle emoji and bracket styles idempotently', () => {
  const cfgEmoji = { ...defaultConfig(), prefixStyle: 'emoji' };
  const cfgBracket = { ...defaultConfig(), prefixStyle: 'bracket', prefixes: undefined };

  assert.deepEqual(parseTitlePrefix('✅ 修复登录超时'), { status: 'done', coreTitle: '修复登录超时' });
  assert.deepEqual(parseTitlePrefix('⏳ ⏸️ 双重前缀测试'), { status: 'running', coreTitle: '双重前缀测试' });
  assert.deepEqual(parseTitlePrefix('[待确认] 确认部署方案'), { status: 'waiting', coreTitle: '确认部署方案' });

  assert.equal(composeTitle('running', '排查数据库连接池', cfgEmoji), '⏳ 排查数据库连接池');
  assert.equal(composeTitle('done', '排查数据库连接池', cfgBracket), '[已完成] 排查数据库连接池');
  assert.equal(composeTitle('none', '无前缀标题', cfgEmoji), '无前缀标题');
});

test('sanitizeCoreTitle counts visible characters without chopping tech names mid-word', () => {
  const mixed = '开发Magpie接入Pi-Desktop插件';
  const result = sanitizeCoreTitle(mixed, 22);
  assert.equal(result, mixed);

  const longTitle = '这是一个非常非常长的测试标题用于验证超过字数上限时的安全截断逻辑';
  const clipped = sanitizeCoreTitle(longTitle, 16);
  assert.equal(Array.from(clipped).length, 16);

  // Balanced 《...》 book titles must stay intact
  assert.equal(sanitizeCoreTitle('《恶龙替你带孩子》开篇创作', 22), '《恶龙替你带孩子》开篇创作');
  // Unmatched leading 《 or 》 must still be stripped cleanly
  assert.equal(sanitizeCoreTitle('》孤立右书名号测试', 22), '孤立右书名号测试');
  assert.equal(sanitizeCoreTitle('【整句外括号】', 22), '整句外括号');

  assert.equal(sanitizeCoreTitle('升级核心框架 Vue 3 与构建脚本优化', 12), '升级核心框架 Vue 3');
  assert.equal(sanitizeCoreTitle('升级核心框架 Vue 3 与构建脚本优化', 10), '升级核心框架 Vue');
  assert.equal(sanitizeCoreTitle('检查 👩‍💻 API 版本', 8), '检查 👩‍💻 API');
  assert.equal(sanitizeCoreTitle('查看固态硬盘健康度SMART指标异常排查', 11), '查看固态硬盘健康度');
});

test('needsChineseRetitle identifies English, raw paths, and clean Chinese titles accurately', () => {
  assert.equal(needsChineseRetitle('Optimizing AI Agent Conversation Titles'), true);
  assert.equal(needsChineseRetitle('# Files mentioned by the user: clip.txt'), true);
  assert.equal(needsChineseRetitle('rustic-island'), true);
  assert.equal(needsChineseRetitle('✅ 修复Next.js水合不匹配报错'), false);
  assert.equal(needsChineseRetitle('部署多Agent中文标题与状态同步'), false);
});

test('extractFallbackCoreTitle strips wrappers, URLs, and polite fillers', () => {
  const raw = '<system-reminder>ctx</system-reminder> 帮我看一下 https://example.com/a/b 登录超时报错问题。后面还有很多补充';
  const core = extractFallbackCoreTitle(raw, 16);
  assert.ok(core.includes('登录超时报错问题'));
  assert.ok(!core.includes('system-reminder'));
  assert.ok(!core.includes('https://'));
});

test('heuristicInferFinalState distinguishes done vs waiting vs error', () => {
  assert.equal(heuristicInferFinalState('已完成全部修改并通过测试。', 'stop'), 'done');
  assert.equal(heuristicInferFinalState('请问你希望优先选择方案 A 还是方案 B？', 'stop'), 'waiting');
  assert.equal(heuristicInferFinalState('任意输出', 'error'), 'error');
  assert.equal(heuristicInferFinalState('Interrupted by user', 'stop'), 'error');
});

test('DSH and Claude parsers extract assistant messages and filter task notifications accurately', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-parser-test-'));
  try {
    // DSH assistant/message stores blocks under data.message.content
    const dshFile = path.join(tmpDir, 'session.v4.jsonl.zstd');
    const dshLines = [
      JSON.stringify({ type: 'session', id: 's-dsh', cwd: 'E:/demo' }),
      JSON.stringify({ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我分析二进制文件' }] } }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 2,
        data: {
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'thinking...' },
              { type: 'text', text: '分析已完成，结果如下。' },
            ],
          },
        },
      }),
    ].join('\n') + '\n';
    fs.writeFileSync(dshFile, zlib.zstdCompressSync(Buffer.from(dshLines, 'utf8')));
    const dshParsed = parseDshSessionFile(dshFile);
    assert.deepEqual(dshParsed.userMessages, ['帮我分析二进制文件']);
    assert.equal(dshParsed.lastAssistant, '分析已完成，结果如下。');

    // Claude parser must skip <task-notification> entries
    const ccFile = path.join(tmpDir, 'cc.jsonl');
    const ccLines = [
      JSON.stringify({ type: 'user', sessionId: 's-cc', message: { content: '帮我优化小说工作流' } }),
      JSON.stringify({ type: 'user', sessionId: 's-cc', message: { content: '<task-notification><task-id>abc</task-id></task-notification>' } }),
      JSON.stringify({ type: 'assistant', sessionId: 's-cc', message: { content: [{ type: 'text', text: '已优化完毕。' }] } }),
    ].join('\n') + '\n';
    fs.writeFileSync(ccFile, ccLines, 'utf8');
    const ccParsed = parseClaudeTranscript(ccFile, { fullScan: true });
    assert.deepEqual(ccParsed.userMessages, ['帮我优化小说工作流']);
    assert.equal(ccParsed.lastAssistant, '已优化完毕。');

    // Codex multi-frame .zstd rollout must decompress all concatenated frames
    const codexZst = path.join(tmpDir, 'rollout-multi.jsonl.zstd');
    const f1 = zlib.zstdCompressSync(
      Buffer.from(JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '排查生产接口超时' } }) + '\n', 'utf8'),
    );
    const f2 = zlib.zstdCompressSync(
      Buffer.from(JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: '已完成连接池优化。' } }) + '\n', 'utf8'),
    );
    fs.writeFileSync(codexZst, Buffer.concat([f1, f2]));
    const codexParsed = parseCodexRollout(codexZst);
    assert.deepEqual(codexParsed.userMessages, ['排查生产接口超时']);
    assert.equal(codexParsed.lastAssistant, '已完成连接池优化。');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildConversationArc always preserves Turn 1 root goal alongside middle samples and latest turn', () => {
  const turns = [
    '第1轮：统一管理本地多Agent会话标题与状态',
    '第2轮：为什么不动已有钩子？',
    '第3轮：如何接入MCP与Web界面？',
    '第4轮：开始构建并挂载5个Agent',
    '第5轮：顺便问下Node版本需要升级吗？',
    '第6轮：不要只总结最后一轮',
  ];
  const arc = buildConversationArc(turns);
  assert.equal(arc.totalTurns, 6);
  assert.ok(arc.root.startsWith('第1轮'));
  assert.ok(arc.latest.startsWith('第6轮'));
  assert.equal(arc.middle.length, 4);
});

test('decompressZstdFrames round-trips concatenated multi-frame Zstd streams', () => {
  const frame1 = zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"s1"}\n', 'utf8'));
  const frame2 = zlib.zstdCompressSync(Buffer.from('{"type":"session/title","seq":1,"data":{"title":"✅ 测试标题"}}\n', 'utf8'));
  const combined = Buffer.concat([frame1, frame2]);
  const text = decompressZstdFrames(combined);
  const lines = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[1].data.title, '✅ 测试标题');
});

test('DSH enforces the automatic UTF-8 limit while preserving explicit edits and rollback', async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-dsh-'));
  const transcriptPath = path.join(directory, 'session.v4.jsonl.zstd');
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(transcriptPath, zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"dsh"}\n')));
  const bounded = '⏳ ' + '测'.repeat(25) + 'A';
  const original = bounded + 'B';
  assert.equal(Buffer.byteLength(bounded), 80);
  assert.ok((await writeDshTitle('dsh', bounded, { transcriptPath })).ok);
  assert.match((await writeDshTitle('dsh', original, { transcriptPath })).error, /80 字节/);
  assert.equal(parseDshSessionFile(transcriptPath).rawTitle, bounded);
  assert.ok((await writeDshTitle('dsh', original, { transcriptPath, manual: true })).ok);
  assert.equal(parseDshSessionFile(transcriptPath).rawTitle, original);
  const restore = { transcriptPath, restore: true, expectedTitle: original };
  assert.ok((await writeDshTitle('dsh', original + 'C', restore)).ok);
  assert.equal(parseDshSessionFile(transcriptPath).rawTitle, original + 'C');
  assert.ok((await writeDshTitle('dsh', original, restore)).titleChanged);
});

test('SVG assets exist, are strictly well-formed XML, and contain no script tags', () => {
  for (const name of ['hero-demo.svg', 'architecture.svg']) {
    const fp = path.join(REPO_ROOT, 'assets', name);
    assert.ok(fs.existsSync(fp), `Missing ${name}`);
    const content = fs.readFileSync(fp, 'utf8');
    assert.ok(content.trim().startsWith('<svg '), `${name} must start with <svg`);
    assert.ok(content.trim().endsWith('</svg>'), `${name} must end with </svg>`);
    assert.ok(!/<script[\s>]/i.test(content), `${name} must not contain <script>`);
    // Ensure no raw unescaped ampersands (must be &amp;, &lt;, &gt;, &quot;, &apos;, or &#...;)
    const badAmp = content.match(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/g);
    assert.equal(badAmp, null, `${name} contains unescaped '&' entities: ${JSON.stringify(badAmp)}`);
  }
});

test('surgical hooks installer installs & uninstalls across all 8 agents without disturbing pre-existing hooks', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-hooks-test-'));
  try {
    // Seed mock configs for all 8 agents containing pre-existing third-party hooks/settings
    fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'existing-third-party-hook' }] }],
        },
      }),
    );

    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.codex', 'hooks.json'),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'existing-codex-hook' }] }],
        },
      }),
    );

    fs.mkdirSync(path.join(tmpHome, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.gemini', 'config', 'hooks.json'),
      JSON.stringify({
        'existing-plugin': { enabled: true, Stop: [{ type: 'command', command: 'keep-me' }] },
      }),
    );
    fs.writeFileSync(
      path.join(tmpHome, '.gemini', 'settings.json'),
      JSON.stringify({ mcpServers: { demo: { command: 'echo' } } }),
    );

    fs.mkdirSync(path.join(tmpHome, '.config', 'opencode'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.cursor'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.cursor', 'hooks.json'),
      JSON.stringify({ version: 1, hooks: { stop: [{ command: 'existing-cursor-hook' }] } }),
    );

    fs.mkdirSync(path.join(tmpHome, '.dsh', 'profiles', 'desktop'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
      '- id: existing-plugin\n  name: demo\n',
    );

    fs.mkdirSync(path.join(tmpHome, '.workbuddy'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.workbuddy', 'settings.json'), JSON.stringify({ enabledPlugins: { a: true } }));

    const opts = { homeDir: tmpHome, runnerShim: '/mock/User Name/.agent-title-sync/run.mjs', skipBackup: true };

    // Install all 8 agents
    installHooks('all', opts);
    const afterInstall = getHooksStatus('all', opts);
    for (const ag of SUPPORTED_AGENTS) {
      assert.equal(afterInstall[ag].status, 'installed', `Expected ${ag} installed, got ${afterInstall[ag].status}`);
    }

    // Verify pre-existing hooks survived untouched and shim path with spaces is properly quoted
    const claudeAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'));
    assert.ok(JSON.stringify(claudeAfter.hooks.Stop).includes('existing-third-party-hook'));
    assert.ok(
      claudeAfter.hooks.Stop.some((g) => g.hooks?.some((h) => h.command?.includes('"/mock/User Name/.agent-title-sync/run.mjs"'))),
    );

    const codexPath = path.join(tmpHome, '.codex', 'hooks.json');
    const codexAfter = JSON.parse(fs.readFileSync(codexPath, 'utf8'));
    const stopCommand = codexAfter.hooks.Stop[1].hooks[0].command;
    if (process.platform === 'win32') {
      assert.match(stopCommand, /^& '.+' --no-warnings '\/mock\/User Name\/\.agent-title-sync\/run\.mjs' hook codex Stop$/);
      codexAfter.hooks.Stop[1].hooks[0].command = '"node.exe" --no-warnings "/mock/.agent-title-sync/run.mjs" hook codex Stop';
    }
    codexAfter.hooks.Stop.push({ hooks: [{ type: 'command', command: 'another-codex-hook' }] });
    fs.writeFileSync(codexPath, JSON.stringify(codexAfter));
    if (process.platform === 'win32') assert.equal(getHooksStatus('codex', opts).codex.status, 'error');
    installHooks('codex', opts);
    const repaired = JSON.parse(fs.readFileSync(codexPath, 'utf8'));
    assert.deepEqual(repaired.hooks.Stop.map(group => group.hooks[0].command), [
      'existing-codex-hook', stopCommand, 'another-codex-hook',
    ]);

    const agyAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'config', 'hooks.json'), 'utf8'));
    assert.ok(agyAfter['existing-plugin']);
    assert.ok(agyAfter['agent-title-sync']);

    const gemAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'settings.json'), 'utf8'));
    assert.deepEqual(gemAfter.mcpServers, { demo: { command: 'echo' } });

    const cursorAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.cursor', 'hooks.json'), 'utf8'));
    assert.ok(JSON.stringify(cursorAfter.hooks.stop).includes('existing-cursor-hook'));

    // Uninstall all 8 agents cleanly
    uninstallHooks('all', opts);
    const afterUninstall = getHooksStatus('all', opts);
    for (const ag of SUPPORTED_AGENTS) {
      assert.equal(afterUninstall[ag].status, 'not_installed', `Expected ${ag} not_installed, got ${afterUninstall[ag].status}`);
    }

    // Verify pre-existing hooks STILL intact after uninstall
    const claudeFinal = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'));
    assert.equal(claudeFinal.hooks.Stop.length, 1);
    assert.equal(claudeFinal.hooks.Stop[0].hooks[0].command, 'existing-third-party-hook');

    const dshFinal = fs.readFileSync(path.join(tmpHome, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8');
    assert.ok(dshFinal.includes('id: existing-plugin'));
    assert.ok(!dshFinal.includes('agent-title-sync'));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
