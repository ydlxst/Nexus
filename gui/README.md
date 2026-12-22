# 连通桥图形化设置面板（gui.cmd）

两段式结构：极简托盘常驻 gui\bridge-tray.exe + 按需拉起的设置窗口 gui\bridge-gui.ps1。

- 双击 C:\Nexus\gui.cmd：启动托盘程序，右下角出现蓝色桥图标，并立刻打开一次设置窗口。gui.cmd --tray-only 只驻留托盘。
- 托盘已在运行时再次双击 gui.cmd：不会多出图标，而是唤醒已有托盘，打开或置前设置窗口。
- 托盘左键单击、双击或右键「设置」：设置窗口已打开则置前（左键/双击内置防抖，避免双击触发两次），否则临时拉起 powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File C:\Nexus\gui\bridge-gui.ps1。
- 设置窗口点右上角 X：直接退出 powershell.exe，释放界面内存；托盘继续常驻，桥继续运行。
- 托盘右键「关闭」：确认后先关闭设置窗口（如有），再优雅停止 bridge.js（发送 Ctrl+C，桥先保存状态再退出，超时才强制结束），若存在 supervise.ps1 进程或其计划任务则一并停止 / 暂停，然后移除托盘图标并退出。绝不关闭或重启 QQ。之后在设置窗口点「启动桥进程」会恢复被暂停的计划任务。
- 设置窗口只读写 bridge\config.json 与 bridge\state\quota-guard.json（原子写入、UTF-8 无 BOM、保留其他字段），改动由桥按文件修改时间自动热生效；不修改 bridge\src\*.js。
- 额度保护按钮直接调用 bridge\src\quota-guard.js on/off，与 quota-guard.cmd 行为一致；重新「开启」时截止时间默认为下一个周一 00:00（UTC+8）。
- 暂停方向取值与桥一致：both（双向）、push（只暂停推送）、send（只暂停发送）。
- 重新编译托盘：C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:winexe /optimize+ /win32icon:bridge.ico /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Management.dll /r:Microsoft.CSharp.dll /out:bridge-tray.exe bridge-tray.cs

## 每 7 天自动清理缓存和日志（按电脑日历）

- 开关在设置面板「一键开关」页，默认开启。开关和记录独立存放在 bridge\state\auto-clean.json（enabled、intervalDays、lastCleanDate），不写 config.json。文件不存在时由托盘初始化为 enabled=true、intervalDays=7、lastCleanDate=今天，首次不清理。
- bridge-tray.exe 以北京时间（UTC+8）为准：启动时核对一次；之后每天早上 08:00 核对一次，启动当天不重复；睡眠唤醒后若已是新的一天且过了 08:00 且当天未核对，则补核对一次。不再每 30 分钟轮询。
- 只有 enabled 为 true 且 今天日期 - lastCleanDate >= 7 天时，托盘才临时拉起 runtime\node.exe gui\clean-cache.js，清理完自动退出；未到期或关闭时不启动任何清理进程。
- 清理范围：bridge\logs 里日期早于今天的 bridge-YYYY-MM-DD.log；bridge\inbox 里修改时间超过 7 天的缓存文件；bridge\tmp 里超过 7 天的文件；bridge\state 里超过 1 天的 *.tmp 残留。
- 永不删除：当天日志、quota-guard.json、auto-clean.json、pending.json、pending 引用的 inbox 文件、media-state.json 的 keep 清单文件、bridge\keep、extras-data\stickers 表情库、delivered.json 等状态文件、备份目录。被占用的文件跳过，不报错。delivered.json 不存在时保留旧日志（桥会用日志恢复去重记录）。

## 托盘与桥启动绑定、桌面快捷方式

- bridge-tray.exe 启动时（包括 --tray-only 和被再次唤醒前的首次启动）检查本目录所属的 bridge.js 是否在运行：没在运行就按 start.ps1 的 Start-Bridge 同样方式后台启动 runtime\node.exe src/bridge.js（工作目录 bridge，无窗口）；已在运行则不重复拉起。判断只认本 root 下的桥：命令行含完整路径 <root>\bridge\src\bridge.js，或命令行为相对路径 src/bridge.js 且该进程当前目录是 <root>\bridge。绝不启动、关闭或重启 QQ，也不调用 start.cmd。
- 托盘右键「关闭」行为不变：确认后优雅停止 bridge.js 并退出托盘，不碰 QQ。
- start.cmd 在 start.ps1 执行完（桥已拉起）之后、pause 之前，顺带执行 start "" "%~dp0gui\bridge-tray.exe" --tray-only，静默驻留托盘；托盘已在运行时只会唤醒已有实例，不会多开。
- gui\bridge.ico：蓝色圆角小桥图标，含 16/20/24/32/40/48/64/128/256 多种尺寸，编译时用 /win32icon 嵌进 bridge-tray.exe。
- 桌面快捷方式「连通桥.lnk」：目标 C:\Nexus\gui\bridge-tray.exe，工作目录 C:\Nexus，图标 C:\Nexus\gui\bridge.ico，双击即驻留托盘、打开设置窗口，并确保桥已启动。
- 测试参数：bridge-tray.exe --bridge-status 只把本 root 的桥进程号写到 <root>\bridge-ensure-result.txt；--ensure-bridge 执行一次「确保桥已启动」并记录结果，不驻留托盘。

## 名称

- 正式名称 Nexus，平常简称「桥」。界面显示名已改为 Nexus：设置面板窗口标题「Nexus · 设置面板」、左侧大标题「Nexus」（副标题仍为「Bridge 设置面板」）、托盘悬停提示「Nexus」、托盘相关弹窗标题与「关闭」确认框中的「Nexus」。
- 内部路径和文件名（C:\Nexus、bridge.js、bridge-tray.exe 等）保持不变。
- 桌面快捷方式为「Nexus.lnk」，备注「Nexus（连通桥）设置面板与托盘」。

## 界面风格

- 设置面板调整为极简浅色黑白卡片风格（白底卡片、细边框、胶囊按钮、开关拨片、圆角下拉框/列表/细滚动条、白底日志面板），左侧品牌图标与 `gui\bridge.ico` 一致；全部功能、开关与文案保持不变。
- 托盘新增左键单击唤出或置前设置窗口，右键菜单（「设置」/「关闭」）不变。
