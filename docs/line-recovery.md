# 行场恢复：协议、状态机与判定说明

## 1. 信号词格式

每个采样是一个 little-endian `uint32`，字段布局：

| 位域 | 名称 | 含义 |
| --- | --- | --- |
| 31..29 | `tag` | 1=SAV，2=EAV，3=消隐/辅助，4=有效像素 |
| 28..19 | `lineNo` | 帧内行号（0..624） |
| 18 | `field` | 场标志位 F（0=偶场，1=奇场） |
| 17..8 | `x` | 行内采样序号（0..863） |
| 7..0 | `payload` | SAV/EAV 前 3 词为 `FF 00 00`，第 4 词为 FVH；像素为 8bit 亮度；消隐为辅助数据 |

每行结构：

```
SAV(4 词)  [消隐采样 + 有效像素采样]  EAV(4 词)
```

## 2. 同步标记与合法性

SAV/EAV 各 4 词，形成一个自校验的同步组：

1. 前 3 词载荷固定为 `FF 00 00`；
2. 4 词标签相同（SAV 或 EAV）；
3. 4 词的行号、场位一致；
4. 采样序号连续（SAV 从 x=0 起，EAV 从行末 x0 起）；
5. 第 4 词为合法 FVH 半字节。

FVH 编码表以 `(F<<3)|(V<<2)|(H<<1)` 为索引，奇数位为干扰码（合法码最低位恒为 0）。
`F` 为场、`V` 为消隐、`H` 区分 SAV/EAV。解析器用前 3 条定位同步组，用 FVH 判断
H 位是否一致、F 位是否与字内场位一致。

**位置只用于合法性判断，不用于切块。** 若 SAV 出现在 x≠0，或 EAV 出现在行末之外，
它仍是合法同步码，但会被记为“合法标记、异常位置”（`misplaced-sav` / `misplaced-eav`），
样本数据不被丢弃。这满足“不把合法标记当作普通数据、也不静默吞块”的要求。

## 3. 分层解析架构与契约

解析器按“字流缓存、标记识别、行场累计、像素发布”拆成五个独立层，
回调分包只作用于最底层的字流缓冲，**不再决定状态机边界**：

```
pushBytes/pushWords
   │
   ▼
WordStream   shared/word-stream.js   字节/词残量跨回调保留，切出完整词序列
   │  4 词窗口
   ▼
SyncMarker   shared/sync-marker.js   无状态判定 SAV/EAV 同步组（SyncMark 契约）
   │  SyncMark + 普通词
   ▼
LineLock     shared/line-lock.js     行锁定：SAV 开行 / EAV 收行，多数票校正
   │  LineRecord（可消费数据）
   ▼
FieldLock    shared/field-lock.js    场锁定：行号槽累积为 Field，相邻异槽配对队列
   │  FieldRecord / Pair
   ▼
FramePublisher shared/frame-publisher.js  运动边界、交织渲染、呈现时间、Frame 发布
```

`shared/parser.js` 是装配门面与**兼容适配层**：`FieldParser` / `parseBytes` /
`ANOMALY_INFO` / `formatTimecode` / `hashLuma` 等旧入口签名与行为冻结，
旧调用方（`bin/line-recovery.js`、`test/run-tests.js`、`app/app.js`）无需改接；
新的重建入口可用 `createRecoveryPipeline()` 按层直接驱动，或用
`ParserMod.LAYERS.create*` 单独装配任一层。

### 3.1 层间契约

| 层 | 输入 | 输出契约 | 未决状态 |
| --- | --- | --- | --- |
| WordStream | `pushBytes/Uint8Array`、`pushWords/Array` | 同步组回调 `onSync(sync, firstWord)`；普通词 `onWord(word)`；`flush()` 返回尾词 | `status()`：`carryWords`、`byteRemain`、`pendingMarker` |
| SyncMarker | `seq, i` 4 词窗口 | `SyncMark { tag,lineNo,fieldBit,x0,fvh,hOk,fOk,v,positionOk }` 或 `null` | 不足 4 词/前导不符返回 `null`，不确认标记 |
| LineLock | `handleSync(sync,word)`、`feedWord(word)` | `onLineRecord(LineRecord)`：行号/槽/场位/像素阵列/有效掩码/问题列表 | `status()`：`phase=line-open`、当前行同步坐标、孤儿突发 |
| FieldLock | `accumulateLine(LineRecord)`、`finish()` | `publisher.consumeProgressive/consumePair/emitUnknown` | `status()`：当前槽/行数、配对队列长度与槽位 |
| FramePublisher | `Field`（含 `lines: Map<lineNo,LineRecord>`） | `Frame`（luma/valid/checksum/时间/场摘要/诊断/问题） | `status()`：已发布帧数、`presentationTicks` |

