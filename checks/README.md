# 检查入口与维护范围

从仓库根目录运行。没有 npm 依赖安装或构建步骤；默认检查只需要 Node 和 Python 3：

```bash
node checks/run.cjs
```

默认 `core` 执行下表的六个检查。输出与失败日志保存在 `verification/checks/`；可直接运行其中一个脚本。数据或求解器变更才运行对应分组，也可组合运行 `node checks/run.cjs core data solver`。

| 分组 / 文件 | 唯一职责 |
| --- | --- |
| core · `asset-hashes.cjs` | 页面与脚本中的 `?v=` 指纹等于对应文件的内容哈希，页面脚本和样式都带指纹；`_headers` 中长期缓存的文件与带指纹的文件完全一致 |
| core · `physical-core.cjs` | 当前科学核心：时空、光谱、传输、世界线、绕行视角下的光线捕获宽度、偏振屏幕、二维数据完整性、射电曝光表来源、磁化率上限与插值；包含原 orbital / screen 数值检查 |
| core · `render-physics.cjs` | 历史数值基准与 Canvas 共用物理：光线、盘面、坠落粒子；不检查旧 GPU 着色器的源码结构 |
| core · `navigation.cjs` | 缩放映射、手势输入、去重、缓动和漂移步进 |
| core · `idle-drift.cjs` | 真实 app 状态与事件整合：暂停、减少动态效果、预设、原子拒绝和旅程；DOM/GPU 使用替身 |
| core · `grmhd3d-io.py` | 确定性 VTK 数据读写边界与多块拼接，包含截断、重叠和时刻不一致 |
| data · `afterglow-data.cjs` | 余辉剪切箱数据来源、校验和、磁压增长、角动量输运及分层与时间变化 |
| data · `grmhd3d-data.cjs` | 三维 float32 参照的哈希、来源、真实演化与因果速度；站点紧凑编码逐格对照参照，误差不超过编码规定的舍入界限 |
| solver · `continuous-solver.cjs` | 检查点恢复、native/Wasm 对照和长程守恒；需 `rustc` |
| solver · `grmhd-worker.cjs` | 生产 Worker/加载器/Wasm 的消息生命周期、快照间隔、背压和缓存 |

## 浏览器检查：按改动选择

使用本机已有 Playwright，不连接个人浏览器。默认隔离的 headless WebKit，可设置 `SIMULATION_BROWSER=firefox` 或 `chromium`。只有 Chromium 提供 GPU 计时查询；`browser.cjs` 为它启用硬件渲染，退回软件渲染时直接报错。一次只运行一个浏览器和一组检查，否则 GPU 争用会使计时失真。触控模拟不能替代真实 iPhone 的地址栏和安全区验证。

```bash
python3 -m http.server 18786 --bind 127.0.0.1
# 在另一个终端运行所需的检查：
PLAYWRIGHT_MODULE=/path/to/playwright node checks/physical-browser.cjs http://127.0.0.1:18786
```

