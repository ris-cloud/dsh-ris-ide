---
name: dsh-ris-ide-debug
version: 1.8.8
description: "用 ris_dev_* 工具操作本机 RIS-IDE/侧边栏开发面板：列出/启动/停止/重启工作区里的 Spring Boot 与前端程序、读实时日志、并用 JDWP 调试 Java 项目（以调试模式重启并 attach、加/删/清断点、读线程/调用栈/变量、单步/继续/暂停）。当用户说「启动/停止某个服务」「看日志」「打断点/调试某个接口」「为什么这里是这个值」「跑一下 ris-model-biz/ris-upms-biz/ris-ui-3」「把 IDE 工作台打开给我看」时使用。前端项目没有 JVM，只能启停与看日志，不能调试；无表达式求值/条件断点/热替换。"
---

# RIS-IDE 调试技能（dsh-ris-ide-debug）

> 这套命令由 `dsh-ris-ide` 插件注册，和侧边栏「RIS-IDE」面板**同一套扫描/启停/调试内核**。
> 你只能**选程序**（`id` / `name` / `path`），**永远不传命令**：启动命令由宿主按工作区内容（pom / package.json / `.dsh-ris-ide/config.json`）自己拼。

## 0. 铁律（先读，避免踩坑）

1. `ris_dev_start` 是**启动进程**；`ris_dev_debug {action:"start"}` 是**以调试模式重启并 attach**（正在跑的服务会被停掉再起）。两者不可混用。
2. `start` 是异步的：Spring 约 **40–55 s** 才 UP。看 `ris_dev_status` 或 `ris_dev_logs` 判断，别急着断言失败。
3. **JDWP 只服务一个 debugger 会话**：绝对不要用 `nc`/`telnet` 探端口（会把会话占掉）。attach 完成的信号是 JVM 日志出现 `Listening for transport dt_socket`，`start` 内部已经这么等了。
4. 断点用**全限定类名 + 可执行行号**（Maven 默认带 debug 信息），**不是文件路径**；行号不在该类的 LineNumberTable 里不会命中。
5. 调试能力边界：**没有表达式求值（evaluate）、无条件断点/日志断点、无热替换**。能看线程、栈、局部变量、字段、数组、String。
6. 宿主重启后调试会话与断点都丢失；重新 `start` + `breakpoint_add` 即可。
7. `suspend: true` 会真的把 JVM 停在启动处（Spring 卡住），记得 `resume`。
8. 自定义 `startCommand` 的条目必须在 `java` 后带 `${JDWP_ARGS}` 占位符，否则调试启动直接报错（错误信息会说明）；并且这类条目**会绕过 `jvmArgs`**，内存参数必须内联（见 §0.1）。
9. 本机 8 GiB、常驻服务已占 ~3.5 GiB：**同时开多个 Java 服务前先读 §0.2**（低内存/多开预算），别把机器顶到 oom-killer。

## 0.1 自定义 `startCommand` 与变量约束（改配置前必读）

宿主拼启动命令时只做两件事：按程序类型套模板、替换**一个**占位符。规则：