异常码目录与上报器在 `shared/sync-catalog.js`（`ANOMALY_INFO`、
`SYNC_PHASE`、`createReporter`）。各层只通过 `reporter.record(code,detail,ctx)`
落异常；字位置 `wordIndex` 由门面按旧实现同一时序推进（处理同步组时取
**组首词位置**，处理完再前进 4），保证异常轨迹可逐字比对。

### 3.2 行锁定与场锁定是独立状态

对照过两种实现后选定“独立状态”：旧单体把行状态 `_line` 嵌套在场累积
`_field` 的隐式驱动里（槽切换、重复行、行收尾互相耦合）。现在：

- **LineLock 不知道场槽配对**：它只把一行采样累计成 `LineRecord`，行号
  属于哪个场槽由 `protocol.fieldIndexOfLine` 在收行时计算并写入 `slot`；
- **FieldLock 不解析同步字**：它只消费 `LineRecord`，按 `slot` 切换/累积，
  重复行触发场重建，异槽相邻场进入配对队列；
- 两层各自有 `status()`，面板“同步分层状态”逐行显示，未收齐同步字时
  WordStream 明确停在 `pending-marker`，不会把残词伪装成已确认标记。

跨包标记（同步组被任意分包切断）由 WordStream 的 `carry`（≤3 词）与
字节残量（≤3 字节）拼接保证；**固定尺寸切帧没有被包装成新的解析层**——
不存在按固定字节数切帧的逻辑，帧边界始终由 SAV/EAV 与场配对决定。

### 3.3 半行同步丢失与时间参考不跳代

测试 `test/layers.test.js` [B] 注入“删除某场某行 SAV 整组 + 其后 3 个采样词”
的半行同步片段（`cutHalfLineSync`）。后果被如实记录为
`orphan-data / eav-without-sav / line-order-jump / incomplete-field /
pixel-count-mismatch`，目标显示行在该帧无有效像素（575 有效行）。

时间基在 `FramePublisher` 内只按**实际发布帧数**累加 `presentationTicks`
（每发布一帧 +1 个帧周期，未成帧的单场也占一个周期），与行号、场槽、
同步是否丢失无关。因此片段恢复后：

- 发布帧时间严格为 `0 / 40 / 80 ms`（625/50），不跳代、不按信号行号重锚；
- 恢复后首场（片段第 2 个发布帧）的 `checksum` 与**干净信号同一帧**完全
  相同（黄金证据中均为 `8852e608`）；
- 1/2/3 字节碎分包重放结果与整段一致。

## 4. 增量解析状态机（行为契约）

`FieldParser` 只暴露 `pushBytes` / `pushWords` / `flush`：

- **跨回调状态**：不足一个同步组的尾字（≤3 字）保存在 `_carry`；不足一个词的
  字节保存在 `_bytes`。因此任意字节切分、任意分包都得到相同结果（测试覆盖
  1/3/7/16/997/65536 字节分包与“同步组中间切断”）。
- **无同步组匹配**：单字进入 `_feedWord`，按字内行号/场位/位置归档；
  连续的无同步字按“orphan”突发上报，并统计其中像素数，而不是直接删除后
  假定剩余一定成帧。
- **行**：SAV 开行，EAV 收行。行内像素按列写入 `samples/valid`；
  消隐样本计入 `blankWords`，不进入图像。
- **值冲突**：行号/场位以像素字的多数票为准，与同步字不一致时记
  `line-number-mismatch` / `field-flag-mismatch`；随后仍用多数值继续，
  因此单行同步错误不会污染整帧。
- **V 位**：与“该行是否在有效区内”交叉校验（`vbit-mismatch`）。
- **采样序号**：行内不连续记 `sample-position-gap`；有效区出现消隐记
  `blank-in-active`；有效区外出现像素记 `pixel-outside-active`。

## 4. 行与场、有效区

格式表（`shared/protocol.js`）给出每条时序的字段：

| 格式 | 行/帧 | 采样/行 | 有效 x | 有效行 | 场范围 | 有效行起点 |
| --- | --- | --- | --- | --- | --- | --- |
| 625/50 | 625 | 864 | 132..851 | 576（288/场） | [0,312],[313,624] | [23,336] |
| 525/60 | 525 | 858 | 122..841 | 480（240/场） | [0,262],[263,524] | [21,283] |
| 525/59.94 | 525 | 858 | 122..841 | 480 | 同上 | 同上 |
| 625/25 逐行 | 625 | 864 | 132..851 | 576 | [0,624] | [23] |

