import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseFrontmatter,
  expandTerms,
  scoreItem,
  route,
  buildCatalog,
} from '../lib/catalog.js';

test('parseFrontmatter 解析扁平字段与列表', () => {
  const fm = parseFrontmatter(`---
name: demo
display_name: "演示"
tags:
  - a
  - b
description_zh: 一句话说明
---
# body`);
  assert.equal(fm.name, 'demo');
  assert.equal(fm.display_name, '演示');
  assert.deepEqual(fm.tags, ['a', 'b']);
  assert.equal(fm.description_zh, '一句话说明');
});

test('parseFrontmatter 对坏输入不抛异常', () => {
  assert.deepEqual(parseFrontmatter('no frontmatter'), {});
  assert.deepEqual(parseFrontmatter('---\nunclosed: true'), {});
  assert.deepEqual(parseFrontmatter(null), {});
});

test('expandTerms 中文出 2-gram 且带英文意图扩展', () => {
  const terms = expandTerms('自动审批');
  assert.ok(terms.includes('自动'));
  assert.ok(terms.includes('审批'));
  assert.ok(terms.includes('approval'), '应扩展出英文召回词');
});

test('expandTerms 英文按词切分', () => {
  const terms = expandTerms('search files');
  assert.ok(terms.includes('search'));
  assert.ok(terms.includes('files'));
});

test('scoreItem 名称权重高于描述', () => {
  const byName = scoreItem({ id: 'search-x', title: 'search-x', desc: '', tags: [] }, ['search']);
  const byDesc = scoreItem({ id: 'x', title: 'x', desc: 'search', tags: [] }, ['search']);
  assert.ok(byName.score > byDesc.score);
  assert.equal(byName.score, 3);
  assert.equal(byDesc.score, 1);
});

test('scoreItem 同字段最多计两次命中', () => {
  const many = scoreItem({ id: 'a b c d', title: '', desc: '', tags: [] }, ['a', 'b', 'c', 'd']);
  assert.equal(many.score, 6, '名称 3 分 × 命中上限 2');
});

test('route 排序、限条、按 kind 过滤', () => {
  const catalog = {
    count: 3,
    items: [
      { id: 'search-a', kind: 'skill', title: 'search-a', desc: '', tags: [] },
      { id: 'x', kind: 'plugin', title: 'x', desc: 'search', tags: [] },
      { id: 'y', kind: 'mcp', title: 'y', desc: '', tags: [] },
    ],
  };
  const all = route('search', { catalog, limit: 5 });
  assert.equal(all.results.length, 2);
  assert.equal(all.results[0].id, 'search-a');

  const onlyPlugin = route('search', { catalog, kind: 'plugin' });
  assert.deepEqual(onlyPlugin.results.map((r) => r.id), ['x']);
});

test('显式专名胜过词典扩出的泛词', () => {
  const catalog = {
    items: [
      { id: 'generic-3d', kind: 'skill', title: 'blender model 3d', desc: '建模', tags: [] },
      { id: 'fusion-cad', kind: 'skill', title: 'cad-assistant', desc: '覆盖 AutoCAD, Fusion 360, SolidWorks', tags: [] },
    ],
  };
  const { results } = route('我想用 Fusion 360 建模', { catalog, limit: 5 });
  assert.equal(results[0].id, 'fusion-cad', '具体软件名应排在泛 3D 建模之前');
});

test('歧义专名 fusion 在「融合」语境不享专名加权', () => {
  const catalog = {
    items: [
      { id: 'photo-merge', kind: 'skill', title: 'photo-retouch', desc: '多图融合 multi-image fusion', tags: [] },
      { id: 'fusion-cad', kind: 'skill', title: 'cad-assistant', desc: 'Fusion 360 CAD', tags: [] },
    ],
  };
  const { results } = route('我想用 Fusion 360 建模', { catalog, limit: 5 });
  const merge = results.find((r) => r.id === 'photo-merge');
  assert.ok(!merge || merge.score < results[0].score / 2, '融合类技能不得借 Fusion 360 高分误召回');
});

test('混合检索：Fusion 360 与「360 搜索」按上下文分流，且结果确定', () => {
  const catalog = {
    items: [
      { id: 'multi-source-search', kind: 'skill', title: '多源搜索', desc: '并行查 Bing、搜狗、360、微信、GitHub 交叉验证', tags: [] },
      { id: 'cad-assistant', kind: 'skill', title: 'cad-assistant', desc: '覆盖 AutoCAD, Fusion 360, SolidWorks 的 3D 建模', tags: [] },
    ],
  };
  const a = route('我想让你帮我用 Fusion 360 建模', { catalog, limit: 5, hybrid: true });
  assert.equal(a.mode, 'hybrid');
  assert.equal(a.results[0].id, 'cad-assistant', '360 与 Fusion 同现时应属 CAD 专名');
  assert.ok(['Excellent', 'Good', 'Fair', 'Low'].includes(a.confidence));
  assert.ok(typeof a.results[0].bm25 === 'number' && typeof a.results[0].cosine === 'number');

  const b = route('用 360 搜索查资料', { catalog, limit: 5, hybrid: true });
  assert.equal(b.results[0].id, 'multi-source-search', '单独 360 搜索不应唤醒 CAD 技能');

  const again = route('我想让你帮我用 Fusion 360 建模', { catalog, limit: 5, hybrid: true });
  assert.deepEqual(again.results.map((r) => r.id), a.results.map((r) => r.id), '同输入必须同排序');
});