- **唯一的占位符是 `${JDWP_ARGS}`**：普通启动替换成空串；调试启动替换成 `-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:<随机端口>`。它必须出现在 `java` 之后、`-cp` 之前（模板里就在那个位置）。
- 其它 `${...}` **不会被宿主替换**，原样进 bash；`$(cat target/cp.txt)`、`$HOME` 这类是**故意交给 shell** 的，不是占位符。宿主用 `bash -lc` 执行，所以 shell 展开/二次解析都会发生——别在里面堆多层引号，路径优先写绝对路径。
- **自定义 `startCommand` 会完全绕过程序的 `jvmArgs`**：host 对 custom 条目原样执行命令（`lib/index.js` 的 `buildStartSpec` 在 custom 分支直接 return），面板里配的 `jvmArgs` 对它无效。内存 / GC / 编码 / `-D` 参数必须**内联在 `exec java` 那一行**。
- 本机 4 个 custom 条目（`ris-gateway` / `ris-model-biz` / `ris-am-biz` / `ris-upms-biz`）已在命令里内联档位参数并保留 `${JDWP_ARGS}`（2026-11-04）。改它们只改 `startCommand`；改 `jvmArgs` 不会有任何效果。
- 保留 `-DJM.LOG.PATH=…` 与 `-Dcsp.sentinel.log.dir=…`：`ris_dev_logs` / 侧栏日志 / Sentinel 日志靠它。
- **改完自检**（30 秒，别跳过）：
  - `tr '\0' ' ' < /proc/<pid>/cmdline`：应看到真实生效的 `-Xmx…` 等参数；
  - **不应**看到字面量 `${JDWP_ARGS}`；
  - 调试启动时应看到 `-agentlib:jdwp=…address=127.0.0.1:<port>`，`ris_dev_debug {action:"state"}` 显示 `attached <port>`。

## 0.2 低内存处理（多开 Java 服务 / 本机 8 GiB）

- **启动护栏**：宿主在 `MemAvailable < 1 GiB` 时直接拒绝启动（`MIN_FREE_MEMORY_BYTES = 1024*1024*1024`），错误信息带当前可用值。别反复重试——先 `free -h`，停点东西再起。
- **JVM 默认堆 = 物理内存 / 4**：本机 8 GiB ⇒ 没配 `jvmArgs` 的程序每个 ~2 GiB，两三个就把机器顶死。本机已在 `<工作区>/.dsh-ris-ide/config.json` 配档（明细见工作区 `AGENTS.local.md` §2）：
  - 默认（多数服务）：`-Xms64m -Xmx512m -XX:MaxMetaspaceSize=320m -XX:+UseSerialGC -XX:+ExitOnOutOfMemoryError`；
  - 重档（register / ai / am / upms / rm / wf / onlinesale）：`-Xms96m -Xmx768m -XX:MaxMetaspaceSize=448m`；
  - `ris-model-biz`：`-Xms128m -Xmx1g -XX:MaxMetaspaceSize=512m`。
- **多开实测（2026-11-04，4 个服务同时运行）**：model-biz 709 MB RSS / 689 MB PSS、upms-biz 801 / 780、auth 451 / 431、gateway 448 / 428 ⇒ **合计 ~2.3 GiB PSS**；空闲堆只用了 87–229 MB/个，其余是 Metaspace（~100–160 MB committed）+ 代码缓存 + 线程栈 + 共享 jar 页。常驻非 Java（hindsight 1.8G + dsh web 0.65G + billion-context 0.43G + postgres 0.38G + vite 0.3G）约 3.5 GiB。
- **容量口径（8 GiB）**：5–6 个 Java 服务可行（≈2.8–3.4 GiB）；再往上必须先释放别的：
  - ego 浏览器（`ego-browser.mjs --stop`，0.2–1 GiB）；
  - vite dev server（~0.3 GiB）；
  - **`vue-tsc`（峰值 2.5 GiB，绝不能和多开并发跑）**；
  - 或把 `.wslconfig` 的 `memory` 提到 10–12 GiB（需 `wsl --shutdown` 生效，宿主机内存要够）。
  - `ps` 的 RSS 会重复计共享的 jar 页；多开时用 PSS 或 `free -h` 判断更准。
- **症状 → 处理**：`OutOfMemoryError: Java heap space` ⇒ 该程序 `-Xmx` 升一档；`Metaspace` ⇒ 升 `MaxMetaspaceSize`；`Direct buffer memory` ⇒ 加 `-XX:MaxDirectMemorySize`；服务起来后无声消失 / 变超时 ⇒ `dmesg | tail -20` 看是否 oom-killer，减并发或降档；`-XX:+ExitOnOutOfMemoryError` 已配 ⇒ OOM 时该 JVM 会自己退出（不再拖垮整机）。
- **调档**：改 `config.json` 的 `defaults.jvmArgs`（对所有非 custom 程序生效）或单程序 `jvmArgs` → `ris_dev_restart <name>`；custom 程序改 `startCommand` 内联 flags。查现状：`jcmd <pid> GC.heap_info`、`jcmd <pid> VM.metaspace`、`ris_dev_status`（带 pid）。