| 文件 | 运行时机与范围 |
| --- | --- |
| `physical-browser.cjs` | 通用渲染/桌面控件变更，覆盖余辉湍流加载与损坏回退、仰角过零时的前景亮带与上下弧换侧、银河开关与原始辐射不变、多物理场景、播放和暂停到同一观测时刻的射电增益、各波段 Stokes I 对照、临界曲线频移与循环内天空对照、星点加宽通量、轴对称转视角复用、系数 CPU/GPU 对照、真实 Worker、原生控件与 Canvas 回退的银河开关、轨迹运动和暂停 |
| `mobile-controls.cjs` | 控制面板或尺寸处理变更：4 组代表性布局，触控、短屏滚动、动态标题、重复 resize 与全屏不可用 |
| `share-browser.cjs` | 分享链接、保存图片或合成时机变更：导出 PNG 与屏幕像素逐点对照，地址写入、复制、重开、原地修改与无效参数回退 |
| `volume-loading-browser.cjs` | 三维数据下载或取消变更：自带限速服务器，进度只增不减，取消后不再有请求且恢复原视角，重新进入可完整载入 |
| `render-performance.cjs` | 渲染缓存/调度变更：GPU 提交、热盘光丝运动与辐射缓存复用、横拖时的天空尺寸与盘缘画质、类星体在两种仰角下从远景到直接追踪的开口宽度、余辉近景光环交接、Retina 播放时的内环连续性与锐度、渐进采样、分带绘制中断后与整幅追踪的一致性、诊断、播放在途上限、完成间隔预算与墙钟和过滤回退；使用同名 HTML 检查页 |
| `plunge-orbit-browser.cjs` | 绕行场景变更：GPU 内外视界、盘面演化、静止观察忽略隐藏方向与真实旅程操作 |
| `grmhd3d-browser.cjs` | 三维渲染/加载变更：GPU 层数不足时仅请求清单、任一光线缓冲分配失败后的原地重试、共享加载的取消与重入、纹理延迟释放、真实数据、跨观察事件的残留像素检查、四档采样与同档缓存、演化、控件、解析屏幕与连接 ODE 对照，以及分段与连续积分对照；`--smoke` 仅运行渲染冒烟，不含完整屏幕与 UI 验收 |
| `grmhd3d-sampling.cjs` | 采样器变更：实际 GLSL 的周期接缝、空间/时间插值与历史边界；无需 HTTP 服务 |
| `preview.cjs` | Workers 静态资源、各类文件的缓存时长、二进制传输、小尺寸封面请求、横竖屏构图与窄横屏图注边界、首页和嵌入策略。使用 [Wrangler 本地服务](../README.md#workers)，普通 HTTP 服务不能验证 `_headers` |

启动 Wrangler 后，在仓库根目录另开终端运行下列检查。

```bash
PLAYWRIGHT_MODULE=/path/to/playwright node checks/preview.cjs http://127.0.0.1:18765
```

`physical-browser.html` 是多个 GPU 套件共用的检查页，不是额外测试入口。截图、报告和可用的 trace 保留在各脚本对应的 `verification/` 子目录。

## 昂贵的专项验收

- `thermal-acceptance.cjs`：热盘域、边界和数值收敛；只需当前版本服务，不再重复运行性能测量。以更大参考域核验盘体亮度和背景透射，任何一项超过阈值都会保留报告并以失败退出。
- `thermal-performance.cjs` 需要当前与基线两个服务，固定光线预算，预热后交错采样。默认检查类星体的追踪、合成和缓存。添加 `--afterglow` 可对比余辉的桌面、高分屏、竖屏、仰角拖动与接近场景，两版均需包含余辉数据。每帧仅在合成后同步读回一个像素，报告整帧完成时间和额外边缘追踪次数。耗时包含读回开销，不代表单独的 GPU 追踪时间。
- `grmhd3d-frames.py`、`grmhd3d-eos.py`、`grmhd3d-winding.py`：仅在上游补丁、原生求解器或数据生成变更时运行。分别验证法向场索引、EOS 失败路径和磁绕卷，依赖及命令见 [原生求解器说明](../tools/grmhd3d/README.md#verification--验证)。保留它们的独立物理参照和失败证据。

在改动前将当前的 `dist/` 与 `checks/` 保存到 `verification/thermal/baseline/` 下，保留已有基线。除了上面的项目服务，还需从该目录启动第二个服务。以下命令分别在仓库根目录的两个终端中运行。

```bash
python3 -m http.server 18787 --bind 127.0.0.1 --directory verification/thermal/baseline
PLAYWRIGHT_MODULE=/path/to/playwright node checks/thermal-performance.cjs http://127.0.0.1:18786 http://127.0.0.1:18787 --afterglow
```

余辉报告默认保存在 `verification/thermal/afterglow-interleaved.json`。可通过 `THERMAL_OUTPUT` 指定独立的报告目录。

## 精简原则

按模块与行为维护套件，不按每次修复新增文件或测试。先判断现有检查能否覆盖；只有缺少重要、可观测的行为验证时，才在所属套件补充必要用例。

不锁定函数拼写、着色器数量、选项数量或完整文案，不复制生产公式作为预期值。代表性布局覆盖不同分支，避免无差别的场景 × 尺寸排列。CPU 科学参照和真实 GPU 对照验证不同风险，应同时保留。

本轮删除两份应用不再调用的旧粒子 GPU 检查页；其历史证据仍在 Git 历史。坠落粒子、绕行世界线和偏振屏幕数值检查已归并到物理套件，三维屏幕 GPU 对照归并到三维浏览器验收。历史 `AGENT.md` 记录中的旧命令不作为当前运行指南。
