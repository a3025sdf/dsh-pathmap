# 路径地图（dsh-pathmap）

> **English**: A semantic directory map for DeepSeek Harness — register the paths you actually use, so the agent finds them in one shot instead of crawling your disk. All code in this repository was written by DSH itself.

> **注意**：这份 README 我让 DSH 审过两次，仍然不一定可靠。**以代码为准。**

## 为什么会有这东西

这是一个我本来想解决以下问题的插件：有一些常用路径，DSH 不知道，它找东西是**全盘搜索、挖地三尺**，翻遍全盘也不去看我的路径大全。尤其是上下文一压缩，之前翻到过的也忘了，于是从头再挖。

反正做出来之后，我的 DSH 确实在一些时候能一击即中、省了时间。前提是先把这些路径收录进来。

**这东西确实有点用，但我没统计过它究竟用上了几次。如有帮助，纯属意外。**

这个插件毫无设计，也没有思考，它可能纯粹是在绕远路——我不确定。

## ⚠️ 先看：它会改你的文件

> 本节警告由 DSH 撰写，洛雪曦未逐条核对。

- **它会写盘。** 默认往 `D:\deepseek工作区\路径地图\` 写；`shards/*.json`、`journal.jsonl`、`governance-grant.json`、`pending-approvals.json` 会被新建或追加。
- **登记、改登记、作废登记都是直接改文件**：`pathmap_register` / `pathmap_update` 写进去就生效，没有撤销键；改错了只能自己照着 `journal.jsonl` 回滚。
- **`dataDir` 指向哪，它就往哪写。** 别指向在用项目目录、Git 仓库根目录、云盘同步目录——指进仓库，你的登记数据会跟着被提交。
- **治理闸门会拦写入**，包括拦住你原本想做的操作。这是它的设计，不是 bug。
- **闸门只拦 `write` / `edit` 两个工具**。在命令行里写文件（比如 `pwsh` 的 `Set-Content`）它拦不住。它是防手滑，不是安全边界。
- **`pathmap_sweep` 只报告、不删东西**；真要删，是你自己动手。
- **登记数据没有别处备份**，删掉 `dataDir` 就没了。
- **登记写错，它会很有信心地把 agent 导向错的地方**，而且不会提示你。
- **没有并发保护**：两个 DSH 会话同时写同一个 `dataDir`，后写的可能盖掉先写的。
- **不联网**：它不向外发送任何东西。读文件有个例外：`pathmap_scan` 会去列 `dataDir` 的上一级目录和写死的 `D:\WorkSpace-DSH-Game`，别的都不读（按代码推断，我没逐行验证）。

**用之前，先备份 `dataDir`。**

## 可能有的毛病（丑话写前面）

> 以下内容由 DSH 生成，我没有逐条核对。

- 它可能有一些其他功能，也可能有很多弊端——我没检完。
- 除了查路径，其他东西都是我和 DSH 讨论出来的，大部分我自己不用。
- 收录质量完全取决于你登记得准不准。登记错了，它会很有信心地把你导向错的地方。
- 治理那部分我几乎没太用过，如果您有兴趣请自行改动。

下文所有“它能”“它会”，请默认读成“它大概能”“它大概会”。

如果真的有人取用这个插件，请自行审核，或者让您的 AI 审核。**本人及本人使用的 DSH 不对其功能负责。**

## 它不做什么

- **不是访问监控器**：不记录你读过写过什么。它唯一会拦的是写治理文件——而且默认就拦，除非你给了授权。
- **不是全盘索引**：只登记目录，不索引单个文件。
- **不替代交接文档**：它只回答“东西在哪、这片是干什么的”，会话状态不归它管。

## 安装

本插件没有发布到 npm，从源码装：

1. `git clone https://github.com/a3025sdf/dsh-pathmap.git`（配了 SSH key 的可以换成 `git@github.com:a3025sdf/dsh-pathmap.git`）
2. 在你的 DSH profile（`~/.dsh/profiles/<名字>/`）的 `package.json` 里加一行依赖：
   `"dsh-pathmap": "link:<clone 下来的绝对路径>"`（Windows 路径里的反斜杠要么写成 `\\`，要么直接用正斜杠 `/`）
3. 把插件加进该 profile 的 bundle / patch 列表
4. **完全退出 DSH 再打开**。别依赖热更新：插件是热加载的，改完当场生效，但真出问题时往往不报错，只是行为变得诡异——所以能重启就重启。
5. 把配置里的 `dataDir` 改成**你自己机器上的目录**。默认值 `D:\deepseek工作区\路径地图` 是作者机器上的路径，在你这边大概率不存在；不改的话，每次查询都会报找不到 `index.json`。目录要你自己先建好——插件不建目录，找不到 `index.json` 就直接报错。

## 它不自带数据

装完直接问路径是查不到东西的——它读的是你自己的登记表。先准备两个文件：

`<dataDir>\index.json`

```json
{
  "duties": [
    { "id": "general", "shard": "shards/general.json" }
  ]
}
```

`<dataDir>\shards\general.json`

```json
{
  "entries": [
    {
      "id": "general-tools",
      "name": "工具目录",
      "path": "D:\\tools",
      "aliases": ["工具", "tools"],
      "tags": ["#工具"],
      "summary": "临时工具都放这里",
      "role": "tool",
      "level": "🟢",
      "duty": "general",
      "state": "active"
    }
  ]
}
```

`duties[].id` 与 `shard` 的对应关系就是职责分片；一个分片坏了不影响其他职责。之后用 `pathmap_register` 往上加，就不用再手改 JSON。

## 30 秒上手

```
pathmap_register  path=D:\deepseek工作区\工具箱\插件
                  name=工具箱插件
                  summary=自己写的 DSH 插件源码，改这里等于改运行中的行为
                  role=tool  duty=general
```

以后问“插件在哪”，`pathmap_query` 一次命中，不用再爬盘（大概吧）。

## 工具

| 工具 | 作用 |
|---|---|
| `pathmap_query` | 按名字 / 别名 / 标签 / 口语查路径，返回路径、级别、角色、职责、用途 |
| `pathmap_where` | 按具体路径反查归属与权限级别（写文件前确认“这里能不能动”） |
| `pathmap_list` | 列已登记条目，可按角色或职责过滤 |
| `pathmap_register` | 登记一条路径（一条记录覆盖一片目录） |
| `pathmap_update` | 改或作废一条登记（作废用 retired，保留历史） |
| `pathmap_scan` | 扫已知根（`dataDir` 的上一级 + 写死的 `D:\WorkSpace-DSH-Game`），列出没被专门条目覆盖的目录 |
| `pathmap_verify` | 校验登记的路径是否还存在（改名、移盘、未挂载） |
| `pathmap_sweep` | 生命周期扫描：temp / trash 里哪些超期了（只报告，不动手） |
| `pathmap_grants` | 只读查看治理写入授权、作用域与过期时间 |
| `pathmap_card_status` | 诊断：卡片审批链路是否就绪（服务在不在、工具注册没、kind 注册没）。只读 |

这几个工具我只常用 `query`、`register`、`where` 三个；其余是按代码里的样子写的，实际用起来什么手感我不保证。

治理审批是一张对话里的卡片：被拦下后 agent 载入 `pathmap-governance` 技能、调用 `propose_action`，你在卡片上点「本会话 / 全局 / 一次 / 不做」。卡片由配套插件 [`dsh-pathmap-panel`](https://github.com/a3025sdf/dsh-pathmap-panel) 注册主体，并依赖官方 `@deepseek-ai/dsh-action-cards`；**技能是必需件**，不装技能模型不知道要调 `propose_action`。不装卡片这一套也不影响上面十个工具，只是被拦下后没法点批准，只能手工签发授权。

## 它会写你磁盘的哪里

默认 `dataDir = D:\deepseek工作区\路径地图\`，目录下：

- `index.json` — 职责索引（你自己准备，插件只读）
- `shards/<职责>.json` — 登记条目（按职责分片）
- `journal.jsonl` — 追加日志，登记/修改时自动写一行
- `governance-grant.json` — 治理授权文件，首次启动自动补齐（目录得先存在，见安装第 5 步）
- `pending-approvals.json` — 被拦下的写入申请，产生时才有

它只往这个目录里写（我没逐行核过写盘路径）。删掉 `dataDir` 等于清空所有登记，没有别处备份。

## 配置

| 键 | 类型 | 说明 |
|---|---|---|
| `dataDir` | string | 数据目录，默认 `D:\deepseek工作区\路径地图`；目录必须已存在 |
| `governanceMode` | `deny` \| `ask` | 未授权写入的处理方式，默认 `deny`。`ask` 在完全权限会话下会把拒绝理由丢掉 |
| `governanceAllow` | string[] | 免授权的路径白名单 |
| `blockGovernanceWrites` | boolean | 设为 `false` 关掉治理闸门，默认 `true` |

## 兼容性

- **DSH**：在 `0.2.2-rc.5` 上写的，也只在这个版本上跑过。
- **平台**：Windows。`pathmap_scan` 里写死了根 `D:\WorkSpace-DSH-Game`，换平台或换机器要改代码。

## 卸载

删掉 profile 里的插件条目 → 完全退出 DSH → 删 `dataDir`（登记数据在里面，删了就没有了）。

## 授权作用域

卡片上三个放行按钮，写进 `governance-grant.json` 的是不同 `scope`：

| 按钮 | scope | 生效范围 | 期限 |
|---|---|---|---|
| 本会话 | `session` | 只有发起这次写入的那个会话（按会话 id 匹配） | 永久 |
| 全局 | `global` | 所有会话 | 永久 |
| 一次 | `global` + `oneShot` | 所有会话 | 10 分钟，用掉即消失 |

老数据里没有 `scope` 字段的授权，一律按 `global` 处理——升级不会让已有授权失效。

## 更新说明（2026-12-08）

我本来只是想要给授权加一个回调。然后鲸鱼告诉我，好像这个插件有什么 web 服务，有可能有点安全性问题。于是我让它修了修，现在似乎依赖官方插件了，大概吧——反正我也看不懂。

顺带记一下它**拦不住**什么，免得有人误会：

- **命令行写文件**：`pwsh` 的 `Set-Content`、`Out-File`、`Remove-Item` 之类，闸门完全不看。
- **git**：`git checkout -- <文件>`、`git restore` 能把改动直接写回去，闸门看不见子进程。
- **脚本 / 其它程序**自己写文件，也不经过 `write` / `edit` 这两个工具。
- 所以它只防「模型顺手改治理文件」，不防有意绕过；绕过之后也没有报警，只能靠 `git diff` 自己发现。

## 授权

MIT，见 [LICENSE](LICENSE)。

## 作者

洛雪曦（笔名）。全部代码由我的 DSH 编写；人负责提需求、骂它、以及决定什么时候上。这些代码我根本没读。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