## 1. 发现与生命周期

| 命令 | 参数 | 作用 |
|---|---|---|
| `ris_dev_programs` | `refresh?`, `runningOnly?` | 列工作区可运行程序：`id / name / kind / dir / mainClass|script / running / pid / logPath` |
| `ris_dev_start` | `id` 或 `name` 或 `path` | 启动（Spring：`mvn -Pdev compile` → `exec java`；前端：`<pm> run <script>`），走 `run-with-log.sh`；已在跑返回 `alreadyRunning: true` |
| `ris_dev_restart` | 同上 | 停整个进程组再起（端口一定释放） |
| `ris_dev_stop` | 同上 | TERM wrapper → pidfile 宽限 → KILL；只对 `/proc` cmdline 是 `run-with-log.sh` 的 PID 发信号 |
| `ris_dev_status` | 无 / 一个 ref | 不带参＝全量；带参＝`running/pid/uptime/url/logPath` |
| `ris_dev_logs` | ref, `lines?`(80, 上限 500), `open?`(默认 true) | 读日志尾部并把「在侧边栏打开这份日志」排进队列；返回体带 `content`，直接读它 |

`name` 支持**唯一片段**（如 `ris-model`），有歧义会报错并列出候选；不确定就先用 `ris_dev_programs` 拿 `id`。

## 2. 调试（只对 `kind: spring`）

`ris_dev_debug { action, id|name|path, ... }`，全部 action：

| action | 额外参数 | 作用 |
|---|---|---|
| `open` | — | 只把 RIS-IDE 工作台 tab 弹给用户（**不开始调试**） |
| `start` | `suspend?` | 以 JDWP 重启并 attach（随机 loopback 端口） |
| `stop` | — | 只断开，服务继续跑（真要停服务用 `ris_dev_stop`） |
| `status` | — | `attached / suspended / port`，很便宜，可反复调 |
| `poll` | `since?` | 增量事件（断点命中/单步/vmstart）；记住上次的 `seq` 传 `since`，否则会重复读 |
| `breakpoints` | — | 列断点 `requestId / className / line` |
| `breakpoint_add` | `className`, `line`, `suspendPolicy?`(thread\|all) | 加行断点 |
| `breakpoint_remove` | `requestId` | 删一个 |
| `breakpoint_clear` | — | 清空 |
| `threads` | — | 线程列表 |
| `stack` | `threadId`, `max?`(50) | 调用栈 |
| `variables` | `threadId`, `frameIndex?`(0) | 局部变量/字段/数组（String 在 `stringValue`） |
| `step` | `kind?`(over\|into\|out), `threadId?` | 单步 |
| `resume` | `threadId?` | 继续 |
| `pause` | — | 挂起 |

## 3. 标准调试回合（照抄即可）

**先查状态再动手**（`state` 一次给出：运行中/pid/内存、JDWP attached/port/suspended、已有断点、预置断点数）：

