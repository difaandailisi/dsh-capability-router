/**
 * catalog.js —— 能力目录的采集与评分。纯函数、零依赖、不触网。
 *
 * 设计约束（改这个文件前先读 AGENTS.md）：
 *   1. 只用 Node 内置模块。插件跑在宿主进程里，加依赖等于给每个用户加一份供应链风险。
 *   2. 只读。绝不写文件、不装包、不发网络请求。
 *   3. 返回结构固定 { id, kind, title, desc, tags, category, where, install? }，
 *      index.js 与测试都依赖这个形状。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const CORE_PACKAGE = /^@deepseek-ai\//;

/** 中文意图词 → 英文召回词。没有它，中文查询对英文描述等于零召回。
 *  加词的门槛：至少两个不同插件会用到它，否则会把噪音放大。 */
const INTENT_LEXICON = {
  审批: ['approval', 'approve', 'review'],
  同意: ['approval', 'approve'],
  自动: ['auto', 'automatic'],
  搜索: ['search', 'find', 'query'],
  查找: ['search', 'find', 'lookup'],
  通知: ['notify', 'notification', 'alert'],
  提醒: ['remind', 'alert', 'notify'],
  记忆: ['memory', 'memo', 'recall'],
  上下文: ['context', 'compact'],
  会话: ['session', 'conversation'],
  对话: ['chat', 'conversation'],
  截图: ['screenshot', 'capture'],
  图片: ['image', 'picture'],
  翻译: ['translate', 'translation'],
  浏览器: ['browser', 'playwright', 'puppeteer'],
  网页: ['web', 'page', 'http'],
  文件: ['file', 'filesystem', 'fs'],
  磁盘: ['disk', 'storage'],
  清理: ['clean', 'cleanup', 'purge'],
  备份: ['backup', 'snapshot'],
  回滚: ['rollback', 'restore', 'revert'],
  安装: ['install', 'package'],
  插件: ['plugin', 'bundle'],
  技能: ['skill'],
  安全: ['security', 'audit', 'vet'],
  文档: ['doc', 'document', 'docx'],
  表格: ['sheet', 'xlsx', 'excel'],
  演示: ['slide', 'pptx', 'presentation'],
  语音: ['voice', 'tts', 'speech'],
  视频: ['video', 'ffmpeg'],
  数据库: ['database', 'sql', 'db'],
  代码: ['code', 'source'],
  任务: ['task', 'job'],
  日程: ['schedule', 'calendar'],
  进度: ['progress', 'status'],
  主题: ['theme', 'skin'],
  界面: ['ui', 'interface'],
  侧栏: ['sidebar', 'panel'],
  提示词: ['prompt'],
  模型: ['model', 'llm'],
  兼容: ['compat', 'compatibility'],
  升级: ['upgrade', 'update', 'migrate'],
  监控: ['monitor', 'watch', 'observe'],
  // 以下为放宽召回的补充映射（保持与原有词条不冲突）
  下载: ['download', 'fetch', 'curl', 'aria2'],
  压缩: ['compress', 'zip', 'archive', 'gzip'],
  解压: ['unzip', 'extract'],
  剪辑: ['edit', 'cut', 'ffmpeg', 'video'],
  修图: ['retouch', 'photo', 'image', 'photoshop'],
  生图: ['image', 'generate', 'draw', 'picture'],
  建模: ['model', 'cad', 'blender', '3d'],
  打印: ['print', 'slice', 'stl', '3mf'],
  安卓: ['android', 'adb', 'apk'],
  蓝牙: ['bluetooth', 'ble', 'gatt'],
  浏览器: ['browser', 'playwright', 'puppeteer', 'cdp'],
  联网: ['web', 'http', 'network', 'search'],
  去重: ['dedup', 'duplicate'],
  整理: ['organize', 'sort', 'tidy'],
  统计: ['count', 'statistics', 'analyze', 'summary'],
  图表: ['chart', 'graph', 'plot', 'visualize'],
  加密: ['encrypt', 'decrypt', 'secret', 'token'],
  审计: ['audit', 'inspect', 'check', 'verify'],
  自动化: ['automation', 'workflow', 'hook', 'cron'],
  能力: ['capability', 'skill', 'plugin', 'mcp', 'tool'],
  发版: ['release', 'publish', 'tag', 'npm'],
  恢复: ['restore', 'recover', 'rollback'],
  导出: ['export', 'save', 'output'],
  导入: ['import', 'load', 'input'],
};

