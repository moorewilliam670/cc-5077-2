# 行场恢复面板

从连续字流中识别行、场与有效图像区，重建真实帧序列供显示。

## 图形入口（主要方式）

```bash
npm start
# 打开 http://localhost:5173/
```

或直接双击 `app/index.html`（无构建步骤，零依赖）。

面板功能：

- **信号时序与输入**：选择 625/50、525/60、525/59.94、625/25 逐行；
  设置场序标志（奇场先发 / 偶场先发）、帧数、分包大小、每回调字数、截断词数、循环接收。
- **开始接收 / 暂停 / 单步回调**：按“每回调字数”推进真实解析状态机，分包改变不影响像素结果。
- **异常注入**：合法标记错位、行号错误、场标志错误、FVH 损坏、整组同步缺失、提前 EAV，
  以及场级缺陷（场标志翻转槽、内容错帧）。
- **重建画面**：真实解码出的帧；未收到的行为深色，异常行/未知场有标记；
  底部时间线可选帧，键盘 ←/→ 切换。
- **行场标记**：逐行抽样显示帧内显示行、真实行号、六点有效区采样与有效像素宽度占比；
  两场切换查看，场号、行计数与画面位置同时呈现。
- **异常与判定**：每条异常带字位置、类别、严重级与中文说明；
  场序矛盾时显示两种配对与运动边界结论。

## 命令行（辅助方式）

```bash
# 生成信号（带行号、场标记、可控截断与异常）
node bin/line-recovery.js gen --format 625-50 --frames 2 -o clean.bin
node bin/line-recovery.js gen --format 625-50 --frames 2 \
  --anomaly line-number-wrong:0:100 --flag-flip 0 --content-skew 0:3 -o bad.bin

# 解析并核对行场/时间/异常
node bin/line-recovery.js parse clean.bin --chunk 333
node bin/line-recovery.js parse bad.bin --json

# 抽查某场某行的恢复像素
node bin/line-recovery.js dump-row clean.bin --slot 1 --line 400
```

`gen` 选项：

| 选项 | 说明 |
| --- | --- |
| `--format` | `625-50` / `525-60` / `525-59.94` / `625-progressive` |
| `--frames` | 生成帧数 |
| `--field-order` | `odd-first` / `even-first` |
| `--anomaly kind:field:line[:x]` | 注入行级异常 |
| `--flag-flip 0\|1` | 翻转该场槽全部字的 F 场位（场序矛盾） |
| `--content-skew slot:frames` | 该场槽内容取自偏移若干帧之后（运动边界断裂） |
| `--truncate N` | 截断到 N 个词 |
| `-o` | 输出文件 |

## 测试

```bash
npm test          # 27 项系统测试（像素真值、时间、分包、场序、异常、截断）
npm run selftest  # 命令行内置自检
```

## 文档

- 协议与算法细节：[docs/line-recovery.md](docs/line-recovery.md)
- 图形入口说明页：[docs/line-recovery.html](docs/line-recovery.html)

## 目录

```
app/          浏览器面板（HTML/CSS/JS，无构建）
shared/       协议、测试图、信号生成器、解析状态机（浏览器 / Node 共用）
bin/          CLI 辅助工具与静态服务器
test/         系统测试
docs/         说明文档
```