```
ris_dev_programs  {}                                            # 找 id / name
ris_dev_debug     { "action": "state", "name": "<program>" }    # ← 先看：能调试吗/连了吗/已有哪些断点
ris_dev_debug     { "action": "start", "name": "<program>" }    # 40–55 s（静默：不弹 IDE）
ris_dev_debug     { "action": "status","name": "<program>" }    # attached=true / port
ris_dev_debug     { "action": "breakpoint_add", "name": "<program>",
                    "className": "cn.com.ris.cloud.model.ModelHelper", "line": 168 }
ris_dev_debug     { "action": "breakpoint_remove", "name": "<program>",
                    "className": "cn.com.ris.cloud.model.ModelHelper", "line": 168 }   # 按位置删（已知 requestId 也可传 requestId）
ris_dev_logs      { "name": "<program>", "lines": 120, "open": false }   # 配合日志看启动/请求（不弹侧边栏）
ris_dev_debug     { "action": "poll",   "name": "<program>" }    # 等命中（记 seq）
ris_dev_debug     { "action": "threads","name": "<program>" }
ris_dev_debug     { "action": "stack",  "name": "<program>", "threadId": "<id>" }
ris_dev_debug     { "action": "variables", "name": "<program>", "threadId": "<id>", "frameIndex": 0 }
ris_dev_debug     { "action": "step",   "name": "<program>", "kind": "over" }
ris_dev_debug     { "action": "resume", "name": "<program>" }
ris_dev_debug     { "action": "stop",   "name": "<program>" }    # 只断开
ris_dev_stop      { "name": "<program>" }                        # 真要停服务
```



```
ris_dev_programs  {}                                            # 找 id / name
ris_dev_debug     { "action": "open",  "name": "<program>" }    # 让用户在 IDE 里看到
ris_dev_debug     { "action": "start", "name": "<program>" }    # 40–55 s
ris_dev_debug     { "action": "status","name": "<program>" }    # attached=true / port
ris_dev_debug     { "action": "breakpoint_add", "name": "<program>",
                    "className": "cn.com.ris.cloud.model.ModelHelper", "line": 168 }
ris_dev_logs      { "name": "<program>", "lines": 120 }          # 配合日志看启动/请求
ris_dev_debug     { "action": "poll",   "name": "<program>" }    # 等命中（记 seq）
ris_dev_debug     { "action": "threads","name": "<program>" }
ris_dev_debug     { "action": "stack",  "name": "<program>", "threadId": "<id>" }
ris_dev_debug     { "action": "variables", "name": "<program>", "threadId": "<id>", "frameIndex": 0 }
ris_dev_debug     { "action": "step",   "name": "<program>", "kind": "over" }
ris_dev_debug     { "action": "resume", "name": "<program>" }
ris_dev_debug     { "action": "stop",   "name": "<program>" }    # 只断开
ris_dev_stop      { "name": "<program>" }                        # 真要停服务
```

典型节奏：`poll` 没事件就先给用户**发真实请求**（前端/接口）再 `poll`；命中后用 `threads → stack → variables` 定位，`resume` 继续；循环排查时保留断点、只 `poll since=<seq>`。

## 3.5 和 IDE 共享同一份调试状态（重要）

宿主只有一个 `debugSessions` 单例：**你的 `ris_dev_debug` 和用户在 IDE 里点的是同一个 JDWP 连接**。断点、挂起状态、事件队列、`seq` 都是共享的；你 `breakpoint_add` 的断点用户能看见，用户在行号上加的断点你也能看见。

因此**命中不一定是你的断点**：

- `poll` 返回的 `breakpoint`/`step` 事件现在带有 `payload.className` 和 `payload.line`（宿主用 `requestId` 回填），**先核对是不是你加的那个**；
- 不是你的：`stack`/`variables` 看到的是**用户那个断点所在线程**的栈，直接 `step` 会顺着用户的路径走。正确做法是 `resume` 或 `step {threadId: <你自己事件的 threadId>}`，然后继续 `poll since=<seq>`；
- 你的断点之后才命中时，事件会再出现一次（`requestId` 是你 `breakpoint_add` 返回的那个）；
- 用户手动 `⏵ 继续`/按 F8 也会推进同一个 VM —— 你拿到的 `seq` 跳变、或 `vmSuspended=false` 都属正常，不要当成"断点失效"。

另外：断点在 **detach/重启后会保留**（宿主把它转存成预置断点，下次 attach 自动装上）；`breakpoint_clear` 才是真清空。