/** 英文召回词 → 中文意图词，用于英文查询命中中文描述（反向扩词）。 */
const REVERSE_LEXICON = (() => {
  const map = new Map();
  for (const [cn, ens] of Object.entries(INTENT_LEXICON)) {
    for (const en of ens) {
      if (!map.has(en)) map.set(en, new Set());
      map.get(en).add(cn);
    }
  }
  return map;
})();

export const FIELD_WEIGHTS = { name: 3, tags: 2, category: 2, description: 1 };

/** 用户原话中显式出现的专有软件 / 文件格式 / 协议名，享有强权重。
 *  只认「显式说出」：由词典扩出来的 blender/model 等泛词不会借势压过专名。 */
const SPECIFIC_TERMS = new Set([
  'fusion', 'fusio', '360', 'stl', 'iges', 'dwg', '3mf', 'obj',
  'solidworks', 'freecad', 'autocad', 'sketchup', 'playwright',
  'puppeteer', 'ffmpeg', 'adb', 'apk', 'ble', 'gatt',
  'docx', 'xlsx', 'pptx',
]);

/** 高频泛词：出现范围太广，降权，避免「建模→3d/model」「文件→file/fs」霸榜。 */
const GENERIC_TERMS = new Set([
  '建模', 'model', '3d', 'cad', '文件', 'file', 'filesystem', 'fs',
  'load', 'import', '导入', '使用', 'use', 'search', 'find',
  'auto', '自动', 'task', '任务', 'code', '代码', 'skill', '技能',
]);

/** 歧义专名：alone 常表示普通词义（fusion=融合），目标文本必须同时含 360/autodesk 才按专名计分。 */
const AMBIGUOUS_SPECIFIC = new Set(['fusion', 'fusio']);

/** 上下文专名：360 既是 Fusion 360 也是「360 搜索」品牌，
 *  仅当查询同时提到 CAD/建模软件或格式时才按专名加权，避免多源搜索类技能误霸榜。 */
const CONTEXT_AMBIGUOUS_SPECIFIC = new Set(['360']);
const CONTEXT_FOR_360 = /fusion|autodesk|cad|stl|iges|dwg|建模/;

const SPECIFIC_WEIGHT = 2.5;
const GENERIC_WEIGHT = 0.7;
const EXPANSION_WEIGHT = 0.35;

function safe(fn, fallback) {
  try { return fn(); } catch { return fallback; }
}

function readJson(file) {
  return safe(() => JSON.parse(fs.readFileSync(file, 'utf8')), null);
}

function listDir(dir) {
  return safe(() => fs.readdirSync(dir, { withFileTypes: true }), []);
}

function exists(file) {
  return safe(() => fs.existsSync(file), false);
}

/** 只解析技能 frontmatter 的扁平行：key: value 与 key: 换行 - item。
 *  不做完整 YAML —— 为了不起一个依赖，也为了坏掉的 frontmatter 不炸整个目录。 */
