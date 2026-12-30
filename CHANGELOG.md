# Changelog

本文件记录所有值得用户注意的变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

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