## 3.6 默认静默：不要替用户弹界面

调试默认**静默进行**——`ris_dev_debug` 的任何 action（`state/start/breakpoint_*/poll/threads/stack/variables/step/resume/pause/stop`）**都不会打开或弹出 IDE**；只有 `action: "open"` 会。所以：

- **不要**「顺手 open」：除非用户说「给我看 / 打开工作台 / 我要看调试过程 / 显示日志」，才调 `ris_dev_debug {action:"open"}`（要看日志再加 `ris_dev_logs {..., "open": true}`）；
- 读日志默认带 `"open": false`（`ris_dev_logs` 默认会弹侧边栏日志）；
- 用户已经在开着工作台时**不用你 open**：它会自己跟着（别处命中断点会自动切项目、打开文件、高亮停住行）；
- 控制台 `▶ 启动`/`🐞 调试` 是用户的手动操作，走 UI；agent 负责静默的部分。

## 4. 在 IDE 里对应什么（人看到的东西）

- 侧边栏「RIS-IDE」tab：左上是工作空间目录树（整个 cwd，点文件即打开）、左下控制台（每个程序的 `▶ / ■ / 🐞 / ▤` = start / stop / debug / logs），右上是源码（**打开即可编辑**，`Ctrl/Cmd+S` 保存，未保存页签带 `*`，关闭会提示保存；源码用侧边栏渲染器，Java 有语法高亮），右下是调试 + 实时日志。
- 调试区工具行：`🐞 ⏹ ⏸ ⏵ ⤵ ⤷ ⤴ ⟳ ⊟`，分别对应 start / stop / pause / resume / step(over/into/out) / poll / 折叠。
- 源码左侧细栏是**断点栏**：双击加断点、点红点删断点（追加/删除的就是 `breakpoint_add` / `breakpoint_remove`）。
- 顶栏显示**工作空间路径**、检索框、`📄` 打开 `.dsh-ris-ide/config.json`、`⚙` 生成/更新配置、`⟲` 还原布局尺寸。

## 5. 用户问「怎么装这个技能」时

本技能随插件发布，可让用户二选一（也可直接执行）：

- 项目级（推荐，随仓库）：`<项目根>/.dsh/skills/dsh-ris-ide-debug/SKILL.md`
- 用户级（本机全局）：`~/.dsh/skills/dsh-ris-ide-debug/SKILL.md`

用工具安装（优先，幂等、会校验内容是否变化）：

```
ris_dev_skill { "action": "install", "target": "project" }   # 或 "user"
ris_dev_skill { "action": "status" }                          # 看装没装 / 是否过期
ris_dev_skill { "action": "show" }                            # 只读内容，不落盘
```

写入后 DSH 的 skills provider 会监听目录自动发现；若目录此前不存在导致没出现，重开一个会话再看技能列表。

**新会话自动检查**：插件在根 agent 启动（`agent/created`，`source: startup`，非 subagent）时会检查 4 个候选根：
项目 `.dsh/skills`、项目 `.agents/skills`、用户 `~/.dsh/skills`、用户 `~/.agents/skills`。
已有旧副本会先自动 `sync` 到当前插件内置版本；如果没有任何副本，插件会在该 agent 的系统提示里注入
「技能未安装」要求，必须先调用 `ris_dev_skill { action: "install", target: "project" }`
（用户明确要全局安装时用 `target: "user"`），安装完成后再继续 `ris_dev_*` 工作。

## 5.5 本地测试闭环（启动、就绪、日志、前端、代理）

1. **新会话先确认技能已安装**（见 §5）。技能缺失时插件会明确要求安装，不要跳过直接调 `ris_dev_*`。
2. **`start` 是异步的**：`ris_dev_start` 可能在编译/拉起阶段就返回；`ris_dev_status.running = true` 只代表进程存在，
   不代表服务可用。Spring 服务通常要 40–55 s 才 UP，前端 dev server 通常 1–2 s；用已知健康端点（如
   `curl http://127.0.0.1:<端口>/actuator/health`）或当前轮次日志里的启动完成行判断就绪，超时前不要重复启动。