export function parseFrontmatter(text) {
  if (typeof text !== 'string' || !text.startsWith('---')) return {};
  const end = text.indexOf('\n---', 3);
  if (end === -1) return {};
  const out = {};
  let listKey = null;
  for (const line of text.slice(3, end).split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (kv) {
      const key = kv[1];
      const val = kv[2].trim();
      if (val === '') { out[key] = []; listKey = key; continue; }
      listKey = null;
      out[key] = val.replace(/^['"]|['"]$/g, '').trim();
      continue;
    }
    const li = line.match(/^\s*-\s+(.*)$/);
    if (li && listKey) out[listKey].push(li[1].replace(/^['"]|['"]$/g, '').trim());
  }
  return out;
}

/** 递归找名为 skills 的目录，用于覆盖插件缓存里挂着的那批技能。 */
function findSkillRoots(root, depth = 0, out = []) {
  if (depth > 5) return out;
  for (const entry of listDir(root)) {
    if (!entry.isDirectory()) continue;
    const full = path.join(root, entry.name);
    if (entry.name === 'skills') { out.push(full); continue; }
    findSkillRoots(full, depth + 1, out);
  }
  return out;
}

export function collectSkills(roots) {
  const items = [];
  const seen = new Set();
  for (const root of roots) {
    for (const entry of listDir(root)) {
      if (!entry.isDirectory()) continue;
      const file = path.join(root, entry.name, 'SKILL.md');
      if (!exists(file)) continue;
      const fm = parseFrontmatter(safe(() => fs.readFileSync(file, 'utf8'), ''));
      const id = fm.name || entry.name;
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        id,
        kind: 'skill',
        title: fm.display_name || fm.display_name_en || fm.name || entry.name,
        desc: [fm.description_zh, fm.description_en].filter(Boolean).join(' '),
        tags: Array.isArray(fm.tags) ? fm.tags : [],
        category: fm.category || '',
        where: file,
        overrideKey: entry.name,
      });
    }
  }
  return items;
}

export function collectPlugins(profileDirs) {
  const items = [];
  for (const profileDir of profileDirs) {
    const pkgPath = path.join(profileDir, 'package.json');
    const pkg = readJson(pkgPath);
    if (!pkg) continue;
    const profile = pkg.name || path.basename(profileDir);
    const modules = path.join(profileDir, 'node_modules');
    const seen = new Set();

    for (const [name, version] of Object.entries(pkg.dependencies || {})) {
      if (CORE_PACKAGE.test(name)) continue;
      seen.add(name);
      const meta = readJson(path.join(modules, name, 'package.json')) || {};
      items.push({
        id: name,
        kind: 'plugin',
        title: name,
        desc: meta.description || `已安装在 ${profile} profile（版本 ${version}）`,
        tags: Array.isArray(meta.keywords) ? meta.keywords : [],
        category: 'installed',
        where: pkgPath,
        install: null,
        meta: { profile, version },
      });
    }

    for (const name of pkg.dsh?.profile?.bundles || []) {
      if (CORE_PACKAGE.test(name) || seen.has(name)) continue;
      seen.add(name);
      const meta = readJson(path.join(modules, name, 'package.json')) || {};
      items.push({
        id: name,
        kind: 'plugin',
        title: name,
        desc: meta.description || `${profile} profile 的 bundle 层（启动时装配）`,
        tags: Array.isArray(meta.keywords) ? meta.keywords : [],
        category: 'bundle',
        where: pkgPath,
        install: null,
        meta: { profile, version: 'bundle' },
      });
    }
  }
  return items;
}

export function collectMcp(mcpFiles) {
  const items = [];
  const seen = new Set();
  const push = (name, desc, tags, where, extra = {}) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    items.push({ id: name, kind: 'mcp', title: name, desc: desc || 'MCP 服务器', tags: tags || [], category: 'mcp', where, install: null, ...extra });
  };

  for (const file of mcpFiles) {
    const json = readJson(file);
    if (!json) continue;
    const servers = json.mcpServers || json.servers;
    if (!servers) continue;
    const rows = Array.isArray(servers)
      ? servers.map((s) => [s?.name, s])
      : Object.entries(servers);
    for (const [name, cfg] of rows) {
      const desc = typeof cfg === 'object' && cfg ? (cfg.description || cfg.command || cfg.url) : String(cfg || '');
      // 宿主连接器界面的关闭动作会写 disabled: true；目录必须如实反映，不能把已关闭的 MCP 当成可用。
      push(name, desc, [], file, { disabled: !!(cfg && typeof cfg === 'object' && cfg.disabled === true) });
    }
  }

  const known = readJson(path.join(path.dirname(mcpFiles[0] || ''), 'tool-management', 'mcp-known-tools.json'));
  if (known) {
    const rows = Array.isArray(known) ? known : Object.entries(known).map(([k, v]) => ({ name: k, ...(v || {}) }));
    for (const row of rows) {
      const name = row.name || row.server || row.id;
      const tools = Array.isArray(row.tools)
        ? row.tools.map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean)
        : [];
      push(name, tools.length ? `已知工具：${tools.slice(0, 8).join(', ')}` : 'MCP 服务器（工具清单未知）', tools.slice(0, 12), 'mcp-known-tools.json');
    }
  }
  return items;
}

/** 查询 → 词元。
 *  中文出 2/3-gram（子串匹配够用且可解释），英文出词 + 长词前缀；
 *  再挂意图词典的**双向**扩展词，让英文需求也能召回中文描述、反之亦然。 */
export function expandTerms(query) {
  const q = String(query || '').toLowerCase();
  const set = new Set();
  for (const word of q.split(/[^a-z0-9_\u4e00-\u9fa5-]+/).filter(Boolean)) {
    if (CJK_TEST(word)) {
      if (word.length <= 3) set.add(word);
      for (let i = 0; i + 2 <= word.length; i += 1) set.add(word.slice(i, i + 2));
      for (let i = 0; i + 3 <= word.length; i += 1) set.add(word.slice(i, i + 3));
      for (const [cn, ens] of Object.entries(INTENT_LEXICON)) {
        if (word.includes(cn)) ens.forEach((e) => set.add(e));
      }
    } else if (word.length >= 2) {
      set.add(word);
      if (word.length >= 6) set.add(word.slice(0, 5));
      for (const cn of REVERSE_LEXICON.get(word) || []) set.add(cn);
    }
  }
  return [...set];
}

function CJK_TEST(s) {
  return /[\u4e00-\u9fa5]/.test(s);
}

/** 与 expandTerms 同词元，但附上「专一度权重」：
 *  显式专名 > 普通显式词 > 高频泛词 > 词典扩词。 */
export function expandTermWeights(query) {
  const q = String(query || '').toLowerCase();
  const explicit = new Set();
  for (const word of q.split(/[^a-z0-9_\u4e00-\u9fa5-]+/).filter(Boolean)) {
    if (CJK_TEST(word)) {
      if (word.length <= 3) explicit.add(word);
      for (let i = 0; i + 2 <= word.length; i += 1) explicit.add(word.slice(i, i + 2));
      for (let i = 0; i + 3 <= word.length; i += 1) explicit.add(word.slice(i, i + 3));
    } else if (word.length >= 2) {
      explicit.add(word);
      if (word.length >= 6) explicit.add(word.slice(0, 5));
    }
  }
  const weights = new Map();
  const add = (t, w) => { if (!weights.has(t) || weights.get(t) < w) weights.set(t, w); };
  for (const t of explicit) {
    const ambiguousByContext = CONTEXT_AMBIGUOUS_SPECIFIC.has(t)
      && !(t === '360' && CONTEXT_FOR_360.test(q));
    const w = SPECIFIC_TERMS.has(t) && !ambiguousByContext
      ? SPECIFIC_WEIGHT
      : (GENERIC_TERMS.has(t) ? GENERIC_WEIGHT : 1);
    add(t, w);
  }
  for (const t of expandTerms(q)) if (!weights.has(t)) add(t, EXPANSION_WEIGHT);
  // STEP 在 CAD 上下文里才是格式专名，单独出现时按「步骤」泛词处理
  if (explicit.has('step') && /fusion|cad|stl|iges|dwg|建模/.test(q)) add('step', SPECIFIC_WEIGHT);
  return weights;
}

/** 打分：命中字段 × 权重；泛词受同字段 2 次封顶，显式专名按专名额外累加。
 *  不传 weights 时保持原始等权行为（向后兼容）。 */
export function scoreItem(item, terms, { weights = null, specific = SPECIFIC_TERMS } = {}) {
  const fields = [
    ['名称', `${item.id} ${item.title}`.toLowerCase(), FIELD_WEIGHTS.name],
    ['标签', (item.tags || []).join(' ').toLowerCase(), FIELD_WEIGHTS.tags],
    ['分类', String(item.category || '').toLowerCase(), FIELD_WEIGHTS.category],
    ['描述', String(item.desc || '').toLowerCase(), FIELD_WEIGHTS.description],
  ];
  const w = (t) => weights?.get(t) ?? 1;
  let total = 0;
  const reasons = [];
  for (const [label, text, weight] of fields) {
    if (!text) continue;
    const hits = terms.filter((t) => text.includes(t));
    if (!hits.length) continue;
    const isSpecific = (t) => specific.has(t) && w(t) > 1
      && !(AMBIGUOUS_SPECIFIC.has(t) && !/360|autodesk/.test(text));
    const specificSum = hits.filter(isSpecific).reduce((a, t) => a + w(t), 0);
    const genericSum = hits.filter((t) => !isSpecific(t)).reduce((a, t) => a + w(t), 0);
    const gain = Math.round(weight * (Math.min(genericSum, 2) + Math.min(specificSum, 7.5)) * 10) / 10;
    total += gain;
    reasons.push(`${label}命中「${hits.slice(0, 3).join('、')}」+${gain}`);
  }
  return { score: Math.round(total * 10) / 10, reasons };
}

/* ── 混合评分层 ─────────────────────────────────────────────────────────
 * 吸收两个真实开源实现的可复现部分，保持纯函数 / 零依赖 / 不触网：
 *   - gravion-ux/agent-skills：确定性 BM25（字段权重 + IDF + 长度归一 + tie-break）
 *   - mcp-tool-shop-org/tool-compass：Hybrid Search + exact-name boost + RRF 融合
 *   - zhuang-HE/skill-semantic-router：零依赖 TF-IDF 向量余弦 + 置信度门控
 * 专一度分层（SPECIFIC/GENERIC/EXPANSION）仍是本项目的自研部分，叠加在 BM25 之上。
 */

export const BM25_PARAMS = { k1: 1.5, b: 0.75, rrfK: 60 };

/** BM25 分词：英文保留连字符复合词整体并拆出各部分；中文出 2/3-gram。 */
export function tokenizeDocument(text) {
  const s = String(text || '').toLowerCase();
  const out = [];
  for (const word of s.split(/[^a-z0-9_\u4e00-\u9fa5-]+/).filter(Boolean)) {
    if (CJK_TEST(word)) {
      if (word.length <= 3) out.push(word);
      for (let i = 0; i + 2 <= word.length; i += 1) out.push(word.slice(i, i + 2));
      for (let i = 0; i + 3 <= word.length; i += 1) out.push(word.slice(i, i + 3));
    } else if (word.includes('-')) {
      out.push(word);
      for (const part of word.split('-')) if (part.length >= 2) out.push(part);
    } else if (word.length >= 2) {
      out.push(word);
    }
  }
  return out;
}

function docFields(item) {
  return [
    ['name', `${item.id} ${item.title || ''}`, FIELD_WEIGHTS.name],
    ['tags', (item.tags || []).join(' '), FIELD_WEIGHTS.tags],
    ['category', String(item.category || ''), FIELD_WEIGHTS.category],
    ['description', String(item.desc || ''), FIELD_WEIGHTS.description],
  ];
}

/** 建 BM25 / TF-IDF 共享索引：N、df、idf、avgLen、每篇加权词频与全文。 */
export function buildScoreIndex(items) {
  const docs = new Map();
  const df = new Map();
  let totalLen = 0;
  for (const item of items) {
    const tf = new Map();
    for (const [, text, weight] of docFields(item)) {
      for (const t of tokenizeDocument(text)) tf.set(t, (tf.get(t) || 0) + weight);
    }
    const len = [...tf.values()].reduce((a, b) => a + b, 0);
    totalLen += len;
    docs.set(item.id, { tf, len, text: `${item.id} ${item.title || ''} ${(item.tags || []).join(' ')} ${item.desc || ''}`.toLowerCase() });
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  }
  const N = items.length || 1;
  const avgLen = totalLen / N || 1;
  const idf = (t) => Math.log(1 + (N - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5));
  return { N, avgLen, df, idf, docs };
}

/** BM25 专名增强打分：idf × TF 饱和 × 长度归一 × 专一度权重。 */
export function bm25ScoreItem(item, weights, index, { specific = SPECIFIC_TERMS } = {}) {
  const doc = index.docs.get(item.id);
  if (!doc) return { score: 0, reasons: [] };
  const { k1, b } = BM25_PARAMS;
  let total = 0;
  const reasons = [];
  for (const [t, qw] of weights.entries()) {
    const tf = doc.tf.get(t);
    if (!tf) continue;
    const isSpecific = specific.has(t) && qw > 1
      && !(AMBIGUOUS_SPECIFIC.has(t) && !/360|autodesk/.test(doc.text))
      && !(t === '360' && !CONTEXT_FOR_360.test(doc.text));
    const termWeight = isSpecific ? qw : Math.min(qw, 1);
    const gain = index.idf(t) * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * doc.len / index.avgLen)) * termWeight;
    total += gain;
    if (isSpecific) reasons.push(`专名「${t}」BM25 +${Math.round(gain * 100) / 100}`);
  }
  return { score: Math.round(total * 1000) / 1000, reasons };
}

