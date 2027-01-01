# Changelog

本文件记录所有值得用户注意的变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### 变更

- `expandTermWeights()` + `scoreItem(item, terms, { weights })`：显式专名（Fusion 360、STL、IGES、DWG 等）强权重 2.5，高频泛词（建模、文件、load）0.7，词典扩词 0.35；消除「泛 3D 建模压过具体软件名」的倒挂。
- `AMBIGUOUS_SPECIFIC`：`fusion`/`fusio` 仅在目标同时含 `360`/`autodesk` 时按专名计分，避免「多图融合」误召回。
- `CONTEXT_AMBIGUOUS_SPECIFIC`（`360`）：仅当查询与目标文本同时含 CAD/建模上下文时按专名计分，消除「360 搜索」与「Fusion 360」撞词倒挂。
- `route()` 结果上限由 20 放宽到 60；`scoreItem()` 不传权重时保持原等权行为（向后兼容）。
- `catalogSignature()` 改为**白名单签名**：只取技能目录名 + `SKILL.md` 的 mtime/size、插件 `package.json` 及其依赖 `package.json`、MCP 配置与设置锚点的 mtime，不再两层递归技能内部子目录。修复技能自带 `state/`（锁/账本/日志）每轮改写导致签名自失效 → 每轮全量重建 300KB 目录（~2s）→ 叠加遍历（~1.2s）撞宿主 hook 5s 超时的问题；签名 stat 次数由 ~2200 降到 ~1/技能，parts 排序消除 readdir 顺序抖动。
- `resolveRoots()` 改为**懒解析**：`config.skillRoots` / `profileDirs` / `mcpFiles` 任一已给出时不再爬目录树。WorkBuddy 侧 hook 用带 mtime 旁观者校验的 `state/roots-cache.json` 复用采集根清单，热路径每轮从 ~1800 次目录读取降到 ~200 次 stat，并保留 15 分钟兜底重爬。
- `collectMcp()` 读取宿主 `mcp.json` 每个服务器的 `disabled` 标记，条目新增 `disabled` 字段；`buildCatalog()` 为所有条目补 `available`（MCP 取 `!disabled`，其余取 `overrideState !== 'off'`）。修复此前宿主连接器里已关闭的 MCP 在目录中仍被当成可用的问题（本机 6 个 disabled 服务器原显示为 `on`）。

### 新增（混合检索）

- `hybridRoute()` / `route(..., { hybrid: true })`：BM25 词法（IDF + 长度归一，K1=1.5 / B=0.75，参考 `gravion-ux/agent-skills`）+ 零依赖 TF-IDF 向量余弦（参考 `zhuang-HE/skill-semantic-router`）+ 加权 RRF 与 exact-name boost（参考 `mcp-tool-shop-org/tool-compass`），输出 `confidence`、`channels`、`bm25`、`cosine`、`rrf`。词法通道权重 2、向量/外部语义通道权重 1，专名证据优先。
- `buildScoreIndex()` / `bm25ScoreItem()` / `vectorScoreItem()` / `rrfFuse()` / `tokenizeDocument()` 纯函数导出；插件本体仍零依赖、不触网。
- WorkBuddy 侧 `session-hook.mjs` 增加可选 Ollama 语义通道（`CAP_ROUTER_OLLAMA=1`，默认关闭、超时 fail-open）与 Per-Session Override 三态（自然语言 / CLI：`inherit | on | off`），统一原 `suppress`。

## [0.1.3] - 2026-12-30

### 新增

- `catalogSignature(config)`：采集根与 settings.json 的稳定签名，供 WorkBuddy 侧 CLI 自动失效重建（不再依赖永久缓存）。
- 词条附加 `overrideKey`（技能目录名）与 `overrideState`（`on` / `name-only` / `user-invocable-only` / `off`），来自 `~/.workbuddy/settings.json` 的 `skillOverrides`。
- 双向意图扩词：英文需求可召回中文描述，中文需求仍扩展英文召回词；补充 25 组常用映射与中文 3-gram、英文长词前缀。
- `route()` 模糊兜底：精确词元全落空时按 2-gram 相似度（阈值 0.35）召回，结果带 `mode: exact | fuzzy`。

### 兼容

- `scoreItem` 权重与同字段命中上限不变；`route` 原有返回字段不变，仅增 `mode` 与条目可选字段。
- 插件本体仍保持零依赖、只读；会话注意力写配置属于 WorkBuddy 技能侧 CLI/hooks 行为。

[0.1.3]: https://github.com/difaandailisi/dsh-capability-router/releases/tag/v0.1.3

## [0.1.0] - 2026-11-06

首个可用版本。

### 新增

- 工具 `capability_route(need, limit?, kind?)`：一句自然语言需求，跨三类能力返回带命中理由的候选。
- 三类数据源：技能（`SKILL.md` frontmatter）、DSH 插件（profile 依赖 + 包自带 `description/keywords`）、MCP（`mcp.json` 与 `mcp-known-tools.json`）。
- 评分规则：名称 +3、标签 +2、分类 +2、描述 +1，同字段最多计两次。
- 中文 2-gram 切分 + 中英意图词典（40 组），解决中文查询对英文描述零召回。
- 系统提示词段落注入（order 150），让工具在"用户说需求"时被主动调用。
- 目录 TTL 缓存，默认 5 分钟。
- `extraSkillRoots` 配置：接入其它 harness 的技能目录，支持 `~` 并递归查找 `skills/` 子目录。

### 设计约束

- 零运行时依赖、只读、不联网、不自动安装。

[0.1.0]: https://github.com/difaandailisi/dsh-capability-router/releases/tag/v0.1.0
