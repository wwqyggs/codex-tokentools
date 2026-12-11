# Codex TokenTools (`codex-tokentools`)

**面向 Linux 平台 Codex 桌面端的零侵入本地增强插件**

对话框正下方的上下文占用、模型请求平均速率和剩余额度，以及多端用量概览与只读 API 参考价格。

**简体中文** | [English](./README_EN.md)

> **零侵入原则**：仅通过本机回环 CDP（`127.0.0.1`）在独立隔离执行上下文（`Isolated World`）与 Shadow DOM 中挂载 UI，严格以字节偏移追尾方式只读解析 `~/.codex/` 本地数据，**绝不修改 `/usr/lib/chatgpt/resources/app.asar` 或任何官方安装文件**；无需 `sudo`，无需 `npm install`，停止或卸载后即时清理恢复。

---

## 核心功能

- **对话框正下方自适应 HUD 状态条（默认开启）**
  - **上下文与单步构成分离展示**：胶囊实时显示当前上下文窗口占用 `已用 / 上限 (%)` 与缓存命中率；悬浮拆解区分「当前上下文占用」与「上一请求用量构成」，按日志 `last_usage_includes_reasoning` 真实标记处理推理 Token，支持跨多份分段 rollout 文件合并对话历史与压缩次数。
  - **请求平均速率与运行状态**。最近一步的输出 Token 除以该模型请求的完整耗时；最新一步缺少计时时沿用最近一次可测值并标注「上次」，近期都无可测值时才显示 `—`。SQLite 输出项用于识别流式活动，首响按本机事件估算。
  - **双窗口剩余额度**。按实际窗口时长显示，例如 `5h 剩余` 和 `7d 剩余`。跨过重置点后显示「待更新」。
- **永不丢失的三层入口**
  - **最左侧图标栏动态定位 `TT` 入口**：即使关闭底栏 HUD 或折叠会话列表也始终可点；
  - **全局快捷键**：窗口内按 `Alt+Shift+T` 呼出/收起（自动接管键盘 Tab 焦点环，`Esc` 关闭并归还焦点）；
  - **本机同源独立网页**：访问 `http://127.0.0.1:19231`（或 `http://localhost:19231`）即可查看同款面板。