/** 零依赖 TF-IDF 向量余弦：文档向量与查询向量都 L2 归一化。 */
export function vectorScoreItem(item, weights, index, { specific = SPECIFIC_TERMS } = {}) {
  const doc = index.docs.get(item.id);
  if (!doc || !doc.tf.size) return 0;
  let dot = 0;
  let qNorm = 0;
  let dNorm = 0;
  for (const [t, qw] of weights.entries()) {
    const idfv = index.idf(t);
    const qv = qw * idfv;
    qNorm += qv * qv;
    const tf = doc.tf.get(t) || 0;
    if (!tf) continue;
    const isSpecific = specific.has(t)
      && !(AMBIGUOUS_SPECIFIC.has(t) && !/360|autodesk/.test(doc.text))
      && !(t === '360' && !CONTEXT_FOR_360.test(doc.text));
    const dv = tf * idfv * (isSpecific ? 1.5 : 1);
    dNorm += dv * dv;
    dot += qv * dv;
  }
  if (!qNorm || !dNorm) return 0;
  return Math.round((dot / Math.sqrt(qNorm * dNorm)) * 1000) / 1000;
}

/** Reciprocal Rank Fusion：融合多路排名，淡淡的分数即可，关键在名次共识。 */
export function rrfFuse(rankLists, { k = BM25_PARAMS.rrfK, weights = null } = {}) {
  const acc = new Map();
  rankLists.forEach((list, ch) => {
    const w = Array.isArray(weights) ? (weights[ch] ?? 1) : 1;
    list.forEach((id, idx) => {
      acc.set(id, (acc.get(id) || 0) + w / (k + idx + 1));
    });
  });
  return acc;
}