3. **日志文件跨多次运行追加**：旧 run 的 `Started ...`、`exited ...`、`failed to start` 都会留在文件里。
   判断本次启动/退出必须只看最后一次 `--- <name> started <时间> ---` 之后的内容（或使用 `ris_dev_logs`），
   不要在整个日志文件上循环 `grep`/`tail` 并匹配旧行，否则会把上一次运行的结果误判成本次。
4. **前端不能只看页面 200**：启动 dev server 后至少经它发一个真实 API 请求验证代理。
   dev proxy 的 target 协议必须与后端一致：后端是 HTTPS 时 target 写 `https://...`（Vite 的 `secure:false`
   仅在 HTTPS 下解决证书问题）；把 `http://` 指向 TLS 端口会得到 400。
5. **灰度/版本路由**：如果后端按 header 或 query 选本地实例，本地请求必须带相同路由条件；不带时可能落到
   别的实例，前端页面正常但请求没有经过你启动的本机服务。验证时看**当前实例的日志/健康端点/可观察行为**，
   不要只凭页面打开成功。
6. **多模块/共享包构建**：业务服务常从 classpath 或本地 Maven/npm 包加载共享模块；只改源码或只编译当前模块，
   运行实例可能仍加载旧 jar/旧类。按项目构建约定更新本地包，或让自定义 `startCommand` 前置本地
   `target/classes`；再用新增日志/断点/可观察行为确认实际加载的是新代码，不要只凭“重启过了”。
7. **进程卫生**：停止/重启一律用 `ris_dev_stop` / `ris_dev_restart`（整组进程，端口才能释放），
   不要手工 kill 占用端口的子进程；同时跑多个 Java 服务前先看 §0.2 的内存预算，测试完停掉不用的服务/前端。

## 6. 失败速查

| 现象 | 先查 |
|---|---|
| `start` 秒退 | `ris_dev_logs { lines: 120 }` 的尾巴（编译错/端口占用/缺环境） |
| `start` 报「内存不足 / not enough memory」 | `MemAvailable < 1 GiB` 被护栏拒绝：先 `free -h`，停服务或降并发（§0.2） |
| 多开后变慢 / 服务无声消失 | 疑似 oom-killer：`dmesg \| tail -20`；减并发、停 ego/vite，或按 §0.2 降档 |
| 调试启动报「缺占位符」 | 该程序的 `startCommand` 要带 `${JDWP_ARGS}`（§0.1） |
| 改了 `jvmArgs` 但内存没变 | 该程序有自定义 `startCommand`：`jvmArgs` 被绕过，要改命令内联 flags（§0.1） |
| `not-attached` | 先 `status`；`start` 没完成就调 step/poll 会这样 |
| 断点不命中 | 类名是否全限定、行号是否可执行行、类是否已加载（未加载会等 `ClassPrepare` 30 s） |
| 端口被占 | 用 `ris_dev_restart`（整组进程信号），不要手 `kill` |
| 前端程序 | 没有 JVM：只能 `start/stop/logs`，`debug` 只对 Spring |
| `running=true` 但接口不可用 | 进程存在 ≠ 服务就绪：等健康端点/当前轮次日志（Spring 约 40–55 s） |
| 等待脚本把旧日志当本次结果 | 日志跨 run 追加：只看最后一次 `--- <name> started ... ---` 之后的内容 |
| 前端页面 200 但 `/api` 400/502 | 检查 dev proxy target：HTTPS 后端不能写成 `http://`，并核对实际端口 |
| 改了共享模块但服务行为没变 | 运行实例可能仍加载旧 jar/旧类：更新本地包/classpath，并验证实际加载来源 |