- **内置 4 页签精简面板**
  - **概览**：支持 `今日 / 5 小时 / 本周(周一至今) / 近 7 天 / 30 天 / 全部` 与多端来源筛选，明确区分「模型调用步数」与「用户提问轮数」，提供近 7 天三段堆叠柱状图（缓存输入 / 新增输入 / 模型输出，含今天），并诚实披露未定价模型用量与文件扫描覆盖范围。
  - **额度（多额度桶与本机折算预测）**：按 `账号 + limitId + 订阅档位 + 重置周期` 严格隔离额度桶，绘制在重置点与采样断档处自动断线且保留极值的 48 小时曲线；达到 `≥8 步且累计 Δ≥5%` 门槛后，按本机近期日志与当前参考价目表反推满额价值与剩余可调用步数；支持并发合并的 `codex app-server` 实时刷新（清晰反馈「新样本 / 命中缓存 / 失败原因」）。
  - **价格**：只读显示 [OpenAI 官网页面](https://developers.openai.com/api/docs/pricing) 的 Standard 文本基础单价，单位为 USD／百万 Token。
  - **设置与诊断**：一页式极简开关（紧凑排版与 `custom.css` 默认关闭），底部内置生命周期模式、三段 CDP 挂载状态与 SQLite 数据源驱动诊断卡片。

---

## 环境要求与平台说明

- **操作系统**：Linux 单用户桌面环境（已在 Ubuntu x86_64 实机验证；纯 Node.js ESM 无原生 C++ 依赖，兼容 ARM64 Linux）
- **Codex Desktop**：已安装并登录过一次 Linux 版 Codex 桌面端
- **Node.js**：`>= 20.11.0`（推荐 `>= 22.5`，直接使用内置 `WebSocket` 与 `node:sqlite`；旧版 Node 20.11+ 自动启用内置分片 WebSocket 客户端与 `python3 sqlite3` 只读降级）

---

## 快速安装与升级

```bash
git clone https://github.com/wwqyggs/codex-tokentools.git
cd codex-tokentools
sh ./install.sh
```

可选安装参数：

```bash
sh ./install.sh --codex-bin /path/to/Codex.AppImage --cdp-port 19229 --http-port 19231
```

- **无损保留原启动参数**：安装器在临时目录完成自检后原子切换，自动识别并保留原有 `.desktop` 中的 `env` 环境变量前缀、代理参数、Wayland 标志、桌面占位符（`%U`）与 `[Desktop Action]` 右键附加菜单动作，同时合并大小写 `no_proxy` / `NO_PROXY`。
- 安装完成后，**完全关闭当前运行的 Codex 桌面端，再从应用菜单重新打开**（或执行 `codex-tokentools launch`）即可生效。
- v0.2.0 会从可确认账号归属的会话日志重建额度历史。旧缓存缺少归属时，可以在「额度」页点击「立即查询实时额度」重新采样。

---

## 常用命令与自检

```bash
codex-tokentools launch     # 以增强模式启动 Codex Desktop（与桌面图标参数一致）
codex-tokentools status     # 核验服务身份并查看 CDP / SQLite 诊断状态
codex-tokentools web        # 确保后台就绪并在浏览器打开独立面板
codex-tokentools start      # 启动独立常驻后台守护进程并校验就绪
codex-tokentools stop       # 校验进程 cmdline 身份后安全停止（同时在线清理页面 HUD）
npm run check               # 在源码目录运行全套语法检查与回归测试集
npm run check:browser       # 在无界面 Chrome/Chromium/Firefox 中检查 HUD 挂载、重挂和清理
```

浏览器按 Chrome → Chromium → Firefox 顺序自动探测；也可用 `CTT_TEST_BROWSER=/path/to/browser npm run check:browser` 指定。

---

## 卸载与恢复范围

```bash
sh ./uninstall.sh
# 保留 ~/.config/codex-tokentools 中的自定义单价、设置与 custom.css：
sh ./uninstall.sh --keep-settings
```

- 卸载前先严格校验命令行参数（拼写错误会立即中止，防止误删配置），并核验进程身份后安全退出守护进程；
- 若安装后你未手工改动 `~/.local/share/applications/chatgpt.desktop`，卸载将无损还原首次备份（或恢复系统默认入口）；若你在安装后曾手工编辑过该快捷方式，卸载器会原位剥离插件包装并保留你的修改；若你已将其替换为其他非受管快捷方式，则完全保留不覆盖。

---

## 安全与访问边界说明

- **单用户桌面访问边界**：CDP（默认 `127.0.0.1:19229`）与本地 HTTP/SSE 服务（默认 `127.0.0.1:19231`）均仅绑定本机回环 `127.0.0.1`，所有写入接口强制校验 `Host`、`Origin`/`Referer` 及当次进程随机生成的 256-bit `X-CTT-Token`，CDP 桥接仅对主壳 `app://-/index.html` 的专用隔离执行世界开放，可防止网页跨站调用与宿主内非受信上下文调用。
- **共享多用户主机提示**：与标准本机回环调试端口相同，同一台 Linux 主机上拥有本机网络访问权限的其他本地系统用户理论上可探测回环端口；本项目设计面向**单用户个人 Linux 工作站**，不建议在多人共享的不受信任服务器上开启桌面调试端口。
- **按需联网说明**：常规统计与图表完全离线只读解析 `~/.codex/`；仅当你主动点击「额度」页的「立即查询实时额度」按钮时，才会调用本机官方 `codex app-server` 向 OpenAI 查询一次最新窗口百分比。

---

## 开源协议

[MIT License](./LICENSE)
