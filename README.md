<div align="center">

<img src="res/icon/app_icon.png" width="96" height="96" alt="F2MC-8FX Workbench Logo" />

# F2MC-8FX Workbench

**告别老旧的 SOFTUNE，直接在 VS Code 里完成富士通 F2MC-8L/8FX 单片机的导入、写代码、编译与一键烧录。**

[![Version](https://img.shields.io/badge/Version-0.2.2-1F6FEB?style=flat-square)](CHANGELOG.md)
[![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.123.0-007ACC?style=flat-square&logo=visualstudiocode&logoColor=white)](package.json)
[![F2MC-LINK](https://img.shields.io/badge/F2MC--LINK-FW%20v0.3.0-2EA44F?style=flat-square)](https://github.com/EPCN-fla/F2MC-8FX-Programmer)
[![License](https://img.shields.io/github/license/EPCN-fla/F2MC-8FX-Workbench?style=flat-square&color=orange)](LICENSE)
[![Stars](https://img.shields.io/github/stars/EPCN-fla/F2MC-8FX-Workbench?style=flat-square)](https://github.com/EPCN-fla/F2MC-8FX-Workbench/stargazers)

**简体中文** &nbsp;|&nbsp; [English](README.en.md)

[快速上手](#quick-start) · [烧录指南](#flashing) · [快捷键与命令](#shortcuts) · [开发进度](#roadmap) · [参与开发](#development) · [更新日志](CHANGELOG.md)

</div>

---

## ✨ 为什么用这个插件？

老版 SOFTUNE Workbench 界面陈旧、编辑体验差。装上 **F2MC-8FX Workbench** 后，日常开发都能留在熟悉的 VS Code 里：

- **📂 无缝接管老工程**：直接导入 `.wsp` / `.prj` 工程，目录结构、虚拟文件夹、源码增删都能像 SOFTUNE 一样管。
- **🧠 写代码有补全**：自动对接微软 C/C++ 插件，识别芯片 IO 寄存器和专有关键字，不再满屏红线。
- **⚙️ 图形化配参数**：不用手改晦涩的编译参数，打开“构建器选项”页面点一点就能调。
- **⚡ 编译烧录一条龙**：按 `F7` 编译生成 `.mhx` / `.hex`，按 `F8` 直接烧进板子，支持**自制 F2MC-LINK** 和**上海泽兆**两款编程器。

---

<a id="quick-start"></a>

## 🚀 快速上手

整体工作流非常简单，跟着下面 5 步就能跑通：

```mermaid
flowchart LR
    A["1. 导入 .wsp 工程"] --> B["2. 配置 SOFTUNE 编译器"]
    B --> C["3. 写代码 & 智能补全"]
    C --> D["4. 一键编译 (F7)"]
    D --> E["5. 选编程器 & 烧录 (F8)"]
```

1. **安装依赖**：确保 VS Code 已安装官方 **C/C++ (`ms-vscode.cpptools`)** 插件（通常会自动一起装好）。
2. **准备编译器**：插件本身不内置编译器。点击左侧 **F2MC-8FX Helper → 设置 → 工具链安装**，或在 VS Code 设置里把 `f2mc-8fx-workbench.compilerPath` 填成你的 SOFTUNE 目录（例如 `D:\SOFTUNE` 或其 `Bin` 目录）。
3. **导入工程**：在活动栏打开 **F2MC-8FX Helper**，点击 **导入**，选中原有的 `.wsp` 文件，插件会自动生成工作区并提示切换。
4. **选芯片与编译**：在 **设置 → 芯片选择** 中核对单片机型号，按 `F7`（或点底部状态栏 **编译**）生成烧录文件。
5. **连接烧录**：在 **设置 → 编程器配置** 选好你的编程器，接好目标板，按 `F8`（或点 **烧录**）即可。详细日志都会输出在 **输出面板 → `F2MC-8FX Build`**。

---

<a id="shortcuts"></a>

## ⌨️ 常用快捷键与命令

| 操作 | 快捷键 | 说明 |
| :--- | :---: | :--- |
| **编译工程** | `F7` | 编译当前活动工程，生成 `.mhx` / `.hex` 等产物 |
| **一键烧录** | `F8` | 使用当前选中的编程器把固件烧进目标芯片 |
| **整片擦除** | `F9` | 擦除芯片程序（F2MC-LINK 支持无工程独立擦除，并自动保护校准值） |

> 💡 切换到 **F2MC-LINK** 后，按 `Ctrl+Shift+P` 打开命令面板，还能看到 4 个专属工具命令：**仅校验目标**、**读取并导出备份**、**链路恢复 (`recover`)**、**查询 5V 电压**。

---

<a id="flashing"></a>

## 🔥 烧录指南

先在左侧 **设置 → 编程器配置 → 型号选择** 里挑好你的编程器。两款编程器的区别一眼就能看明白：

| 对比项 | F2MC-LINK（开源自制编程器） | 上海泽兆（Zeztek EasyProgramer） |
| :--- | :--- | :--- |
| **接口与驱动** | USB HID，免装驱动，即插即用 | USB 串口（CP210x 驱动） |
| **支持文件格式** | Intel HEX（`.hex/.ihx/.ehx`）和 S-record（`.mhx/.s19/.mot`） | 仅 S-record（`.mhx/.s19`） |
| **支持芯片范围** | 内置 216 款 `FMC8FX` 型号表，放行 167 款，自动拦截不适用型号 | `MB95F636H/K`（已实测）、`MB95F634H/K`（表已对齐，待实测） |
| **供电方式** | **固定受控 5V**（不支持 3.3V 切档） | 可选 5V / 3.3V |
| **特色功能** | 烧录、独立擦除、仅校验、读回导出、链路恢复、电压监测 | 在线 / 离线烧录（支持脱机按盒子按键烧写） |

---

### 1. F2MC-LINK 自制编程器（推荐）

对应开源项目 [F2MC-8FX-Programmer](https://github.com/EPCN-fla/F2MC-8FX-Programmer)，插件已全面适配 **固件 v0.3.0 与硬件 v1.2**（旧版 v0.2.0 固件也能基础兼容，但不带电压监测功能），**无需单独安装官方上位机**。

> 系统要求：USB HID 接口本身免驱，但本插件需要 VS Code `^1.123.0`（Windows 10/11、Linux 或 macOS；VS Code 已不再支持 Win7）。

#### ⚠️ 接线红线（通电前务必看一眼）

- **只接一根 USB**：板子上的 `J1` 和 `J4` 共用线路，**只能插其中一个**。
- **J2 只接 3 根线**：只接 **1（受控 5V）**、**3（DBG）**、**5（GND）**；**2（常供 3.3V）和 4（SWCLK）必须悬空不接**。
- **目标板必须断电**：**千万别让目标板自己通电**，也别接着串口/调试器往芯片倒灌电，否则会供电冲突或无法进入烧录模式。
- **别和其他上位机抢设备**：烧录前关掉官方 Studio、CLI、OpenOCD 或 probe-rs；烧录时也别让电脑休眠或启用 USB 选择性挂起。

#### 🛡️ 烧录流程与防变砖保护

以前最怕擦芯片把出厂时钟校准（CR Trimming）擦丢、或者供电不稳写坏芯片。现在插件按官方 v0.3.0 的安全流程帮你兜底：

```mermaid
flowchart LR
    A["连接 & 核对身份"] --> B["先备份原厂校准"]
    B --> C["检查 5V 电压"]
    C -->|"正常 (≥3.8V)"| D["整片擦除一次"]
    C -->|"偏低 (3.5~3.8V)"| C1["弹窗问你确认"]
    C1 -->|"确认继续"| D
    D --> E["恢复原厂校准"]
    E --> F["写入 & 逐字节核对"]
    F --> G["复位运行"]
```

用大白话说，插件在后台为你做了这些保护：
- **保住出厂校准**：未锁片会先悄悄读出本片的原厂校准值，擦完再原样写回并复查；如果擦除中途你点了取消，也会等校准写回完毕再停手，不会把芯片留在“校准空白”的半残状态。
- **不适合的芯片直接拦住**：非 Flash 器件（FRAM/掩膜）、不耐 5V 的 `MB95F31x/35x/37x`、需要 10V 复位的 `MB95F20x/21x/22x`，在上电之前就会直接弹窗拦截，不会硬烧。
- **供电异常不乱来**：电压在 `3.5V~3.8V` 偏低区间会先暂停并弹窗问你确认；低于 `3.5V`、过压或采样故障直接断电报错，绝不硬上。
- **擦除只跑一次、超时不瞎重试**：物理擦除启动后不可强行打断；万一遇到超时，插件会立刻停手保护现场并提醒你**别拔 USB、别断电**，等确认芯片不忙再处理。
- **读保护（安全锁）绝不误解锁**：**仅校验**和**读取备份**碰到加锁芯片会直接停止，绝不偷偷擦除；只有你主动点**烧录 / 擦除 / 恢复**时才会整片擦除解锁。

#### ⚙️ F2MC-LINK 常用设置与专属命令

- **写安全位**（默认关闭）：烧录校验通过后给芯片上读保护锁（`0xFFFC=0x01`），上锁后无法读出，解锁必须整片擦除（程序全丢）。
- **复位运行**（默认开启）：烧录完自动断电再上电，让板子直接跑起新程序。

| 命令面板搜索关键词 | 作用 |
| :--- | :--- |
| `仅校验目标` | 只读比对芯片内容和镜像文件，不擦除、不改数据，遇锁即停 |
| `读取并导出备份` | 按芯片真实 Flash 地址读出内容，支持导出完整 / 精简版 `.hex`、`.mhx` 以及完整 `.bin`（精简全空时不会覆盖生成空文件） |
| `链路恢复 (recover)` | **会清空芯片程序**：当芯片异常难以烧录时，做一次整擦 + 校准恢复 + 独立冷启动复验，用来排查链路是否恢复正常 |
| `查询 5V_OUT 电压` | 实时查看当前 5V 输出电压等级，以及最近一次擦除时的电压波动范围（需固件 ≥ v0.3.0） |

<details>
<summary><b>📖 展开查看进阶细节（电压分级、镜像清洗与型号库说明）</b></summary>

1. **5V_OUT 电压分级标准**（测的是开关后的输出电压，不含线束压降）：
   - `4.500–5.500 V`：正常，直接允许。
   - `4.200–4.499 V`：轻微压降，允许并记录日志。
   - `3.800–4.199 V`：欠压警告，允许但建议检查线束或负载。
   - `3.500–3.799 V`：严重欠压，**弹窗确认后仅对本次任务放行**（不沿用到下一次）。
   - `< 3.500 V` / `> 5.500 V` / ADC 故障：直接关电报错，禁止绕过。
2. **镜像文件自动清洗**：
   - 自动按内容识别 Intel HEX 和 S-record，严格校验字符、长度、校验和及地址上限。
   - 自动剔除 NVR 校准区（`0xFFBB~0xFFBF`）与安全位（`0xFFFC`）并记录提醒，避免烧坏校准或意外上锁。
   - 遇到同一地址数据冲突或地址越界（`< 0x1000` / `> 0xFFFF`），在擦芯片前就会直接报错拒绝；如果数据超出所选型号 Flash 范围，会在擦除前弹窗请你确认。
   - 导出的 `.bin` 不含地址信息，仅作紧凑备份，不能直接回烧。
3. **芯片型号库说明**：
   - 型号表源自 `res/896.csv`（共 216 款 `FMC8FX`，自动禁用 49 款不适用型号，放行 167 款），Flash 区间严格按 CSV 第 40 列真实 `RC` 段解析。
   - 型号在库不代表全部 167 款都做过真机实测，量产前请先用样片验证完整烧录、校验和复位流程。

</details>

---

### 2. 上海泽兆烧录器（Zeztek EasyProgramer）

- **使用步骤**：
  1. 确保工程编译输出为 **`.mhx` 或 `.s19`** 格式（泽兆不支持 Intel HEX）。
  2. 插上烧录器 USB，**保持目标板断电**（由烧录器给目标板供电）。
  3. 在 **设置 → 编程器配置** 选 `Zeztek`（可选离线/在线模式、5V/3.3V，串口默认自动检测）。
  4. 按 `F8` 或点击 **烧录**，等进度跑完即可。成功后弹窗会给出文件校验和，**直接对照盒子数码管显示的后 4 位**就能确认无误。
- **使用提醒**：
  - **驱动**：Windows 10/11 联网一般会自动装 CP210x 驱动；没识别时安装随盒子附带或 Silicon Labs 官网的 CP210x 驱动即可。
  - **连续烧录必看**：每次烧录完准备烧下一片前，**请先把烧录器断电重新上电**（盒子固件以此区分新会话）；离线模式下也可脱离电脑直接按盒子上的编程键烧录。
  - 烧录中途不要拔线或强行取消，避免盒子卡在异常状态。

---

<a id="roadmap"></a>

## 🗺️ 开发进度

- [x] 导入并解析 SOFTUNE 工作区（`.wsp` / `.prj`）与目录树管理
- [x] 集成 SOFTUNE 工具链，支持一键编译、清理与可视化构建器配置
- [x] 内置 C/C++ IntelliSense 配置，补全芯片 IO 寄存器
- [x] 支持上海泽兆烧录器一键烧录
- [x] 原生支持 F2MC-LINK（适配固件 v0.3.0 / 硬件 v1.2）：烧录、擦除、仅校验、读回备份、链路恢复、电压查询
- [ ] 支持烧录序列号写入
- [ ] 在线仿真调试功能

---

<a id="development"></a>

## 🛠️ 参与开发

欢迎提 Issue 或 PR！**提交 PR 时请选择最新的版本分支，不要直接提向 `main` 分支。**

<details>
<summary><b>🔧 展开查看本地开发环境搭建与打包命令</b></summary>

#### 环境准备
- **Node.js**：推荐通过 nvm 使用 `v20.20.2`
- **原生模块编译工具**（`node-hid` / `serialport` 需要）：Python `>= 3.10` + Visual Studio C++ 桌面开发工具（`>= 2017`）

> 📦 **双锁文件提醒**：本仓库同时维护 `yarn.lock`（首选）与 `package-lock.json`。如果增删或升级了依赖，请分别运行一次 `yarn install` 和 `npm install` 保持两份锁文件同步。

#### 常用命令

```bash
# 1. 安装依赖（推荐 yarn，或改用 npm install）
corepack enable yarn
yarn install

# 2. 运行 Lint 与离线单元测试（无需启动 VS Code）
npm run lint
npm run test:unit

# 3. 打包 .vsix（需先安装 @vscode/vsce）
vsce package --yarn   # 使用 npm 时改为 vsce package
```

打开工程后直接按 **F5** 即可启动扩展调试窗口。

</details>

---

## 👥 贡献者

感谢以下小伙伴对本项目的贡献：

<div align="center">
<table>
  <tr>
    <td align="center" width="160">
      <a href="https://github.com/EPCN-fla">
        <img src="https://github.com/EPCN-fla.png?size=100" width="72" height="72" alt="Fla1337" /><br />
        <b>Fla1337</b>
      </a><br />
      <sub>项目作者 · 核心架构与 F2MC-LINK</sub>
    </td>
    <td align="center" width="160">
      <a href="https://github.com/wwyr">
        <img src="https://github.com/wwyr.png?size=100" width="72" height="72" alt="DestinyW" /><br />
        <b>DestinyW</b>
      </a><br />
      <sub>构建修复 · 泽兆烧录器支持</sub>
    </td>
  </tr>
</table>
</div>

---

## 📄 许可证

本项目基于 [GPL-3.0 协议](LICENSE) 开源。