function confidenceLabel(top, second) {
  if (!top || top <= 0) return 'Low';
  if (top >= 8 && top > second * 1.4) return 'Excellent';
  if (top >= 5 && top > second * 1.15) return 'Good';
  if (top >= 3) return 'Fair';
  return 'Low';
}

/** 混合检索：BM25 词法 + TF-IDF 向量余弦 + 可选外部语义通道 → RRF 融合。
 *  semanticScores 为 Map<id, number>，由宿主在具备 embedding 能力时注入。
 *  返回的 score 保持与旧版 scoreItem 同量纲，兼容既有 4/5 分门槛。 */
export function hybridRoute(need, options = {}) {
  const { catalog, limit = 5, kind, semanticScores = null, exactBoost = 0.03 } = options;
  const weights = expandTermWeights(need);
  const terms = [...weights.keys()];
  const pool = (catalog.items || []).filter((item) => !kind || item.kind === kind);
  const index = buildScoreIndex(pool);
  const lexical = pool.map((item) => ({ item, ...bm25ScoreItem(item, weights, index) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || String(a.item.id).localeCompare(String(b.item.id)));
  const vector = pool.map((item) => ({ item, cos: vectorScoreItem(item, weights, index) }))
    .filter((r) => r.cos > 0)
    .sort((a, b) => b.cos - a.cos || String(a.item.id).localeCompare(String(b.item.id)));

  const rankLists = [lexical.map((r) => r.item.id), vector.map((r) => r.item.id)];
  if (semanticScores instanceof Map && semanticScores.size) {
    rankLists.push([...semanticScores.entries()]
      .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
      .map(([id]) => id));
  }
  // 词法通道（含专名强证据）权重 2，向量通道权重 1：向量辅助重排，不推翻显式专名
  const fused = rrfFuse(rankLists, { weights: [2, 1, 1] });
  const lexMap = new Map(lexical.map((r) => [r.item.id, r]));
  const vecMap = new Map(vector.map((r) => [r.item.id, r.cos]));
  const explicit = new Set([...weights.entries()].filter(([, w]) => w >= 1).map(([t]) => t));

  let results = pool.map((item) => {
    const lex = lexMap.get(item.id);
    const cos = vecMap.get(item.id) || 0;
    const bm25 = lex?.score || 0;
    const title = String(item.title || '').toLowerCase();
    const exact = explicit.has(String(item.id).toLowerCase()) || explicit.has(title) ? exactBoost : 0;
    const rrf = Math.round(((fused.get(item.id) || 0) + exact) * 1e6) / 1e6;
    // score 与旧门槛兼容：BM25 为主，向量高分可补位，专名精确命中给小幅加权
    const score = Math.round((Math.max(bm25, cos * 8) + exact * 100) * 10) / 10;
    return {
      ...item,
      score,
      rrf,
      bm25,
      cosine: cos,
      confidence: confidenceLabel(score, 0),
      reasons: exact ? [`精确名称命中 +${exact}`, ...(lex?.reasons || [])] : (lex?.reasons || [`向量相似 ${Math.round(cos * 100)}%`]),
    };
  }).filter((r) => r.score > 0);

  // 先按 RRF 共识排，再用 score / id 做确定性 tie-break（6 位小数去浮点噪声）
  results.sort((a, b) => b.rrf - a.rrf || b.score - a.score || String(a.id).localeCompare(String(b.id)));
  const scores = results.map((r) => r.score).sort((a, b) => b - a);
  const top = scores[0] || 0;
  const second = scores[1] || 0;
  const confidence = confidenceLabel(top, second);
  for (const r of results) r.confidence = r.score >= top ? confidence : confidenceLabel(r.score, 0);
  return {
    terms,
    mode: 'hybrid',
    confidence,
    channels: { lexical: lexical.length, vector: vector.length, semantic: semanticScores instanceof Map ? semanticScores.size : 0 },
    results: results.slice(0, Math.max(1, Math.min(60, limit))),
  };
}

/** 字符 2-gram Jaccard 相似度，用于「精确词元全落空」时的宽松兜底。 */
function bigrams(text) {
  const t = String(text || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
  const out = new Set();
  for (let i = 0; i + 2 <= t.length; i += 1) out.add(t.slice(i, i + 2));
  return out;
}

function similarity(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  return inter / Math.min(A.size, B.size);
}

/** 采集结果 + 评分 + 取前 k。返回纯数据，格式化交给调用方。
 *  先精确词元打分；全落空时才启用模糊兜底，避免污染正常查询。 */
export function route(need, options = {}) {
  if (options.hybrid) return hybridRoute(need, options);
  const { catalog, limit = 5, kind } = options;
  const weights = expandTermWeights(need);
  const terms = [...weights.keys()];
  const pool = (catalog.items || []).filter((item) => !kind || item.kind === kind);
  let results = pool
    .map((item) => ({ ...item, ...scoreItem(item, terms, { weights }) }))
    .filter((item) => item.score > 0);
  let mode = 'exact';
  if (!results.length && String(need || '').trim()) {
    mode = 'fuzzy';
    results = pool
      .map((item) => {
        const sim = Math.max(
          similarity(need, `${item.title || ''} ${(item.tags || []).join(' ')} ${item.category || ''}`),
          similarity(need, item.desc || ''),
        );
        return {
          ...item,
          score: sim >= 0.35 ? Math.round(sim * 3) : 0,
          reasons: sim >= 0.35 ? [`模糊相似 ${Math.round(sim * 100)}%`] : [],
        };
      })
      .filter((item) => item.score > 0);
  }
  results.sort((a, b) => b.score - a.score);
  return { terms, mode, results: results.slice(0, Math.max(1, Math.min(60, limit))) };
}

export function resolveRoots(config = {}) {
  const home = os.homedir();
  const expand = (p) => (typeof p === 'string' && p.startsWith('~') ? path.join(home, p.slice(1)) : p);
  const dshHome = process.env.DSH_HOME || path.join(home, '.dsh');
  const profilesDir = path.join(dshHome, 'profiles');
  const extra = (config.extraSkillRoots || []).map(expand).filter(Boolean);
  // 懒解析：调用方已给出名单（如 hook 的根清单缓存）时不再爬目录树。
  // 插件缓存等根目录树可达 ~1800 个目录，每轮重爬会随磁盘/杀软抖动吃满 hook 时间预算。
  const skillRoots = config.skillRoots || [
    path.join(dshHome, 'skills'),
    path.join(home, '.agents', 'skills'),
    ...findSkillRoots(path.join(dshHome, 'plugins')),
    ...extra.flatMap((root) => [root, ...findSkillRoots(root)]),
  ];
  const profileDirs = config.profileDirs || listDir(profilesDir)
    .filter((d) => d.isDirectory())
    .map((d) => path.join(profilesDir, d.name));
  const mcpFiles = config.mcpFiles || [
    path.join(dshHome, 'mcp.json'),
    path.join(home, '.workbuddy', 'mcp.json'),
  ];
  return {
    dshHome,
    skillRoots,
    profileDirs,
    mcpFiles,
  };
}

/** 稳定签名：只覆盖「目录到底读了什么」，供 CLI 自动重建缓存。
 *
 *  白名单原则（刻意不递归进技能目录内部）：
 *   - 技能：目录名 + `SKILL.md` 的 mtime/size（collectSkills 只读这一个文件）；
 *   - 插件：`package.json` 与其依赖包的 `package.json`（collectPlugins 只读这些）；
 *   - MCP / 设置锚点：文件本身 mtime。
 *  原因：技能自带的可变子目录（`state/`、日志、`node_modules/`、`.git/`）每轮都会被改写，
 *  旧实现的无差别两层递归会把它们算进签名，导致签名每轮自失效 → 每轮全量重建 300KB 目录
 *  （实测 ~2s，叠加签名遍历 ~1.2s），冷启动直接撞宿主 hook 超时。
 *  另外只 stat 需要的文件，签名成本从 ~2200 次 stat 降到 ~1 次/技能。 */
export function catalogSignature(config = {}) {
  const roots = resolveRoots(config);
  const parts = [];
  for (const root of roots.skillRoots) {
    for (const e of listDir(root)) {
      if (!e.isDirectory()) continue;
      const skillMd = path.join(root, e.name, 'SKILL.md');
      const st = safe(() => fs.statSync(skillMd), null);
      if (!st) continue;
      parts.push(`s:${e.name}:${st.mtimeMs}:${st.size}`);
    }
  }
  for (const dir of roots.profileDirs) {
    const pkgPath = path.join(dir, 'package.json');
    const pkg = readJson(pkgPath);
    const pst = safe(() => fs.statSync(pkgPath), null);
    parts.push(`p:${pkgPath}:${pst ? `${pst.mtimeMs}:${pst.size}` : 0}`);
    if (!pkg) continue;
    const names = [...Object.keys(pkg.dependencies || {}), ...(pkg.dsh?.profile?.bundles || [])];
    for (const name of names) {
      const meta = path.join(dir, 'node_modules', name, 'package.json');
      const st = safe(() => fs.statSync(meta), null);
      parts.push(`p:${meta}:${st ? `${st.mtimeMs}:${st.size}` : 0}`);
    }
  }
  for (const f of roots.mcpFiles) {
    const st = safe(() => fs.statSync(f), null);
    parts.push(`m:${f}:${st ? st.mtimeMs : 0}`);
  }
  const settings = config.workbuddySettings || path.join(os.homedir(), '.workbuddy', 'settings.json');
  const st = safe(() => fs.statSync(settings), null);
  parts.push(`w:${settings}:${st ? st.mtimeMs : 0}`);
  parts.sort();   // 与 readdir 返回顺序解耦，避免不同文件系统/顺序抖动造成假失效
  let h = 2166136261;
  for (const part of parts) {
    for (let i = 0; i < part.length; i += 1) {
      h ^= part.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    h ^= 44;
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export function buildCatalog(config = {}) {
  const roots = resolveRoots(config);
  const skills = config.sources?.skills === false ? [] : collectSkills(roots.skillRoots);
  const plugins = config.sources?.plugins === false ? [] : collectPlugins(roots.profileDirs);
  const mcp = config.sources?.mcp === false ? [] : collectMcp(roots.mcpFiles);
  const settingsFile = config.workbuddySettings || path.join(os.homedir(), '.workbuddy', 'settings.json');
  const overrides = readJson(settingsFile)?.skillOverrides || {};
  const items = [...skills, ...plugins, ...mcp].map((item) => {
    const key = item.overrideKey || item.id;
    const overrideState = overrides[key] || 'on';
    // available 统一表达「当前是否可用」：MCP 看宿主 disabled 标记，其余看 skillOverrides 是否 off。
    const available = item.kind === 'mcp' ? item.disabled !== true : overrideState !== 'off';
    return { ...item, overrideState, available };
  });
  const stats = items.reduce((acc, item) => {
    acc[item.kind] = (acc[item.kind] || 0) + 1;
    return acc;
  }, {});
  return {
    builtAt: new Date().toISOString(),
    signature: catalogSignature(config),
    count: items.length,
    stats,
    items,
  };
}
