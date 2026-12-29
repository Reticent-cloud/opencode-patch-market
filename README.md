# opencode-market（插件市场）

OpenCode Desktop 的市场面板：在侧边栏里浏览、搜索并一键安装 **技能（skills）/ 专家（agents）/ 命令（commands）**，无需访问 GitHub 或 skills.sh——市场货源走 npm 源（国内可直连，支持 npmmirror），也支持本地目录、Gitee 和内网 Git 仓库。

## 功能

- **发现**：搜索 npm 上的 opencode 技能/专家/命令/插件包（按类别筛选），查看详情（README），一键安装；已装且有新版时显示**更新**按钮
- **详情页 AI 能力**（复用 OpenCode 当前已配置的模型与凭据，可在面板底部或插件设置里选择模型）：
  - **中文翻译**：默认显示 README 原文；可点击「中文译文」手动翻译，也可打开「自动翻译」开关在打开详情时自动翻译
  - **AI 总结**：一键生成简短介绍（一段话说明它干什么 + 主要能力 + 使用方式 + 安全提示）
  - 结果缓存（按包@版本），重复查看不再重复调用模型
- **已安装**：查看通过本面板安装的内容，以及磁盘上手动安装的 skills（`skill/` 与 `skills/` 目录），支持组件清单、SKILL.md 查看与一键卸载
- **本地 / 内网**：粘贴本地目录或 git 地址（Gitee、内网 Git 均可），预览组件后安装
- 安装范围可选 **全局**（`~/.config/opencode/`）或 **当前项目**（`.opencode/`）
- 命令面板提供 `插件市场：搜索安装包`（可带关键词直接搜索）

## 安装的组件识别规则

扫描来源目录（最深 5 层）：

| 类型 | 识别方式 | 安装位置 |
|---|---|---|
| 技能 | 目录含 `SKILL.md` | `<目标>/skill/<目录名>/` |
| 专家 | `agent/` 或 `agents/` 下的 `.md` | `<目标>/agent/<文件>.md` |
| 命令 | `command/` 或 `commands/` 下的 `.md` | `<目标>/command/<文件>.md` |
| 插件 | 目录含 `plugin.toml` | `<目标>/plugins/<目录名>/` |

同时识别 `.opencode/`、`.claude/` 约定目录。安装记录在 `<目标>/.opencode-market/manifest.json`，卸载时按清单删除。

> 插件类型的包只会复制到 `plugins/` 目录，需要手动把路径加入 `opencode.json` 的 `plugins` 数组才会加载。

## 安装本插件

**方式一：git clone（推荐，方便后续更新）**

两个源内容一致，任选其一（国内推荐 Gitee）：

```bash
# 克隆到全局插件目录
# 源 1：Gitee（国内直连）
git clone https://gitee.com/reticentcloud/open-code-market.git ~/.config/opencode/plugins/opencode-market
# 源 2：GitHub
git clone https://github.com/Reticent-cloud/opencode-patch-market.git ~/.config/opencode/plugins/opencode-market

# Windows:
# git clone https://gitee.com/reticentcloud/open-code-market.git %USERPROFILE%\.config\opencode\plugins\opencode-market
# git clone https://github.com/Reticent-cloud/opencode-patch-market.git %USERPROFILE%\.config\opencode\plugins\opencode-market
```

**方式二：下载 ZIP**

1. 仓库页（[Gitee](https://gitee.com/reticentcloud/open-code-market) / [GitHub](https://github.com/Reticent-cloud/opencode-patch-market)）→「克隆/下载」/ Code → Download ZIP，解压
2. 放到全局插件目录：`~/.config/opencode/plugins/opencode-market`
   （Windows：`%USERPROFILE%\.config\opencode\plugins\opencode-market`）

**然后**（两种方式都要）在 `~/.config/opencode/opencode.json` 的 `plugins` 数组里加入路径：

```jsonc
{
  "plugins": [
    "C:/Users/you/.config/opencode/plugins/opencode-market"
  ]
}
```

配置保存后自动重载。在侧边栏 `+` 菜单或命令面板（`插件市场：搜索安装包`）打开「插件市场」。

更新：进入插件目录执行 `git pull` 即可。

> 零依赖：不需要 `npm install`，解压即用。

## 安全措施

- npm 安装带 `--ignore-scripts`：**不执行**第三方包的安装脚本（技能/专家/命令只需要文件）
- npm 参数白名单校验 + 无 shell 的进程调用：防止命令注入
- 卸载/读取的路径全部校验在组件目录内：被篡改的清单删不掉、读不到目录外文件（如 `opencode.json`）
- 覆盖安装前检测**非本包自有**的同名文件并要求确认（不会静默删掉你自己的技能）
- AI 总结的「安全提示」为模型判断，仅供参考，不能替代上面的硬措施

## 开发与测试

```sh
npm test        # node --test：扫描/安装/卸载/更新/冲突/路径安全/参数白名单
```

## 需求

- OpenCode Desktop（Rust 桌面端，GUI 插件 API contract 1.21+）
- `node` 在 PATH 上（安装器用它做文件操作）
- `npm`（从 npm 源安装时）；`git`（从 git 地址安装时）
- AI 总结/翻译功能通过 OpenCode 服务端复用已配置的模型，无需额外配置

## 说明

- 市场搜索默认走 `https://registry.npmmirror.com`，可在插件 Store 的 `prefs.registry` 修改
- AI 翻译/解析调用 OpenCode 服务端的 `POST /api/experimental/generate/text`（`prefs.aiModel` 可指定 `provider/model`，留空时使用 OpenCode 的默认模型；旧版宿主会回退到读取 `opencode.json` 的配置）；默认不自动翻译，仅手动翻译或开启自动翻译后才会调用模型，注意 token 消耗
- 技能/专家是文本指令，安装第三方内容前建议先跑一次「AI 解析」看安全提示
