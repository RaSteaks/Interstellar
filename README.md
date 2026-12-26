<div align="center">

# Interstellar · 黑洞观测站

**在 Kerr–Klein–Newman 时空里逐条积分零测地线，沿完整光路做有限体积广义相对论辐射传输（GRRT）的中文交互式黑洞展览。**

纯静态站点 · 无构建步骤 · 无第三方运行时依赖

[![WebGL2](https://img.shields.io/badge/WebGL2-%E5%BF%85%E9%9C%80-98aab8?style=flat-square&labelColor=08090d)](#requirements)
![界面语言](https://img.shields.io/badge/%E7%95%8C%E9%9D%A2-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-98aab8?style=flat-square&labelColor=08090d)
[![场景预设](https://img.shields.io/badge/%E5%9C%BA%E6%99%AF%E9%A2%84%E8%AE%BE-13-98aab8?style=flat-square&labelColor=08090d)](#scenes)
![第三方依赖](https://img.shields.io/badge/%E7%AC%AC%E4%B8%89%E6%96%B9%E4%BE%9D%E8%B5%96-0-98aab8?style=flat-square&labelColor=08090d)
[![仓库](https://img.shields.io/badge/GitHub-RaSteaks%2FInterstellar-98aab8?style=flat-square&labelColor=08090d&logo=github&logoColor=98aab8)](https://github.com/RaSteaks/Interstellar)

<img src="dist/screenshot.jpeg" alt="铜金色吸积盘斜穿黑洞阴影，明亮的上弧和细光环衬在星空中" width="860" />

默认「余辉 · 低温薄盘」的浏览器截图。盘面仰角 4°，镜头侧倾 9°，曝光和缩放均为 1×。

</div>

---


<a id="features"></a>

## ✨ 项目亮点

| 能力 | 说明 |
| --- | --- |
| 🌌 **实时光线积分** | 入向／外向双 Kerr–Schild 坐标图，Bogacki–Shampine 3(2) 嵌入步进（FSAL 复用接受终点），未收敛与无效光线显式区分。 |
| 🔥 **物理辐射传输** | 热同步辐射、吸收、法拉第旋转与转换、四分量 Stokes 矩阵指数；纯强度热盘另走独立标量核，不构建偏振基底。 |
| 🖼️ **按需显示与静止细化** | 画面无变化时停止合成，曝光复用辐射与光晕缓存；交互预算按 GPU 栅栏完成间隔选档，无信号时回退到帧间隔，暂停后最多四次对称子像素采样改善细节，随后只在阴影边缘、光子环等相干边缘处追加更细的光线。每次采样保持原精细分辨率，完整细化的总光线数为单次的四倍，边缘加密另计；播放时按子像素位置重建画面。余辉远景的可见光细环直接按输出像素绘制，接近盘面和切换到其他强度波段时，在捕获边缘补算光线。画面以标准 sRGB 输出，并用抖动减少暗部色带。 |
| 🛰️ **类时观察者** | 通常采用 E=1、L=0；史瓦西绕行坠落采用 E=1、L=3.995 的倾斜轨道。按固有时间推进，含运动像差与频移；也可选视界外静止观察者。 |
| 🎬 **13 个场景预设** | 低温薄盘、光学热盘、实时绕行坠落、全局三维 GRMHD、射电热流、喷流、逆行盘、带电黑洞与规定轨道热点，完整列表见[场景预设](#scenes)表。 |
| 🧾 **本地生成的 GRMHD 数据** | 轴对称场景来自固定提交的 Illinois iharm2d_v3；全局三维场景来自固定提交和可审核补丁的 Athena++。站点只分发数值记录与来源，不含上游可执行文件。 |
| ⏱️ **热流持续求解（t=800 起）** | 以 t=800 的 float64 检查点为起点，在单个 Worker 内用双精度 Wasm 延续求解；快照固定按 20 GM/c³ 间隔记录，动态历史保留 128 槽。求解不足时冻结在最后一个完整事件并显示等待，不标称持续求解。 |
| 🔗 **保存与分享** | 成像设置中可把当前画面存为 PNG，或复制带有场景、视角与成像设置的链接；链接不含播放时刻。 |
| ♿ **可访问性与偏好** | 默认收起的原生 details 面板、原生 select/range、完整键盘路径、Esc 收起并归还焦点，跟随系统「减少动态效果」偏好。 |

<a id="toc"></a>

## 🗺️ 目录

- [项目亮点](#features)
- [场景预设](#scenes)
- [快速开始](#quickstart)
  - [部署到 Cloudflare Workers](#workers)
  - [运行环境要求](#requirements)
- [作品集 iframe 预览](#preview)
- [科学模型与代码位置](#architecture)
- [检查与验证](#checks)
- [GRMHD 数据与可复现性](#grmhd)
- [已知边界与简化](#limitations)
- [目录结构](#layout)
- [文档与许可](#docs)
- [鸣谢](#thanks)

<a id="scenes"></a>

## 🕳️ 场景预设

| 预设 | 吸积流 | 说明 |
| --- | --- | --- |
| 余辉 · 低温薄盘（默认） | 外部加热的残余盘 | 1 亿太阳质量、a=0.6，盘从最内稳定圆轨道延伸到 20 r_g，三维磁流体剪切箱驱动局部加热和密度变化 |
| 类星体 · 光学热盘 | 热盘 | 超大质量黑洞，按可见光波段显色 |
| 史瓦西 · 绕行坠落 | 有限波动热盘 | 430 万太阳质量、a=Q=0；从 80 r_g 出发，视界外绕行约 1.78 圈后坠入，盘外缘为 25 r_g；默认总辐射强度显色 |
| 全局三维 GRMHD · 史瓦西 | 原生三维磁流体 | 96×64×32；密度、内能、动量与磁场共同演化；230 GHz 强度显色，完整方位角与延迟时刻采样 |
| 恒星级 · X 射线热盘 | 热盘 | 按 X 射线波段显色 |
| M87\* · 射电热流与喷流 | GRMHD | 230 GHz，偏振可用 |
| 银河系中心 · 射电热流 | GRMHD | 230 GHz，按观测时刻和倾角调整强度显示增益 |
| 喷流基部 · 侧面观察 | GRMHD | 侧面视角观察喷流基部 |
| 逆行盘 · 反向自旋 | 热盘 | 自旋 a 为负 |
| 近极端克尔 · 内缘与细环 | 热盘 | 自旋 a=0.998（无量纲） |
| 孤立黑洞 · 星空透镜 | 无盘 | 只留引力透镜星空，不渲染吸积流 |
| 带电黑洞 · 理论对照 | 热盘 | Kerr–Newman 度规，电荷 Q≠0 |
| 轨道热点 · 光路时延示例 | 热盘 | 规定方位热点，展示光路时延 |

在「余辉」场景中上下拖动画面，观察同一张盘如何形成前景亮带与上下弧像。初始构图参考基普·索恩的 [《星际穿越》科学解读第 8、9 章](https://openlibrary.org/books/OL27173588M/The_Science_of_Interstellar) 和 [James 等的成像论文第 4 节](https://arxiv.org/pdf/1502.03808#page=24)。远观时，默认可见光强度画面采用电影化处理，在模拟辐射的基础上重绘铜金色光丝、上下弧和细光环。靠近黑洞时逐渐切回直接追踪的影像。其他波段、偏振和精度诊断保留各自的显色。[余辉薄盘模型](PHYSICS.md#余辉--低温薄盘)把 Athena++ 局部三维磁流体演化投影到克尔薄盘。切换到俯瞰视角可观察明暗斑块被差速拉伸的过程。在场景选择器中选择「类星体 · 光学热盘」可查看蓝白色热盘。

各预设在默认波段的强度视图中采用电影化显示。逆行盘留出宽暗区，近极端克尔强调相邻细环，带电盘以青绿色突出内缘，X 射线盘强调迎面亮弧。轨道热点跟随计算得到的光路时延移动。M87*、银河系中心和喷流的强度画面共用[预计算曝光表](PHYSICS.md#二维射电显示增益)，缩放不改变显示增益。孤立黑洞只加强偏折的星光。颜色、纹理和环宽用于展示，不能据此读取光谱或半径。

所有场景默认显示模拟银河。打开「成像设置」可关闭「银河背景」。星光沿逃逸方向偏折，射电和 X 射线使用独立的光学参考层。远观扩展热盘时，暗淡外盘区域另有宽视场衬景。圆偏振与精度诊断保留独立显色。

选择“史瓦西 · 绕行坠落”，展开“镜头与播放”，点击“开始绕行坠落旅程”。轨迹和光线均在浏览器中计算，没有预录视频。倾角控制轨道平面；取景可选“沿轨迹前方”“朝向黑洞”“回望外界”，切换取景保留轨迹和速度。默认镜头在远处偏向黑洞，自动旅程开始后逐渐恢复宽视场和顺着轨迹前进的方向。静止观察时取景方向暂时隐藏，切回自由落体后恢复。可停止/继续、暂停、缩放选取观察事件，完成后同一按钮可重播。该预设锁定史瓦西时空，选择其它热盘场景可修改时空。盘面在解析稳态基底上加入随流体角速度转动、保持环平均辐射通量的局部发光扰动，未求解三维湍流或反馈；不是银河系中心的观测拟合。默认总辐射为暖色强度显色，可见光仍按光谱计算，约1.6–2.7万K的高温盘可以呈蓝白色。播放速率缩放固有时间，不等同于现实时间。

<a id="quickstart"></a>

## 🚀 快速开始

网站直接使用 `dist/` 中的成品。仅预览首页时，可在仓库根目录运行以下命令。

```bash
python3 -m http.server 8765 --bind 127.0.0.1
# 打开 http://127.0.0.1:8765/dist/
```

<a id="workers"></a>

### 部署到 Cloudflare Workers

根目录的 [`wrangler.jsonc`](wrangler.jsonc) 将 `./dist` 配置为 [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/)。WebGL、浏览器 Worker 与 Wasm 都在访问者的设备上执行。部署时无需安装原生求解器或重新生成数据。

**本机发布**　在包含 `wrangler.jsonc` 的目录执行。已有登录会话时可跳过登录。

```bash
npx wrangler@4.173.1 login
npx wrangler@4.173.1 deploy
```

**连接 Git 仓库**　在 [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/) 选择仓库和生产分支，使用以下设置。

| 设置 | 值 |
| --- | --- |
| Worker 名称 | `interstellar`，与配置文件一致 |
| 生产分支 | `main` |
| 根目录 | 仓库根目录，保留默认值 |
| 构建命令 | 留空 |
| 部署命令 | `npx wrangler@4.173.1 deploy` |

推送前在本机运行 `node checks/run.cjs core data`，检查资源指纹、物理核心与数据完整性。也可以把它填为构建命令，由 Cloudflare 在检查失败时中止发布；它只需要 Node 22 和 Python 3，不安装依赖。Git 部署读取已推送的版本。请保留 `dist/data/` 下的湍流数据、清单与全部压缩分块，以及 `dist/solver/` 中的 Wasm。每个文件须符合 [静态资源大小限制](https://developers.cloudflare.com/workers/platform/limits/#static-assets)。不要把缺失的数据路径重写到首页，加载器需要收到真实的二进制内容。

`dist/_headers` 让带内容指纹的文件在浏览器中保留一年，页面和数据清单仍每次确认。修改这些文件后必须更新 `?v=` 指纹，否则老访客会一直使用旧版本。构建命令留空时没有自动拦截，所以每次推送或本机发布前都要先通过上面的检查。

**本地预检**　以下命令只检查部署包和运行本地服务。首页位于 [本地根路径](http://127.0.0.1:18765/)，作品集嵌入页位于 [`/preview/`](http://127.0.0.1:18765/preview/)。

```bash
npx wrangler@4.173.1 deploy --dry-run
npx wrangler@4.173.1 dev --local --ip 127.0.0.1 --port 18765
```

### 可选的原生数据生成

重新生成 GRMHD 片段与运行时是可选步骤（仓库已包含产物）。`generate-grmhd.py` 需要 `git` 与 `clang`；`build-grmhd-runtime.py` 需要带 `wasm32-unknown-unknown` target 的 `rustc`：

```bash
# 方式一：不传 --source，脚本在临时目录克隆固定提交，改写为 64×64、t=0..800 后编译运行，用完即删
python3 tools/generate-grmhd.py

# 方式二：复用已跑完的 iharm2d_v3 检出目录；脚本校验其 HEAD 必须等于固定提交，否则报错退出
python3 tools/generate-grmhd.py --source ~/iharm2d_v3

# 验证 t=800 的 canonical float64 检查点，并编译 wasm 与 native（--skip-native 可只出 wasm）
python3 tools/build-grmhd-runtime.py
```

<a id="requirements"></a>

### 运行环境要求

> **WebGL2 必需。** 浏览器需支持 WebGL2 与 `EXT_color_buffer_float` 扩展。二者缺少其一时自动进入 Canvas 兼容投影，界面会明确标注：该路径不含引力透镜，也不计算视界内观察。

> **余辉湍流数据。** 首次打开默认场景会加载 2.18 MiB 的三维体数据并核验 SHA-256。请使用 HTTPS 或 localhost。加载期间使用平滑薄盘模型，校验失败时会提示。电影化显示的细丝在两种情况下都可见。生成步骤见[三维模拟说明](tools/grmhd3d/README.md)。

> **安全上下文必需。** 二维射电场景首次使用时会下载 `dist/data/grmhd-torus.f32.gz`（7,193,290 字节，6.9 MiB）并按元数据校验 SHA-256，需要 `DecompressionStream` 与 `SubtleCrypto`，即安全上下文（`localhost` 或 https）。校验失败会在面板中报告，而不是静默降级。

> **二维热流场景为按需加载。** 曝光表与历史同时加载。表不可用时保留原固定增益。首次播放还会加载 `dist/data/grmhd-torus.checkpoint.bin.gz`（359,400 字节）与 `dist/solver/grmhd-runtime.wasm`（35,113 字节）；检查点恢复失败、Worker 异常或 Wasm 加载失败会明确回退到 t=0–800 的有限播放，不会标称持续求解。

> **三维场景需要额外资源。** 页面先从清单读取方位单元数和快照数，检查 GPU 的数组纹理层数。当前 32 个方位单元、21 帧共需 672 层。层数充足后才下载历史分块，校验各块和完整数据的 SHA-256，并准备速度场。层数不足时，页面显示所需层数和设备上限。切走时取消未完成的加载。已载入的纹理在其他非 GRMHD 场景保留 15 秒，超时返回需要重新解码。

<a id="preview"></a>

## 作品集 iframe 预览

嵌入地址为同一 Worker 下的 `/preview/`。该页面仅展示静态截图与说明。浏览器根据视口和像素比选择 1152 或 2304 像素宽的封面，窄横屏和超宽窗口使用左文右图。[`dist/_headers`](dist/_headers) 限定可嵌入的父站点，保留同源和 `https://blog.rasteaks.cn:8443`。

<a id="architecture"></a>

## 🧮 科学模型与代码位置

| 文件 | 职责 |
| --- | --- |
| `dist/relativity.js` | 双 Kerr–Schild 坐标、带电与正负自旋、带误差估计的积分、类时观察者、偏振向量的平行移动 |
| `dist/astrophysics.js` | 物理质量／吸积率、广义薄盘通量、混合气体／辐射压力与熵守恒内流、Planck 与 CIE 光谱、自由落体世界线与取景 |
| `dist/plasma.js` | 热同步辐射、吸收、法拉第旋转／转换、四分量 Stokes 矩阵指数、经 SHA-256 核验的 GRMHD 读取 |
| `dist/physical-renderer.js` | WebGL2 渲染流程：编译、渲染目标、光线追踪、时间重建、星空、光晕与合成，唯一的 WebGL2 渲染路径 |
| `dist/renderer-shaders.js` | 有限体积光线传输、星空、光晕与显示的全部着色器源码 |
| `dist/renderer-data.js` | GRMHD 历史、湍流体数据与动态快照的载入、纹理和释放 |
| `dist/renderer-budget.js` | GPU 任务队列、计时、异步诊断读回与自适应光线预算 |
| `dist/grmhd-worker.js` / `dist/grmhd-continuation.js` | 单 Worker 求解会话、暂停/重置/销毁、可转移快照与 128 槽缓存 |
| `dist/solver/grmhd-runtime.wasm` / `dist/solver/grmhd-runtime.js` | 预编译的双精度延续求解 ABI，以及 MIME 回退加载器 |
| `dist/app.js` | 共享状态、参数校验与原子应用、页面生命周期与可见性、空闲绕转抑制，以及可选的 `document.modelContext` 工具注册（实验性接口，注册失败即跳过） |
| `dist/navigation.js` | 统一 Pointer／Wheel／GestureEvent 手势、缩放边界、镜头缓动、空闲绕转步进 |
| `dist/physics.js` | Canvas 兼容投影与历史基准共用的物理核心，粒子只在进入兼容模式后生成 |
| `checks/reference/` | 历史测地线基准（`geodesics.js`、`raytracer.js`）、三维求解器的完整时间序列与 float32 三维参照记录，不随网站发布 |
| `tools/generate-grmhd.py` | 可复现地生成并打包 GRMHD 片段与元数据 |
| `dist/notices.txt` | 参考来源与第三方许可 |

逐效果的数学模型、代码位置、文献出处与已知简化写在 [`PHYSICS.md`](PHYSICS.md)；主题、控件约定与 token 映射见 [`DESIGN.md`](DESIGN.md)；方案与实现记录见 [`AGENT.md`](AGENT.md)。

<a id="checks"></a>

## 检查与验证

在仓库根目录运行 `node checks/run.cjs core data` 检查物理核心、模拟文件及数据完整性。启动上面的 Wrangler 本地服务后，按 [检查说明](checks/README.md) 运行 `checks/preview.cjs` 验证资源路径和嵌入策略。

<a id="grmhd"></a>

## 🔭 GRMHD 数据与可复现性

全局三维数据由 `tools/generate-grmhd3d.py` 驱动独立 Athena++ 原生进程生成，网格覆盖完整周期方位角，使用 Schwarzschild 时空、理想绝热 GRMHD 和交错面约束输运。它不使用页面的参数化发光扰动，也不使用二维标量延续 Worker。构建、初始磁场标定、上游三维面场索引修正、验证命令、完整双精度重启和有限历史窗口规则见 [`tools/grmhd3d/README.md`](tools/grmhd3d/README.md)。

```bash
# 需要已有 Clang/Make；Apple Clang 多线程需要已有 libomp。
python3 tools/generate-grmhd3d.py --threads 8 --run-directory verification/grmhd3d/run-new --time 400
```

当前附带数据为 `96×64×32`、21 帧、`t=0..400 GM/c³`，压缩下载约52.4 MiB，GPU 纹理94.5 MiB。下载时会显示进度，可随时取消并回到之前的场景。
站点发布的是只供成像的紧凑编码，float32 参照记录保存在 `checks/reference/grmhd3d/`，两者由数据检查逐格对照；
只重新编码时运行 `python3 tools/generate-grmhd3d.py --encode-only`。
数值方法从 HLLD/PPM 在原生 `t≈200` 检查点切换为 HLLE/PLM，清单保留两个阶段。
默认新计算采用 HLLE/PLM，并包含独立验证的 EOS 失败路径修复；现有数据来源不会被
追溯改写为使用了后加的补丁。

页面选择“全局三维 GRMHD · 史瓦西”。网格、快照数、当前观察时刻、末时刻及原生约束均来自真实清单；达到末时刻暂停，“重置三维场景”返回该场景起点。继续原生计算并重新打包后，页面重新加载数据；只对实际存在的相邻快照插值，不循环、不预测尚未计算的未来。这里的全局三维模型仍有极区裁切、粗网格、有限历史、数值大气层和无辐射反馈等限制，不能宣称湍流统计已收敛。

检查入口：`python3 checks/grmhd3d-io.py`、`node checks/grmhd3d-data.cjs`，以及 headless Firefox/WebKit 的 `checks/grmhd3d-sampling.cjs` 和 `checks/grmhd3d-browser.cjs`。原生法向场检查 `grmhd3d-frames.py` 另需 `--source` 和 `--input`，命令见生成器文档。证据保留在 `verification/grmhd3d/`。

`dist/data/grmhd-torus.*` 是本地生成的轴对称片段，不是外部下载的观测数据：

- 由 `tools/generate-grmhd.py` 在临时目录克隆并固定 `AFD-Illinois/iharm2d_v3` 提交 `bfa06d2cbabf2c8cd94c1711d04fd468397e9aee`，以 64×64 网格、自旋 a=0.9375、电荷 Q=0、t=0..800 运行。
- 站点只分发 41 帧数值记录（t=0–800，间隔 20 GM/c³，含密度、内能、四速度与磁场分量）与其来源说明，**不打包上游求解器源码**；压缩包 7,193,290 字节（6.9 MiB），解压后 8,060,928 字节（7.7 MiB）。
- `tools/generate-grmhd.py` 从上游末帧生成 float64 `GRMHDCP1` 检查点（含完整状态和两条边界行）；`tools/build-grmhd-runtime.py` 只验证这份 canonical checkpoint，不会把 float32 展示历史重新提升为 float64，然后从同一 Rust 源码生成 native/Wasm。浏览器端 t>800 的延续求解使用守恒标量有限体积推进，但尚不是完整重新编译的 iharm2d_v3 长程 GRMHD。
- 元数据记录 `sha256`、字节数、精度、时间、形状与三项误差，本次产出为 maxDivB 1.20×10⁻¹²、四速度归一化误差 2.04×10⁻¹⁴、磁场正交性误差 1.55×10⁻¹⁵；浏览器侧缺少哈希或形状不匹配时 fail closed，校验后才使用。`node checks/physical-core.cjs` 会重新校验二进制与元数据的一致性。
- 记录的极向拉伸系数 `thetaSlope` 必须与生成器写入数据时所用的一致，检查中有对应断言。

<a id="limitations"></a>

## ⚠️ 已知边界与简化

本项目刻意不宣称超出其实现范围的能力，当前明确的保留项：

- 旧射电热流的 GRMHD 历史为 **64×64、轴对称、有限片段**（t=0–800）；浏览器端 t>800 的延续求解只用于验证 Worker／Wasm／缓存架构，未宣称完整上游 GRMHD 继续运行；未实现三维 GRRMHD，质量与吸积率也不是对 M87\* 或银河系中心的观测拟合。
- 电子温度与局部同步辐射为文献拟合处方；灰大气不含完整多次散射或返回辐射。
- 余辉薄盘假设外部加热，径向吸积率为零。局部等温磁流体模拟的 31 帧历史交叠复用。加热强度由磁应力和磁压估计，尚未自洽求解整盘的广义相对论磁流体演化及辐射反馈。
- 吸积热盘的径向基底采用解析稳态模型，含有限内缘应力、灰消光与注入速度三类模型参数，不由 MRI 自洽导出。
- 采样以有限光线预算推进，未收敛／无效光线作为显式状态报告，不混入阴影。
- 满足纹理层数要求的设备仍受驱动和显存约束。旧版在无头 WebKit/Metal 中曾出现三维画面局部残留和上下文丢失。三维场景现在按光线分批、按积分步数分段绘制，提供[四个采样档位](DESIGN.md#原生全局三维场景)。滑块旁的两项数字分别是播放或交互与暂停精绘时的单次光线上限，边缘补采样另计。上下文恢复后，页面重新载入已校验的数据并暂停。
- 扩展热盘的计算半径为 8192 r_g。从初始位置正侧视光学盘时，冷外盘会遮挡发光的内盘。边界验收对照 16384 r_g 的参考域，适用范围以实测的自旋、视角和波段为准。
- 旧 2048 r_g 版本在 Apple M3 Max 上的历史交错测量中，拖动和自旋追踪耗时分别下降 10.9% 和 22.9%，低于当时的 25% 目标。原始数据见 `verification/thermal/performance-interleaved.json`。本次 8192 r_g 版本与旧版的固定预算对照见 `PHYSICS.md`。
- 曝光与显示增益只作用于显示阶段，不代表光度标定。二维曝光表按静止观察者计算，下落时仍可能偏亮约 2–3.5 EV。

<a id="layout"></a>

## 🗂️ 目录结构

```
dist/         发布目录，唯一静态产物
wrangler.jsonc  Cloudflare Workers 静态资源配置
checks/       Node 与浏览器检查
tools/        GRMHD 生成脚本
verification/ 检查证据与截图（已在 .gitignore 中忽略）
AGENT.md PHYSICS.md DESIGN.md  方案记录、科学依据、设计约定
LICENSE       GNU GPL-3.0 许可全文
```

<a id="docs"></a>

## 📚 文档与许可

| 文档 | 内容 |
| --- | --- |
| [`PHYSICS.md`](PHYSICS.md) | 逐效果的科学依据，含保留的简化与验收限制。 |
| [`DESIGN.md`](DESIGN.md) | 主题、语言、控件与动态效果约定。 |
| [`AGENT.md`](AGENT.md) | 方案与每轮实现记录。 |
| [`LICENSE`](LICENSE) | 本项目的 GNU GPL-3.0 许可全文。 |
| [`dist/notices.txt`](dist/notices.txt) | 参考来源与第三方许可全文。 |

`dist/notices.txt` 要点：`physics.js` 的 Page–Thorne 通量表达式改编自 grtrans（MIT，附完整声明）；NPGS 仅作为自适应积分与分阶段渲染的**参考**，未包含其源码（GPL-3.0）；oseiskar/black-hole（GPL）与 rantoniels/starless（MIT）作为背景透镜与多重星像的呈现参照；论文引用见该文件。

> 本项目以 [GNU GPL-3.0](LICENSE) 许可发布。第三方组件与数据保留各自的许可（grtrans 的 MIT、Athena++ 的 BSD-3-Clause 等，均与 GPL-3.0 兼容），条款全文见 `dist/notices.txt`。

<a id="thanks"></a>

## 🙏 鸣谢

感谢 [baopinshui/NPGS](https://github.com/baopinshui/NPGS) 的黑洞着色器为本项目提供参考。自适应光线积分、分阶段渲染，以及本轮的延迟天空着色、轴对称视角复用和泛光降采样金字塔，都受到它的启发。本项目按自身的 Kerr–Schild 积分器与显示链独立实现了这些思路，没有包含 NPGS 的源码（GPL-3.0）。

<div align="center">
<sub><a href="https://github.com/RaSteaks/Interstellar">RaSteaks/Interstellar</a> · 用相对论辐射影像探索黑洞</sub>
</div>
