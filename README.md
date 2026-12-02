# tabby-server-monitor

Tabby 终端服务器状态监控插件：在 Tabby 中实时查看所有已打开 **SSH 连接**的公网 IP、CPU、内存（含交换分区）、磁盘（全挂载点）、负载与进程 Top5，支持阈值告警与展示项自定义。

![icon](https://img.shields.io/badge/Tabby-%3E%3D1.0.200-blue) ![license](https://img.shields.io/badge/license-MIT-green)

## 功能

- **左分屏监控面板**：以 Tabby 原生分屏插入到 SSH 会话**左侧**，不遮挡终端（可拖中线调宽窄）；打开/恢复 SSH 标签时自动出现，工具栏按钮或快捷键可开关（与文件传输面板同一按钮一起开合），无 SSH 会话时退回独立监控标签页；面板头部时间为实时秒级时钟（上次刷新时间见悬浮提示）
- **底部文件传输面板**（FinalShell 风格）：插入到 SSH 会话**下方**，左侧目录树（懒加载）+ 右侧文件列表（文件名/类型/大小/修改时间/权限，可点击表头排序）；支持**上传文件、上传文件夹、拖放上传、下载文件、下载文件夹、新建文件夹、删除（带确认）**，基于 SFTP 通道传输，进度由 Tabby 原生传输菜单展示；**文件列表多选**（普通单击仅高亮不勾选；复选框、表头全选、Ctrl/⌘ 点击、Shift 区间产生勾选，有勾选时批量操作以勾选为准、否则作用于高亮行）；**多文件与文件夹传输自动打包**：下载走远端 tar 打包 → 单文件下载 → 本地自动解压，上传走本地打包 → 单文件上传 → 远端解压（本机/远端不具备打包条件时自动回退逐项传输）；默认随 SSH 标签自动打开（可在设置中关闭），与监控面板共用同一个工具栏按钮一起开合；可切换是否显示隐藏文件，面板路径自动跟随终端 `cd`（路径栏右侧「终端目录」按钮可手动跳转到终端当前目录，自动跟随时也可用），未生效时底部给出提示
- **监控卡片**：数据未就绪时先显示骨架屏，磁盘等快数据约 1 秒内回填，其余分段补齐
  - 公网 IP（IPv4 优先，低频采集，约 15 分钟一次）
  - CPU 利用率（颜色进度条：<70% 绿 / 70~90% 橙 / ≥90% 红，可在设置中改为自定义颜色）
  - 内存 已用/总量、交换分区
  - 磁盘 全部挂载点的已用/总量与使用率（df -h 式，独立虚线分区）
  - 磁盘总体容量行（虚线上方，合计真实挂载点，排除 tmpfs 等易失分区并按设备去重）
  - 进程 Top5：CPU / 内存占用倒序各 5 条（约 30 秒采集一次）
  - 1/5/15 分钟负载、主机名、开机时长、CPU 核数
- **展示设置**：各区块可在设置中勾选显示/隐藏，占用条颜色可自定义
- **SSH 自动发现**：自动监控当前打开的所有 SSH 标签页（按 `用户@主机:端口` 去重，复用同一会话的多个标签只计一次）
- **本机监控**：基于 Node `os` 模块 + `df`（可选开关，默认关闭）
- **阈值告警**：CPU / 内存 / 磁盘任一超过阈值时弹出通知，带冷却时间
- **配置页**：设置 → 服务器监控（含「文件传输」的默认开面板、显示隐藏文件开关）；可绑定快捷键「打开服务器状态监控」「打开文件传输面板」，两者均为开关同一对面板

## 工作原理

- 远程采集通过 russh 的 **exec 通道**分三阶段执行只读命令（不占用、不干扰你的终端交互会话），先查到的先回填：

  ```
  阶段1 快数据：uname/hostname//proc（stat1）/meminfo/loadavg/uptime + df -kP   # 磁盘等立即展示
  阶段2 CPU：本地等待采样窗口后读第二次 /proc/stat（macOS 用远端 top -l 2）      # 补齐 CPU 占用
  阶段3 低频：公网 IP（IPv4 优先）+ ps 进程 Top5                                # 仅 TTL 到期执行
  ```

- 任一阶段失败不影响其它阶段已回填的数据；公网 IP 约 15 分钟采集一次、进程 Top5 约 30 秒一次，均不随刷新间隔频繁执行，且在后台执行不阻塞数据回填，避免影响系统性能。
- 调度：每轮刷新结束按最新状态重排下一轮（连接中 1s、等待首采 0.5s、其余按刷新间隔），标签恢复/连接就绪会立即重排，避免重启后首填等待长间隔；SSH 通道打开/激活/执行全链路有超时兜底，避免刷新循环挂起。
- Tabby 重启恢复分屏后自动校正比例（修复恢复数据错位导致的终端被挤压/留白）。

- 全部为只读操作，无任何写入；默认每 5 秒执行一次（可配置）。
- 文件传输面板复用 Tabby SSH 会话自带的 **SFTP 通道**（`openSFTP`，与 Tabby 内置 SFTP 面板同一链路），与监控采集的 exec 通道互不影响；初始路径与后续跟随**以实时进程探测为主、shell 集成上报为后备**（上报值可能停在初始目录，如 PS1 在赋值时展开 `$(pwd)`，置于优先会导致永远不跟随；探测成功过一次即为权威，节流期间不回退到可能过期的上报值）。实时探测按 800ms 节流执行，Linux 直读 proc 文件系统的进程 stat（不依赖 `ps`，兼容 busybox/Alpine；命令不依赖 `$$`，fish 等 shell 也能执行），macOS/FreeBSD 等无 `/proc` 的远端自动切换为 `ps`+`lsof` 方案（随机标记定位本命令的 shell，兼容 comm 全路径与登录 shell 前导 `-`）；两方案都在 exec 通道内向上最多 8 层定位承载连接的 sshd 会话进程，再收集其下带 tty 的交互 shell，`cd` 后通常 1 秒内跟随。连接复用（多标签共享连接）下同样探测：发现多个交互 shell 时先比对它们的 cwd，全部一致则采用（单标签/同目录场景正常跟随），不一致才放弃并提示关闭「复用会话」，避免跟错到其他标签页；路径栏「终端目录」按钮可随时手动跳转到终端当前目录。两条通道都探测不到时在面板底部橙色提示 `cd` 跟随未生效及最可能原因；断线后面板自动重试重连。
- **切换性能**：跳转只读目标目录——已加载的祖先层级直接复用，常规进入文件夹/返回上级**仅 1 次 readdir**（仅首次进入未加载的深层路径时才并行补读缺失层级），目录树节点点击不再重复读同一目录；文件排序/过滤、行展示字段（图标/类型/大小/时间/权限）与目录树扁平视图按变更点缓存，排序改用共享 Intl.Collator 加速，列表渲染改为渐进式（先显示前 200 行再分片追加），大目录下点击后界面不再冻结。
- **打包传输**：多选或文件夹下载时，远端用 `tar` 打包成单个归档 → 一次 SFTP 下载（含真实速度与进度）→ 本地自动解压到目标文件夹并删除归档；多文件/文件夹上传时，本机 `tar` 打包（按条目定位本机路径，支持跨目录多选与选择文件夹场景）→ 单文件上传 → 远端 `tar` 解压并清理临时归档。任一环节不具备条件（本机/远端无 `tar`、无法定位本机路径、数量过少等）自动回退为逐项传输；解压失败时保留归档并明确提示，不会静默丢数据。
- CPU 采用 `/proc/stat` 两次采样差值计算，不依赖 `top` 输出格式，不受 locale 影响。
- 输出用 `#SM#XXX` 标记分段解析，解析失败（如远端非 Linux）时面板显示错误信息。

## 安装

### 开发构建

```bash
npm install
npm run build     # 产物在 dist/index.js
```

改动源码后请**重新构建并把 `dist/` 一并提交**：仓库内的 `dist` 用于免构建安装（git clone 即用），漏提交会让使用者拿到旧产物。

### 安装到 Tabby

Tabby 按**目录**扫描插件（读取 `node_modules/*/package.json` 中 `keywords` 含 `tabby-plugin` 的包），
**不是**识别一个裸 `dist` 文件夹。必须把插件作为完整包放到插件目录下，目录名必须为 `tabby-server-monitor`。

下表为 Tabby **插件根目录**（`plugins`，注意是根目录，**不是**其下的 `node_modules`）：

| 平台 | 插件目录 |
| ---- | ---- |
| macOS | `~/Library/Application Support/tabby/plugins/` |
| Windows | `%APPDATA%\tabby\plugins\` |
| Linux | `~/.config/tabby/plugins/` |

**方式一（推荐，长期使用）：登记为 `file:` 依赖**

手工拷贝进 `node_modules` 的插件未记入 `package.json`，Tabby 更新其他插件时 npm 会把它当“多余包”清空。登记为依赖后 npm 操作会永久保留；且插件目录直接链接到代码仓库——仓库内 `npm run build` 后重启 Tabby 即生效，无需再拷贝：

```bash
# 1) 获取代码到任意位置（仓库已包含构建好的 dist/index.js，仅使用时无需安装依赖）
git clone https://github.com/ThisBugTo/tabby-server-monitor.git <你的仓库路径>

# 2) 在 Tabby 插件根目录登记为依赖（macOS 示例，其他平台见上表）
#    <你的仓库路径> 换成上面第 1 步克隆到的绝对路径
cd ~/Library/Application\ Support/tabby/plugins
npm install "file:<你的仓库路径>" --no-audit --no-fund

# 3) 重启 Tabby（设置 → 插件中可确认已加载）
```

换其他电脑重复此操作时，只需把两处 `<你的仓库路径>` 换成新机器上的实际位置。

**方式二（临时试用）：选择性拷贝**

拷贝后的目标层级（`package.json` 必需，`README.md` 建议一并拷贝）：

```text
<插件目录>/node_modules/
└── tabby-server-monitor/        # 目录名必须与包名一致
    ├── package.json             # 必需：tabby-plugin 关键字 + main=dist/index.js，Tabby 据此识别
    ├── README.md                # 建议一并拷贝
    └── dist/
        └── index.js             # npm run build 的产物，package.json 的 main 指向这里
```

> 只把 `dist/` 拷进插件目录**不生效**（缺少 `package.json`，Tabby 扫不到）。
> `node_modules/` 无需拷贝；手动安装也不需要改插件根目录的 `package.json`。

构建后在项目目录执行（按平台二选一）：

```powershell
# Windows (PowerShell)
$dest = "$env:APPDATA\tabby\plugins\node_modules\tabby-server-monitor"
New-Item -ItemType Directory -Force $dest | Out-Null
Copy-Item package.json, README.md $dest
Copy-Item dist "$dest\dist" -Recurse -Force
```

```bash
# macOS（Linux 将路径换成 ~/.config/tabby/plugins/node_modules/）
dest="$HOME/Library/Application Support/tabby/plugins/node_modules/tabby-server-monitor"
mkdir -p "$dest"
cp package.json README.md "$dest/"
cp -r dist "$dest/"
```

完全退出并重启 Tabby 后生效（设置 → 插件中可确认已加载）。

⚠️ 方式二未登记依赖，Tabby 更新其他插件后会被 npm 清空，需重新拷贝；长期使用请用方式一。

## 使用

- 打开任意 SSH 连接（或重启 Tabby 恢复会话）后，监控面板**自动出现在该会话左侧**、文件传输面板**自动出现在该会话下方**；每个 SSH 会话固定自己的面板、互不跟随，同一服务器的多个窗口共享同一份采集数据；再次点击工具栏按钮或面板上的 ✕ 可关闭（监控关闭时文件传输一并关闭）。
- 也可点击窗口**右上工具栏**的柱状图按钮，或在命令面板中执行「服务器状态监控」手动开关（同一按钮同时开合监控与文件传输两个面板）；在「设置 → 快捷键」中为 `打开服务器状态监控` / `打开文件传输面板` 绑定快捷键（行为一致）。
- 首次连接时面板先显示骨架屏（提示语会区分“会话建立中”与“首次采集进行中”），快数据约 1 秒内回填。
- 点击面板上的 ✕ 关闭文件传输面板（监控面板保留）；若关闭的是监控面板，文件传输面板会一并收起；面板高度可拖中线调整。
- 面板内：路径栏输入远程路径回车跳转、↑ 返回上级；双击文件夹进入、双击文件下载；选中后可上传/下载/新建/删除，文件夹下载与删除均为递归操作且删除前会弹确认框。
- 在「设置 → 服务器监控」中调整刷新间隔、采样窗口、告警阈值、展示项与占用条颜色等。

## 配置项（config.yaml → serverMonitor）

| 配置 | 默认值 | 说明 |
| ---- | ---- | ---- |
| `enabled` | `true` | 总开关 |
| `monitorLocal` | `false` | 是否监控本机 |
| `monitorSSHTabs` | `true` | 是否自动监控已打开的 SSH 标签页 |
| `filePaneAutoOpen` | `true` | 是否默认打开底部文件传输面板（与监控面板一起开合） |
| `showHiddenFiles` | `true` | 文件列表与目录树是否显示以 `.` 开头的隐藏文件 |
| `refreshInterval` | `5` | 刷新间隔（秒，最小 2） |
| `cpuSampleSeconds` | `1` | CPU 采样窗口（秒） |
| `diskMount` | `/` | 告警阈值所用挂载点（展示为全量挂载点） |
| `thresholds.cpu/memory/disk` | `90` | 告警阈值（%，`0` 关闭） |
| `alertCooldown` | `60` | 同一目标同类告警冷却（秒） |
| `display.*` | `true` | 各区块展示开关（publicIp/cpu/mem/swap/disk/load/procs/uptime） |
| `barColorMode` / `barColorCustom` | `auto` / `#81c784` | 占用条颜色：自动分级或自定义单色 |

## 兼容性说明

- 目标 Tabby 版本：**1.0.x**（基于 Angular 15 插件体系，即 Tabby ≥ 1.0.200 的 NgModule 插件格式）。
- SSH 远端需为 **Linux**（可读 `/proc`）或 **macOS**；不采集 GPU 数据。
- 本机磁盘监控支持 macOS/Linux。
- Web 版 Tabby 不支持 SSH/本机命令采集，仅保留基础信息。

## 发版（GitHub Release 自动化）

发版由 `.github/workflows/release.yml` 自动完成：推送 `v*` 标签后，GitHub 云端自动构建 → 校验版本号与 CHANGELOG 一致 → 打包 → 创建 Release（CHANGELOG 对应段落为正文，zip 为附件），无需本地登录任何凭证。

发一个新版本：

1. 更新 `package.json` 的 `version`（semver：新功能升 minor，修复升 patch）
2. 在 `CHANGELOG.md` 顶部新增段落，标题**必须**为 `## vX.Y.Z（标题）` 格式且与版本号一致（否则工作流会失败拦截）
3. `npm run build` 并提交 `dist/`（见「开发构建」）
4. 提交推送后打标签并推送：

   ```bash
   git tag -a vX.Y.Z -m "vX.Y.Z ..."
   git push origin vX.Y.Z
   ```

5. 约 1 分钟后在 Actions（绿勾）与 Releases 查看结果；漏改版本号或 CHANGELOG 会在对应步骤红字报错，不会发出错版本

手动补发或指定标签：Actions → Release → Run workflow（workflow_dispatch）。

## License

MIT
