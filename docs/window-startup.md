# 行场恢复面板 · 窗口启动步骤

本文件只说明如何打开**广播信号面板窗口**。命令行工具（`bin/line-recovery.js`）
仅用于离线生成、解析与核对，是辅助手段，不是主入口。

## 方式一：本地静态服务器（推荐）

在仓库根目录 `/workspace` 下执行：

```bash
npm start
# 等价于：node bin/serve.js --port 5173
```

终端出现：

```
行场恢复面板: http://localhost:5173/
文档:        http://localhost:5173/docs/line-recovery.html
```

然后在浏览器打开 <http://localhost:5173/> ，即可看到面板窗口。

- 端口被占用时换端口：`node bin/serve.js --port 8080`，再打开
  <http://localhost:8080/>。
- 停止服务器：在运行 `npm start` 的终端按 `Ctrl+C`。
- 服务器零依赖，仅用 Node 内置 `http`/`fs`；要求 Node ≥ 18。

## 方式二：直接双击 / 打开 HTML（无构建、无服务器）

面板是纯静态页面，所有模块通过相对路径 `<script src="../shared/*.js">`
加载，不使用 ES Module、不需要构建：

- 文件管理器中双击 `app/index.html`；或
- 浏览器地址栏输入 `file:///workspace/app/index.html`。

> 若个别浏览器对 `file://` 下的脚本有限制，请改用方式一。

## 打开后的操作步骤

1. 左侧“信号时序与输入”选择格式（625/50、525/60、525/59.94、625/25 逐行）、
   场序标志、帧数、分包大小、每回调字数、截断词数、循环接收。
2. 需要核对异常判定时，在“异常注入”选择异常类型 / 场槽 / 行号，
   或填写场标志翻转槽、内容错帧槽。
3. 点击 **开始接收**：面板按“分包大小 × 每回调字数”真实推进分层解析状态机，
   回调分包大小不影响像素结果。
4. 接收过程中可 **暂停**、**单步回调**、**清空结果**；底部时间线选帧，
   键盘 `←/→` 切换帧。
5. 右侧查看：
   - **重建画面**：真实解码帧，未收到行为深色，异常行染色，未知场/矛盾红标；
   - **行场标记**：两场切换，逐 30 行抽样显示显示行/真实行号、六点有效区采样、
     有效像素覆盖比例；
   - **同步分层状态**：WordStream → SyncMarker → LineLock → FieldLock →
     FramePublisher 五层的实时阶段、残量未决状态与行场/视频异常计数；
   - **异常与判定**：每条异常带字位置、类别、严重级与中文说明。

更改信号时序（格式/场序/帧数/分包等）后，点击 **应用到下次接收** 或直接
重新 **开始接收**，面板会用重构后的分层模块重建信号并继续显示行场标记与
重建视频；循环接收开启时会连续生成下一批。

## 启动前自检（可选）

```bash
npm test        # 27 项系统测试 + 16 项分层契约/差分测试 + 浏览器加载冒烟
npm run selftest
```

若测试全绿但页面空白，先确认浏览器控制台（F12 → Console）没有
`404` 或 `... is not defined`；本仓库页面依赖 `shared/` 下
`protocol.js / frame-source.js / signal-generator.js / sync-catalog.js /
word-stream.js / sync-marker.js / line-lock.js / field-lock.js /
frame-publisher.js / parser.js` 与 `app/app.js`，从 `app/index.html`
以相对路径加载，移动文件时需保持目录结构。

## 终端辅助用法（不替代窗口）

```bash
node bin/line-recovery.js gen --format 625-50 --frames 2 -o clean.bin
node bin/line-recovery.js parse clean.bin --chunk 333
node bin/line-recovery.js dump-row clean.bin --slot 1 --line 400
```

终端只输出统计、帧/场摘要、异常分类与采样；行场恢复的可视化操作始终在
浏览器面板窗口内完成。
