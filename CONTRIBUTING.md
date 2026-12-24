# 参与维护 @xian-yu-zhao/dsh-context-manager

面向维护者的说明。用户只需要看 [README](README.md)；机制、默认值与边界在 [docs/DETAIL.zh.md](docs/DETAIL.zh.md)，转录同步的契约在 [docs/transcript-sync.md](docs/transcript-sync.md)。

## 文档约定

- 文档面向中文社区：只维护中文 `README.md`、`docs/DETAIL.zh.md`、`CONTRIBUTING.md` 与 `CHANGELOG.md`。
- `README.en.md` 与 `docs/DETAIL.md` 是 1.12.0 的历史英文档，不再逐版同步；中文 README / DETAIL 不主推英文版。为兼容既有打包与 locale，`package.json` 的 `files` 仍包含它们，`locale/en.json` 的 `detail` 仍指向 `docs/DETAIL.md`。
- README 保持 100–140 行（当前 140 行）：第一屏讲清做什么、装完在哪看到、与同类的边界，附对比表；默认值、配置示例、统计依据、记录字段与已知瑕疵分流到 `docs/DETAIL.zh.md`；维护内容只放这里。
- README 元信息必须保留字面量 ``Version: `<package.json 的 version>` ``（`test/package.test.mjs` 用 `/Version:\s*`([^`]+)`/` 取值并与 `package.json` 比对），`CHANGELOG.md` 必须有 `## <version>` 小节；两处版本都跟随 `package.json`。
- 不在文档里写测试数量；以 `node --test "test/*.test.mjs"` 的实际输出为准。

## 结构

| 文件 | 职责 |
|------|------|
| `index.js` | Host 半区：`/ctxmgr` 命令与 `/autoprune*` 快捷指令、`context_manager` 工具、删除 / 恢复规划、持久队列与 ack、`agent/request` 应用器（先重放排队操作，再 auto-prune）、pin / lighten / recommend / 策略 clean 的接线 |
| `core.js` | 纯函数：表面折叠、删除与恢复计划、`planGroupedClean`（成组预算清理）、`recommendCleanup`（只读建议）、auto-prune / lighten 占位符与格式化 |
| `client.js` | Web 客户端：标题栏入口、上下文管理对话框（当前消息、待生效、已删除、全选等）与自动清理状态行 |
| `cordis.patch.yml` | 往 profile patch 插入一行插件；含 autoPrune 注释示例 |
| `locale/*.json` | 插件管理与详情页的标题、说明、文档路径（zh 指向 `docs/DETAIL.zh.md`，en 指向历史英文档） |
| `docs/DETAIL.zh.md`、`docs/transcript-sync.md` | 中文机制与契约文档 |
| `docs/DETAIL.md`、`docs/preview.svg` | 历史英文详情档（不再逐版同步）；无文字预览图 |
| `market/awesome-dsh-plugin.yml` | 社区插件市场条目的本地底稿 |
| `test/*.test.mjs` | 零依赖 `node:test` 用例，见下 |

**`@deepseek-ai/*` 导入：** Host 需要 `@deepseek-ai/dsh-session` 的内部助手。`link:` 安装时真实路径在 profile 之外，裸导入会报 `ERR_MODULE_NOT_FOUND`；插件先试裸导入，失败则用 `process.argv[2]`（Host 工作目录）拼绝对 asar URL 再导入——同一 URL 解析到同一个模块实例，这是 Session 私有 brand 校验所要求的。DSH 0.3 把 `appendPluginRecord` / `pluginRecordOf` 迁到了 `dsh-session-store`，加载顺序为 `dsh-session-store` → 旧版 `dsh-session`。

## 开发与测试

```bash
# 语法检查（无需构建）
node --check index.js
node --check client.js
node --check core.js

# 测试：零第三方依赖，仅内置模块
node --test "test/*.test.mjs"
```

| 测试文件 | 覆盖 |
|----------|------|
| `test/planner-v2.test.mjs` | `planGroupedClean` 成组与整组保护（用户 / 上下文 / 系统 / 最近 / pin）、三种策略的排序与 `impact`；`recommendCleanup` 三条规则与 `formatCleanupRecommendations` |
| `test/auto.test.mjs` | auto-prune 默认值、配置回退、工具名关联、占位符文本、保留轮 / `minChars` / 豁免 / pin 过滤、状态与预览格式 |
| `test/batch.test.mjs` | 批次台账分组、`undo-batch` 选择与前缀歧义、召回指针、墓碑投影 |
| `test/client.test.mjs` | 客户端渲染契约（回收卡、全选 / 过滤等）与 vm 冒烟 |
| `test/core.test.mjs` | `planDeletion`、`foldSurface`、`turnsFromSurface`、`planClean`、token 估算等纯函数 |
| `test/package.test.mjs` | 发布身份守卫：包名 / patch name / 客户端 loader id、版本、README `Version:`、CHANGELOG 小节、`files` 白名单 |
| `test/shared.test.mjs` | `core.js` 与 `client.js` 的共享 region 逐字节漂移守卫 |
| `test/surface.test.mjs` | surface 操作、队列、ack 与恢复路径 |
| `test/transcript.test.mjs` | 转录同步、两相召回卡、组卡折叠、用户消息即时恢复 |

`test/package.test.mjs` 钉住发布身份：`cordis.patch.yml` 的 `name` 与 `client.js` 的 `window.__ModuleLoader__.load({ id })` 都必须等于 `package.json` 的 `name`（含 scope）；版本是纯 semver；README `Version:` 行与 `## <version>` CHANGELOG 小节与 `package.json` 一致；`files` 白名单覆盖实际存在的运行时入口——改名不能只改一半（1.8.0 的 npm tarball 就漏了这一处：包名带了 scope，客户端 bundle id 却没带）。

客户端改动需要刷新页面（F5）或重启应用；Host 改动需要重装 bundle：

```text
plugin_manager remove_bundle   target=@xian-yu-zhao/dsh-context-manager
plugin_manager install_bundle  target=link:<插件目录>
```

## 发版（维护者）

`publishConfig` 固定 `registry.npmjs.org` + `access: public`（作用域包必需）；`files` 覆盖运行时文件、locale、icon 与 `docs/`。

```bash
npm publish --access public   # 发布 @xian-yu-zhao/dsh-context-manager@<version>
git push origin main
```

顺序：升 `package.json` 版本 → 更新 `CHANGELOG.md` → 语法检查 + 测试 → 按 `dsh-plugin-readme` 技能整理中文 README（英文档按本仓库的中文社区约定保留为历史档）→ `npm publish --access public` → 打 tag / 上传 tgz 到 Release → 推送 GitHub。交互式 2FA / OTP 走 `npm-publish-sop` 技能；由账号所有者本人在终端完成发布。scope 必须与拥有它的 npm 账号 / 组织一致（`@xian-yu-zhao`），发不属于自己的 scope 会 `E404` / `E403`。

## 插件市场上架

DSH 的插件市场（**插件 → 发现**）没有官方索引，只读用户自行添加的索引 URL（format-1 JSON）。社区事实索引是 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)：`https://awesome-dsh-plugin.com/index.json`。

1. 侧栏 **插件** → **实验性插件** → **自定义插件索引** → **发现** → **添加索引源**，粘贴上面的 URL。
2. 搜索 `context manager`；安装会把索引里的 `name@version` 交给同一个 `installBundle`。

要上架或更新版本，只改 `data/plugins/xian-yu-zhao__dsh-context-manager.yml` 一个文件，底稿是本仓库的 [`market/awesome-dsh-plugin.yml`](market/awesome-dsh-plugin.yml)。条目里的 GitHub 仓库地址不随 npm 改名变化；npm 安装规格是 `@xian-yu-zhao/dsh-context-manager`。

```yaml
url: https://github.com/xian-yu-zhao/dsh-context-manager
name: xian-yu-zhao/dsh-context-manager
category: session
description:
  en: 'Manages the model context of a DSH session: removes single messages or whole conversation turns (roll back to the start of a turn) and can restore them later.'
  zh: '管理 DSH 会话的模型上下文：按条或按整轮移除消息（可回退到某一轮的开始），之后还能恢复。'
tarball: https://github.com/xian-yu-zhao/dsh-context-manager/releases/download/v<version>/xian-yu-zhao-dsh-context-manager-<version>.tgz
```

要点（来自上游 `contributing.md`）：条目**不写版本号、不写 `npm:` 字段**——npm 包通过已发布包的 `repository` 字段自动匹配，手写 `npm:` 会被拒。`tarball` 必须是 GitHub 托管的 `.tgz`，钉到 Release tag（带版本的 filename 可以）；绝不能用 `latest/download/`，它在请求时解析 `latest` 并按字面文件名取，下一次发版就失效。每次发版都要同步更新 tarball 行，以及中文条目的描述、locale 文案与市场底稿。

已满足的门槛：声明了 `dsh.bundle` ✅、有真实可用代码 ✅、仓库超过一天 ✅、已加 `dsh-plugin` topic ✅。任何静态 https URL 都能托管 format-1 索引（**不允许重定向**）；`versions[].source` 是 `{"type":"npm"}`（可选 `registry`）或 `{"type":"git","url":"...","commit":"<40 位小写 hex>","path?":"子目录"}`。字段细节、图标限制（`data:` ≤ 32 KiB）与校验在 `@deepseek-ai/dsh-plugin-market-index`。
