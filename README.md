# agnes-kit

[![CI](https://github.com/JAKE1266/agnes-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/JAKE1266/agnes-kit/actions/workflows/ci.yml)

> 源码：<https://github.com/JAKE1266/agnes-kit> · 安装：`npm i github:JAKE1266/agnes-kit`（或直接克隆运行）

从 [agnes-video-studio](../agnes-video-studio) 生产环境里淬炼出来的**零依赖 Node.js 服务组件库**。每个组件都在真实项目里跑过,带着踩坑后的加固(损坏文件备份、apad 无限流、429 冷却、死键永久跳过)一起提炼,而不是教科书式的玩具实现。

> 统一约定:Node ≥ 18、**零运行时依赖**、ESM、时间源可注入(测试确定性、瞬时完成)。

## 组件

### json-store — 崩溃安全的 JSON 数组存储

```js
import { JsonStore } from 'agnes-kit/json-store'
const store = new JsonStore('./data', 'jobs.json')
store.save({ id: 'job_1', status: 'pending' })   // upsert by id(必须带 id)
store.get('job_1')
store.delete('job_1')     // 原子重写
store.replaceAll([...])   // 整表替换
```

- **原子写**:先写 `.tmp` 再 rename,进程崩溃不会留下半截文件
- **损坏不静默**:JSON 解析失败时把原文件 **rename 移走**为 `.corrupt-<ts>` 备份,下次写盘自动干净重建;非数组但合法的 JSON 只是降级为空,不触发备份
- (踩坑史:原地 `copyFileSync` 备份会让每次读取重复备份——本库用 rename)

### key-pool — API Key 轮询池(429 冷却 + 死键跳过)

```js
import { KeyPool } from 'agnes-kit/key-pool'
const pool = new KeyPool({ keys: [k1, k2], cooldownMs: 60000 })
const key = pool.pick()        // 确定性轮转;冷却/失效的跳过
pool.cool(key)                 // HTTP 429 → 冷却(重复调用取 max,只延长不缩短)
pool.markInvalid(key, 401)     // HTTP 401/403 → 永久跳过直到 ok()
pool.resolve(masked)           // 脱敏值 → 原始值(轮询钉住同一账号)
pool.snapshot()                // 只含脱敏 key + 状态,绝不泄漏原文
```

- 全部冷却时返回**恢复最早**的键(真正的节流交给调用方)
- 全部失效时仍返回一个键——把上游真实的 401 暴露出来,而不是本地报错掩盖问题

### rate-governor — 流控 + 429 熔断

```js
import { RateGovernor } from 'agnes-kit/rate-governor'
const g = new RateGovernor({ createIntervalMs: 4000, penaltyMs: 60000, cb: { errorRateThreshold: 0.4 } })
await g.acquireCreateSlot()   // 创建闸门:熔断等待 + 同步票据预约 + 间隔等待
await g.acquirePollSlot()     // 轮询闸门:同样尊重熔断
g.recordRateLimit()           // 观测到 429 → 罚时 + 熔断计数
g.recordOutcome()             // 非 429 结局 → 成功样本 / 关闭半开熔断
g.snapshot()                  // UI 只读快照(状态/窗口/统计)
```

- **同步票据预约**:并发调用者各自在 await 前锁定错峰槽位,不会睡醒后撞车
- 熔断:滑动窗口内 429 占比 > 阈值(≥ minSamples)→ open `openMs` → half-open 探针 → 成功关闭 / 429 重熔断
- 429 罚时与创建间隔**共享一个定时器**(罚时涵盖间隔,不叠加)

### media-probe + media-merge — ffmpeg 探测与成片后期

```js
import { findFfmpeg, ffmpegAvailable, probeDuration, probeHasAudio } from 'agnes-kit/media-probe'
import { mergeVideos, postProcess } from 'agnes-kit/media-merge'

const bin = findFfmpeg()                       // 显式路径 → FFMPEG_PATH → PATH → 已知位置
await probeDuration(bin, 'a.mp4')              // 不需要 ffprobe
await mergeVideos(bin, ['a.mp4', 'b.mp4'], 'out.mp4', { width: 1280 })   // 归一化 + concat
await postProcess(bin, 'out.mp4', 'final.mp4', {
  audioPath: 'bgm.m4a', audioMode: 'mix', audioVolume: 0.6,
  fadeOutSec: 2.5, durationSec: 232, subtitlePath: 'sub.srt', subtitleFontSize: 18,
})
```

- `probeDuration` 全量解码读 `time=`,**不依赖 ffprobe** 这个常缺的第二个二进制
- `mergeVideos` 先归一化(分辨率/fps/编码)再 concat,不同源也能拼
- `postProcess` 单遍完成配乐混音/替换 + 结尾淡出 + 字幕烧录;`apad` 无限流用显式 `-t` 截断(踩坑史:apad + -shortest + 字幕 filter_complex 在部分构建上永不终止)

## 测试

```bash
npm test                                    # 41 项基础;设 FFMPEG_PATH 再加 9 项真实转码
FFMPEG_PATH=/path/to/ffmpeg.exe npm test    # 50 项全量
```

无 ffmpeg 的机器上,转码类测试**优雅跳过**(不算失败);时间敏感组件全部注入时钟,零真实等待。

## 文件结构

```
agnes-kit/
├── lib/
│   ├── json-store.js      # 崩溃安全 JSON 存储
│   ├── key-pool.js        # Key 轮询池
│   ├── rate-governor.js   # 流控 + 429 熔断
│   ├── media-probe.js     # ffmpeg 定位/探测(runFfmpeg/时长/音轨)
│   └── media-merge.js     # 归一化 concat + 单遍后期(配乐/淡出/字幕)
└── test/                  # 50 项(json-store 7 + key-pool 10 + governor 16 + media 11 + 语法 6)
```

## License

MIT