行号落在哪个场范围，就归属哪个场槽；`frameRowFor` 给出交织后的帧内显示行：
偶场占偶行、奇场占奇行，逐行格式直接取行。有效区判定同时要求
“行在场有效行区间内”且“采样在有效 x 区间内”。

场累积器记录：行数/期望行数、有效行数、行号跳变、场标志多数、有效像素计数、
消隐样本计数、行问题列表。完成后检查完整性（行数比例）、有效行数与格式一致。

## 5. 场配对与场序矛盾

- 相邻异槽场配对。**标志不矛盾**时直接交织成帧，记录两种映射都指向同一结果。
- **标志矛盾**（两场自称同一场，或与行号槽位不符）时：
  1. 记录 `field-order-conflict`，在帧记录中**同时保留 natural 与 swapped 两种配对**；
  2. 用**运动边界**判断两场是否属于同一帧：
     - 交织时，两场在同一“场内行号” r 上垂直相邻（偶场第 r 行在奇场第 r 行上方）；
     - 计算跨场差分 `cross` 与同场内相邻行差分 `same`；
     - `score = cross / (same + 0.5)`，同时要求 `cross` 绝对值不过大；
     - 若 `score ≤ 2.2` 且 `cross ≤ 60`，判为**交织**（`chosenMapping = unresolved`，
       两种配对仍保留，因为标志本身无法裁决顺序）；
     - 否则记 `motion-ambiguity`，两场分别输出为**未知场**（`kind = 'unknown-field'`）。
  3. 两种配对的具体得分、top/bottom 场槽都写入 `frame.pairings` 供审计。

运动指标有意设计为**与交织顺序无关**：交换哪一场占偶行，垂直邻接对集合不变。
顺序只能由场序标志表达；标志矛盾时无法从画面裁决，因此保留两种配对并把结论
降级为“由运动边界决定是否交织”。

## 6. 呈现时间

帧时间以帧为单位累计：第 i 帧时间 = `i * frameRateDen / frameRateNum` 秒。
59.94 使用 30000/1001，避免逐帧四舍五入漂移。每输出一帧推进一个帧周期
（隔行两场合为一帧）。未成帧的单场也占一个帧周期，保证时间线单调。

## 7. 测试图与可观测性

测试图由真实运动构成：

- 平滑底图 + 竖直平移的运动纹理 + 缓慢运动的圆点 → 场间内容不同，
  合场连续/断裂可测；
- 左上场标记（奇场亮、偶场暗）；
- 右侧 8 位行码（逐行不同）→ 行映射错误可见；
- 底部帧号条 → 呈现时间可核对。

`npm test` 依次运行三套测试（共 27 + 16 项断言组 + 浏览器冒烟）：

- `test/run-tests.js`（27 项系统测试）：
  - 恢复像素与生成器真值逐像素一致；
  - 帧时刻序列（含分数帧率）；
  - 分包/字节切分不变性、跨向步组边界拼接；
  - 场序矛盾时两种配对保留且运动边界判定正确（相邻 → 交织，错帧 → 未知场）；
  - 合法标记错位不吞像素、行号错误被多数票纠正、FVH 损坏/同步缺失/EAV 提前均被追踪；
  - 消隐与有效像素分离；截断保留已解析内容；
  - 测试图可区分错误场→行映射。
- `test/layers.test.js`（16 项分层契约测试）：
  - 五层工厂可独立装配，层间契约字段完整；同步字未收齐时返回 `null` 并暴露
    `pendingMarker` 未决状态；`syncLayerStatus()` 阶段随推进迁移；
  - 行锁定与场锁定独立（行层在不接场层时仍产出全部 `LineRecord`）；
  - **半行同步丢失**：时间 `0/40/80ms` 不跳代、恢复帧校验与干净同帧一致、
    碎分包等价、异常轨迹如实；
  - **重构前后差分等价**：逐场景比对 `test/evidence/golden-traces.json`
    （由 `test/capture-evidence.js` 从重构前提交 `de5ee60` 的旧解析器采集），
    覆盖像素全量 FNV 指纹、帧契约、统计、异常轨迹（含字位置）与**逐推送步
    字消费轨迹**（分包字节数、`_wordPos`、残词/残字节、已发布帧数）；
  - 旧入口 `FieldParser/parseBytes` 与 `createRecoveryPipeline` 结果一致；
    异常目录完整、状态快照与实际输出自洽（契约不允许伪报）。
