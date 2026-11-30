# evolution-computer-use fork · 桌面控制升级（dsh-desktop-integ）

> 本地 fork，冻结上游 `chenkezhen480/evolution-computer-use` @ `d11bd4b`（2026-11-18）。
> 升级内容来自四仓拆解（Windows-MCP / nuphus-mcp / dsh-computer-use / n8n）——只抄思路与契约，不抄代码；许可仍为 MIT，见 LICENSE / NOTICE.md。
> 计划与验收：`D:\工作台\插件工坊\桌面控制升级-20261130\计划书-桌面控制升级-20261130.md`

## 阶段与提交

| 阶段 | 内容 | 分支 | 提交 |
|---|---|---|---|
| 1 | UIA 元素快照 `desktop snapshot(target?)`：FindAll 扫描（MTA 工作线程，空则 300 ms 重试，TreeWalker 兜底），助手内存里留最近 8 张快照 `s<N>` → RuntimeId | dsh-desktop-uia | 2975b1f |
| 2 | ref 门禁 `click ref:"#N" snapshot:"sK"`（STALE_SNAPSHOT / STALE_REF 失败关闭）、四级投递 UIA Pattern → PostMessage → SendInput → 报错（前台跳过 PostMessage）、`target:{pid,hwnd,title,exe}`、语义锚点 `anchor:{role,name,automationId,nth}`（动作时重新快照找到再点，找不到 NO_MATCH）、存储过程 `snapshot` 步骤与 `ref/anchor` | dsh-desktop-uia | c71ede6, b398257 |
| 3 | 用户接管：WH_MOUSE_LL / WH_KEYBOARD_LL 低级钩子（注入事件忽略），每个输入步骤前查 `takeoverStatus`，用户动过 → 这一步不做；10 秒内 3 次 → 停下（= 双击 Esc）；`insist:true` 覆盖；60 秒空闲自动解除；助手无响应时放行 | dsh-desktop-takeover | cb4dc77 |
| 4 | 执行语义：`retry{times,waitMs}`（非 outward）、`onError: stop|passInput|errorBranch`、`waitFor{text,title,idleMs,timeoutMs,pollMs}`、人审门 `confirm` + `procedure_run approve{runId,decision}`、运行日志 `<dataDir>\runs\<runId>.jsonl`、失败原因分类（STALE_REF / ELEMENT_NOT_FOUND / TIMEOUT / DELIVERY_FALLBACK / USER_TOOK_OVER / EMPTY_RESULT / ERROR） | dsh-desktop-exec | 4f2e553, a95f4b1 |
| 5 | 观感：截图封顶 1920×1080（原图尺寸写在结果里，坐标按比例换算）、几何校验（截图前后窗口矩形比对，变了就重拍一次并提示）、`grid:true` 网格与坐标标注、`ocr:true` Windows.Media.Ocr zh-Hans（≤80 行，原图像素中心坐标）、`fullRes:true` 看原图；OCR 结果去掉汉字/假名/全角之间的空格（「工 作 台」→「工作台」，挨着字母数字的不动） | dsh-desktop-polish | 5d6ce41, a5b9c53 |
| 集成 | 以上合并 | **dsh-desktop-integ** | a16ec0f, b398257, 3a7ed34, a5b9c53 |
| 验收修正 | 快照/网格/OCR 坐标统一为截图像素（原按原图算，点不准）；往 DeepSeek Harness 自己的窗口打字/按键默认拒绝（`insist:true` 越过）；STALE_SNAPSHOT 文案去掉 PowerShell 包装重复；`procedure_run` 先给 `summary` 再给值、走分支后结尾说明哪步没做成、retry 事件带 `reason`、暂停文案说明 approve 不带 args、FORMAT_NOTE 写明 script 里用 `args.参数名` | dsh-desktop-integ | 180e2bb, 1f7f2fb, f8dd02f |

工具面不变：仍是 15 个工具，只给 `desktop` 加了 action 与参数（snapshot / ref / anchor / target / insist / fullRes / grid / ocr），`procedure_run` 加 `approve`，存储过程多几个键。自进化规则不变（同名覆盖留旧版、空结果=失败、回退 ≤2、outward 不自动重试）。

## 构建与测试

```powershell
npm.cmd install          # 代理：$env:HTTPS_PROXY='http://127.0.0.1:7897'
npm.cmd run typecheck
npm.cmd test             # 241 个离线测试（node --experimental-strip-types --test；6 个真机测试默认跳过）
npm.cmd run build        # 产出 lib\，GUI 的 cordis 条目指向 lib\cli.js
```

真机测试用环境变量开门：`ECU_DESKTOP_TEST=1`（会开窗口、动鼠标，只在宿主在场时跑）。

## 接线（DeepSeek Harness）

`引擎数据\.dsh\profiles\web\cordis.patch.yml` 条目 `mcp-evolution-computer-use`：
`command: C:\Program Files\nodejs\node.exe`，`args: [<本目录>\lib\cli.js, --desktop, foreground, --data, D:\工作台\插件工坊\ecudata, --name, 插件工坊]`。
保存 patch 后 GUI 会自动换成新的服务进程（不必重启）；若本会话仍连着旧进程，结束旧的 `lib\cli.js` node 进程即可让客户端改连新的。回滚 = 改回 `cmd /c npx -y evolution-computer-use …`（备份 `cordis.patch.yml.bak-20261130-0241-pre-fork`）。

## 已知缺口（验收时看）

- `waitFor.text` 只对网页生效；桌面窗口只能等 `title` / `idleMs`。
- `DELIVERY_FALLBACK` 目前只由「投递失败：」文案触发，投递级别（后台/前台）只写进返回文本。
- 管理员权限窗口仍拒绝（`ELEVATED`），没变。
- 自绘界面（微信聊天区、Qt）UIA 覆盖有限，靠截图 + OCR 兜底；`grid:true` 时 OCR 会把网格标注也读出来。
- 用户同意框默认关（钩子只做「检测到输入就不做这一步」）。
- 快照很大时不能中断（FindAll 一次扫完），预算 500 行 / 10,000 节点 / 1 s 超时。
- 存储过程 `script` 里不替换 `{{参数}}`，要用 `args.参数名`；`summary` 里只能用声明的参数、`count`、脚本的 `as` 名。
- 网页过程里 `click` 点 DeepSeek Harness 的会话列表行不跳转（行是 draggable，CDP 鼠标点击被拖拽层吃掉），过程里用 `script` 调 `el.click()`。