test('route 无命中返回空数组而不是抛错', () => {
  const { results } = route('完全无关的词', { catalog: { items: [] } });
  assert.deepEqual(results, []);
});

test('buildCatalog 采集技能、插件与 MCP 三类', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-router-'));
  const skillDir = path.join(tmp, 'skills', 'demo');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: demo-skill\ndisplay_name: 演示技能\ndescription_zh: 读写表格\ntags:\n  - sheet\n---\n# x\n',
  );

  const profileDir = path.join(tmp, 'profile');
  const modDir = path.join(profileDir, 'node_modules', 'dsh-foo');
  fs.mkdirSync(modDir, { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, 'package.json'),
    JSON.stringify({ name: 'p1', dependencies: { 'dsh-foo': '1.0.0' }, dsh: { profile: { bundles: [] } } }),
  );
  fs.writeFileSync(
    path.join(modDir, 'package.json'),
    JSON.stringify({ name: 'dsh-foo', description: 'auto approval reviewer', keywords: ['approval'] }),
  );

  const mcpFile = path.join(tmp, 'mcp.json');
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { 'srv-a': { command: 'node a.js' } } }));

  const catalog = buildCatalog({
    skillRoots: [path.join(tmp, 'skills')],
    profileDirs: [profileDir],
    mcpFiles: [mcpFile],
  });

  assert.equal(catalog.stats.skill, 1);
  assert.equal(catalog.stats.plugin, 1);
  assert.equal(catalog.stats.mcp, 1);
  assert.equal(catalog.count, 3);

  const hit = route('自动审批', { catalog, limit: 3 });
  assert.equal(hit.results[0].id, 'dsh-foo', '读包自带 description，中文查询才可能命中');

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('catalogSignature 不被技能内部可变目录扰动，但对技能增改敏感', async () => {
  const { catalogSignature } = await import('../lib/catalog.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sig-'));
  const skills = path.join(tmp, 'skills');
  const anchor = path.join(tmp, 'anchor.json');
  fs.mkdirSync(path.join(skills, 'alpha-skill', 'state', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(skills, 'alpha-skill', 'SKILL.md'), '---\nname: alpha\ndescription_zh: 演示\n---\n');
  fs.writeFileSync(anchor, '{"skillOverrides":{}}\n');
  const cfg = { skillRoots: [skills], profileDirs: [], mcpFiles: [], workbuddySettings: anchor };
  const sig0 = catalogSignature(cfg);

  // 模拟 hook 每轮在技能目录内写状态（锁文件、会话账本、日志）
  const lock = path.join(skills, 'alpha-skill', 'state', '.lock');
  fs.writeFileSync(lock, 'x');
  fs.unlinkSync(lock);
  fs.writeFileSync(path.join(skills, 'alpha-skill', 'state', 'sessions', 's1.json'), '{}');
  fs.writeFileSync(path.join(skills, 'alpha-skill', 'state', 'hook.log'), 'line\n');
  assert.equal(catalogSignature(cfg), sig0, '技能内部 state/ 写入不得令签名失效（否则每轮全量重建）');

  // SKILL.md 内容改动必须让缓存失效
  fs.appendFileSync(path.join(skills, 'alpha-skill', 'SKILL.md'), '补一行\n');
  const sig1 = catalogSignature(cfg);
  assert.notEqual(sig1, sig0, 'SKILL.md 改动必须让签名变化');

  // 新增 / 删除技能必须让缓存失效
  fs.mkdirSync(path.join(skills, 'beta-skill'), { recursive: true });
  fs.writeFileSync(path.join(skills, 'beta-skill', 'SKILL.md'), '---\nname: beta\n---\n');
  const sig2 = catalogSignature(cfg);
  assert.notEqual(sig2, sig1, '新增技能必须让签名变化');
  fs.rmSync(path.join(skills, 'alpha-skill'), { recursive: true, force: true });
  assert.notEqual(catalogSignature(cfg), sig2, '删除技能必须让签名变化');

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('buildCatalog 反映宿主的 MCP disabled 状态：关闭的条目 available=false', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-disabled-'));
  const mcpFile = path.join(tmp, 'mcp.json');
  const anchor = path.join(tmp, 'anchor.json');
  fs.writeFileSync(anchor, '{"skillOverrides":{}}\n');
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: {
    tuya: { command: 'npx', args: ['tuya'], disabled: true },
    everything: { command: 'npx', args: ['everything'] },
  } }));
  const catalog = buildCatalog({ skillRoots: [], profileDirs: [], mcpFiles: [mcpFile], workbuddySettings: anchor });
  const by = Object.fromEntries(catalog.items.filter((i) => i.kind === 'mcp').map((i) => [i.id, i]));
  assert.equal(by.tuya.disabled, true);
  assert.equal(by.tuya.available, false, '宿主连接器里关闭的 MCP 必须标为不可用');
  assert.equal(by.everything.disabled, false);
  assert.equal(by.everything.available, true);
  fs.rmSync(tmp, { recursive: true, force: true });
});