- `test/browser-smoke.js`：在 Node `vm` 中按 `app/index.html` 顺序加载全部
  UMD 模块（走浏览器全局分支），用最小 DOM 桩初始化 `app.js` 并驱动
  “开始接收 / 单步 / 帧导航”，捕获浏览器全局导出名与接线回归。

重新采集黄金证据（需要先从 `de5ee60` 抽出旧 `shared/parser.js` 及其依赖到
独立目录）：

```bash
git show de5ee60:shared/parser.js > /tmp/line-recovery-old/parser.js
cp shared/protocol.js shared/frame-source.js shared/signal-generator.js /tmp/line-recovery-old/
node test/capture-evidence.js /tmp/line-recovery-old
```

## 8. 异常代码

| 代码 | 级别 | 说明 |
| --- | --- | --- |
| `invalid-fvh` | error | 同步码 FVH 非法 |
| `fvh-field-mismatch` | warning | FVH 场位与字场位不一致 |
| `fvh-h-mismatch` | error | FVH H 位与 SAV/EAV 不符 |
| `sav-before-eav` | error | 上一行未收到 EAV 即出现新 SAV |
| `misplaced-sav` / `misplaced-eav` | warning | 合法同步码出现在异常位置 |
| `eav-without-sav` | error | EAV 之前没有 SAV |
| `line-number-mismatch` | warning | 同步行号与像素行号不一致 |
| `field-flag-mismatch` | warning | 同步场标志与像素场标志不一致 |
| `line-out-of-range` | error | 行号超出所选时序范围 |
| `line-order-jump` | warning | 场行号不连续 |
| `duplicate-line` | error | 同一场内重复行号 |
| `vbit-mismatch` | warning | V 消隐位与行位置不符 |
| `pixel-outside-active` | warning | 像素出现在有效区之外 |
| `blank-in-active` | warning | 有效区出现消隐样本 |
| `sample-position-gap` | warning | 行内采样序号不连续 |
| `short-line` | error | 行有效像素不足（提前 EAV） |
| `orphan-data` | error | 无同步标记的数据 |
| `truncated-bytes` | warning | 输入末尾残留不足一个字 |
| `incomplete-field` | warning | 场行数不足 |
| `missing-field` | error | 缺失互补场 |
| `field-order-conflict` | warning | 两场场序标志矛盾 |
| `motion-ambiguity` | warning | 运动边界无法确认合场 |
| `pixel-count-mismatch` | warning | 有效像素计数与格式不符 |
| `unexpected-sync-payload` | warning | 同步组载荷不符 |

## 9. 设计取舍

- **标记驱动，而非字节切块**：同步组定位依赖前导码与 FVH；位置只用于判定
  是否合法，不用于分块。这样既能发现“合法标记在异常位置”，也满足“不能只按
  固定字节数切块而忽略同步”。分层后 WordStream 只缓冲残量，不存在固定尺寸
  切帧层。
- **回调分包不决定状态机边界**：任意 `pushBytes`/`pushWords` 切分只改变
  WordStream 的残量拼接时机；SyncMarker 无状态，LineLock/FieldLock 只在
  完整契约数据上迁移。像素序列与字消费轨迹的双重差分把这一不变量锁成证据。
- **行锁定与场锁定独立**：选定“两个独立状态 + 契约记录”而非“行状态嵌套在
  场状态里”。行层可脱离场层单独产出 `LineRecord`（测试直接验证 625 行/帧），
  场层只消费行记录；同步状态分层本身作为边界，外部行场恢复行为（帧像素、
  时间、异常、面板操作）冻结不变。
- **兼容适配而非重写调用方**：`shared/parser.js` 门面保留 `FieldParser` 全部
  旧 API 与 `window.FieldParser` 命名空间，CLI、系统测试、面板同步改接在
  门面之后；新代码可直接用 `createRecoveryPipeline` 与各层工厂。
- **不删除非图像数据**：消隐样本按词计数并保留分类，像素写入成像区；
  “无同步数据”单独统计，不假定剩余数据一定成帧。
- **矛盾场不强行二选一**：保留两种配对，用运动边界只回答“是否同帧”；
  无法确认时输出未知场，并把证据留在异常与帧记录里。
- **逐行与分场明确分开**：逐行格式单场即整帧；隔行格式按场槽累积、
  两场配对。两种路径都经测试。
- **时间参考只随发布推进**：半行同步丢失会少行/产生未知场，但呈现 ticks
  不按行号或场槽重锚，恢复后时间序列严格接续。
