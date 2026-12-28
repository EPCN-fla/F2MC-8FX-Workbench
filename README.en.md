<div align="center">

<img src="res/icon/app_icon.png" width="96" height="96" alt="F2MC-8FX Workbench Logo" />

# F2MC-8FX Workbench

**Leave legacy SOFTUNE behind — import projects, write code with IntelliSense, build, and flash Fujitsu F2MC-8L/8FX MCUs right inside VS Code.**

[![Version](https://img.shields.io/badge/Version-0.2.2-1F6FEB?style=flat-square)](CHANGELOG.md)
[![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.123.0-007ACC?style=flat-square&logo=visualstudiocode&logoColor=white)](package.json)
[![F2MC-LINK](https://img.shields.io/badge/F2MC--LINK-FW%20v0.3.0-2EA44F?style=flat-square)](https://github.com/EPCN-fla/F2MC-8FX-Programmer)
[![License](https://img.shields.io/github/license/EPCN-fla/F2MC-8FX-Workbench?style=flat-square&color=orange)](LICENSE)
[![Stars](https://img.shields.io/github/stars/EPCN-fla/F2MC-8FX-Workbench?style=flat-square)](https://github.com/EPCN-fla/F2MC-8FX-Workbench/stargazers)

[简体中文](README.md) &nbsp;|&nbsp; **English**

[Quick Start](#quick-start) · [Flashing Guide](#flashing) · [Shortcuts & Commands](#shortcuts) · [Roadmap](#roadmap) · [Development](#development) · [Changelog](CHANGELOG.md)

</div>

---

## ✨ Why Use This Extension?

Classic SOFTUNE Workbench feels dated and awkward to edit in. With **F2MC-8FX Workbench**, your whole workflow stays inside VS Code:

- **📂 Seamless Project Import**: Open existing `.wsp` / `.prj` workspaces directly and manage virtual folders and source files just like SOFTUNE.
- **🧠 Proper Code Completion**: Automatically configures Microsoft's C/C++ extension so MCU IO registers and dialect keywords resolve cleanly instead of showing red squiggles.
- **⚙️ Visual Build Options**: Tweak compiler, assembler, and linker settings from a clean UI instead of editing cryptic flags by hand.
- **⚡ One-Click Build & Flash**: Hit `F7` to compile `.mhx` / `.hex` outputs and `F8` to flash your board with either **F2MC-LINK** or **Zeztek EasyProgramer**.

---

<a id="quick-start"></a>

## 🚀 Quick Start

Get up and running in 5 simple steps:

```mermaid
flowchart LR
    A["1. Import .wsp Project"] --> B["2. Set SOFTUNE Path"]
    B --> C["3. Code & IntelliSense"]
    C --> D["4. Build (F7)"]
    D --> E["5. Pick Programmer & Flash (F8)"]
```

1. **Install Companion Extension**: Make sure Microsoft **C/C++ (`ms-vscode.cpptools`)** is installed (normally installed automatically as a dependency).
2. **Point to SOFTUNE Compiler**: The extension does not bundle a compiler. Open **F2MC-8FX Helper → Settings → Toolchain Install**, or set `f2mc-8fx-workbench.compilerPath` in VS Code Settings to your SOFTUNE folder (e.g. `D:\SOFTUNE` or its `Bin` subfolder).
3. **Import Your Workspace**: Open **F2MC-8FX Helper** in the Activity Bar, click **Import**, pick your `.wsp` file, and switch to the generated VS Code workspace.
4. **Select MCU & Build**: Verify your target chip under **Settings → Chip Selection**, then press `F7` (or click **Build** in the status bar).
5. **Connect & Flash**: Choose your programmer under **Settings → Programmer Config**, wire up the target board, and press `F8` (or click **Flash**). Detailed logs appear in **Output → `F2MC-8FX Build`**.

---

<a id="shortcuts"></a>

## ⌨️ Shortcuts & Commands

| Action | Shortcut | What It Does |
| :--- | :---: | :--- |
| **Build** | `F7` | Compiles the active project into `.mhx` / `.hex` firmware files |
| **Flash** | `F8` | Downloads and verifies firmware using the selected programmer |
| **Chip Erase** | `F9` | Erases target flash (F2MC-LINK also works without an open project and preserves calibration) |

> 💡 When **F2MC-LINK** is selected, open the Command Palette (`Ctrl+Shift+P`) for 4 extra tools: **Verify Only (no erase)**, **Readout & Export Backup**, **Link Recovery (`recover`)**, and **Check 5V_OUT Voltage**.

---

<a id="flashing"></a>

## 🔥 Flashing Guide

Pick your programmer under **Settings → Programmer Config → Model**. Here is a quick side-by-side overview:

| Feature | F2MC-LINK (Open-Source DIY) | Zeztek EasyProgramer |
| :--- | :--- | :--- |
| **Interface & Driver** | USB HID — driverless plug-and-play | USB Serial (CP210x driver) |
| **Image Formats** | Intel HEX (`.hex/.ihx/.ehx`) & S-record (`.mhx/.s19/.mot`) | S-record only (`.mhx/.s19`) |
| **Supported MCUs** | Built-in 216 `FMC8FX` table (167 allowed; incompatible parts auto-blocked) | `MB95F636H/K` (verified), `MB95F634H/K` (table aligned, unverified) |
| **Target Power** | **Fixed switched 5 V** (no 3.3 V mode) | Switchable 5 V / 3.3 V |
| **Extra Capabilities** | Flash, standalone erase, verify-only, readout export, recovery, voltage monitor | Online & offline modes (supports standalone button flashing) |

---

### 1. F2MC-LINK Programmer (Recommended)

Works natively with the open-source [F2MC-8FX-Programmer](https://github.com/EPCN-fla/F2MC-8FX-Programmer) and is fully adapted to **Firmware v0.3.0 & Hardware v1.2** (backward compatible with v0.2.0 firmware, minus voltage monitoring). **No external host software required.**

> System note: USB HID requires no driver, while this extension targets VS Code `^1.123.0` (Windows 10/11, Linux, or macOS — Windows 7 is no longer supported by VS Code).

#### ⚠️ Wiring Rules (Read Before Plugging In)

- **One USB Port Only**: `J1` and `J4` share the same USB bus — **never plug into both at once**.
- **Connect Only 3 Pins on J2**: Wire **Pin 1 (Switched 5 V)**, **Pin 3 (DBG)**, and **Pin 5 (GND)**. **Leave Pin 2 (Always-on 3.3 V) and Pin 4 (SWCLK) disconnected.**
- **Keep the Target Board Unpowered**: **Never connect external power** alongside the programmer's 5 V output, and disconnect UART/debugger adapters that might back-power the MCU through I/O pins.
- **Avoid Tool Conflicts**: Close official F2MC Studio, CLI, OpenOCD, or probe-rs before flashing. Also disable PC sleep and USB selective suspend during flash/erase operations.

#### 🛡️ Built-In Safety Flow

Erasing a chip used to risk wiping its factory CR clock calibration or bricking a board on brownout. The extension now follows the full v0.3.0 safety flow automatically:

```mermaid
flowchart LR
    A["Connect & Verify ID"] --> B["Back Up Factory CR Trim"]
    B --> C["Check 5V Supply"]
    C -->|"OK (≥3.8V)"| D["Single Chip Erase"]
    C -->|"Low (3.5~3.8V)"| C1["Ask Confirmation"]
    C1 -->|"Approve"| D
    D --> E["Restore CR Trim"]
    E --> F["Write & Byte-by-Byte Verify"]
    F --> G["Reset & Run"]
```

In plain terms, here is how it protects your hardware:
- **Preserves Factory Calibration**: On unlocked chips, your chip's own factory CR calibration bytes are backed up before erasing and restored right afterward. Even if you click Cancel mid-erase, the extension finishes restoring calibration before stopping.
- **Blocks Incompatible Chips Early**: FRAM/mask parts, 3.6 V-max series (`MB95F31x/35x/37x`), and 10 V-RSTX series (`MB95F20x/21x/22x`) are blocked before power is ever turned on.
- **Safe Voltage Handling**: If 5 V output sags into `3.5–3.8 V`, the extension pauses and asks for your explicit confirmation for that job only. Below `3.5 V`, overvoltage, or ADC faults shut off power immediately.
- **No Blind Retries on Erase/Timeout**: Chip erase runs at most once and cannot be aborted mid-flight. If a timeout ever happens, the extension stops sending commands to preserve the state and tells you **not to unplug USB or cut power** until the chip is idle.
- **Read-Only Operations Never Auto-Unlock**: **Verify Only** and **Readout** stop immediately on security-locked chips instead of wiping them. Only **Flash**, **Erase**, or **Recover** will perform a full-chip unlock erase.

#### ⚙️ Key Settings & Command Palette Tools

- **Write Security Bit** (default: Off): Enables Flash read protection (`0xFFFC=0x01`) after verification passes. Once locked, reading is blocked and unlocking requires a full chip erase (losing all firmware).
- **Reset & Run** (default: On): Automatically power-cycles the target after flashing so your new firmware starts right away.

| Command Palette Tool | What It Does |
| :--- | :--- |
| **Verify Only (no erase)** | Compares chip flash against an image file byte-by-byte without erasing; stops if locked |
| **Readout & Export Backup** | Reads real Flash regions (skipping unmapped gaps) and exports Full/Compact `.hex`/`.mhx` or Full `.bin` (refuses to overwrite files if compact output is empty) |
| **Link Recovery (`recover`)** | **Destructive (wipes user code)**: performs a single chip erase, restores/checks CR calibration, and runs an independent cold-start check to verify link recovery |
| **Check 5V_OUT Voltage** | Reads live 5 V output level and voltage min/max recorded during the latest erase (requires FW ≥ v0.3.0) |

<details>
<summary><b>📖 Advanced Technical Details (Voltage Tiers, Image Cleaning & Chip Table)</b></summary>

1. **5V_OUT Voltage Tiers** (measured after the power switch, excluding cable drop):
   - `4.500–5.500 V`: Normal — allowed directly.
   - `4.200–4.499 V`: Slight drop — allowed and logged.
   - `3.800–4.199 V`: Undervoltage warning — allowed; check cables/load.
   - `3.500–3.799 V`: Severe undervoltage — **prompts for one-job confirmation** (never reused on the next task).
   - `< 3.500 V` / `> 5.500 V` / ADC fault: Power cut immediately; cannot be bypassed.
2. **Automatic Image Cleaning**:
   - Detects Intel HEX vs. Motorola S-record by content and strictly validates hex digits, lengths, checksums, and 16-bit address bounds.
   - Strips NVR calibration bytes (`0xFFBB–0xFFBF`) and the security byte (`0xFFFC`) automatically with log warnings so firmware images cannot accidentally corrupt calibration or lock the MCU.
   - Rejects conflicting bytes at the same address or `< 0x1000` / `> 0xFFFF` records before touching the target; prompts for confirmation before erasing if bytes fall outside the selected MCU's Flash map.
   - Exported `.bin` files contain raw concatenated Flash segments without address metadata and cannot be re-flashed directly.
3. **MCU Table Coverage**:
   - Loaded from `res/896.csv` (216 `FMC8FX` entries: 49 auto-blocked, 167 allowed), parsing real Flash segments from column 40 (`RC` entries).
   - Being listed does not mean every single part has been hardware-tested; always validate on a sample board before mass production.

</details>

---

### 2. Zeztek EasyProgramer

- **How to Flash**:
  1. Build your project into **`.mhx` or `.s19`** format (Intel HEX is not supported).
  2. Plug in the Zeztek USB programmer and **keep the target board unpowered** (powered by the programmer box).
  3. Select `Zeztek` under **Settings → Programmer Config** (choose Offline/Online mode, 5 V / 3.3 V; serial port auto-detects by default).
  4. Press `F8` or click **Flash**. When done, match the last 4 hex digits of the reported checksum against the programmer's 7-segment display.
- **Good to Know**:
  - **Driver**: Windows 10/11 usually installs the CP210x USB-to-UART driver automatically; otherwise install it from Silicon Labs or your programmer bundle.
  - **Consecutive Flashes**: **Power-cycle the programmer box between flashes** (its firmware requires a fresh power-up for each new session). In Offline mode, you can also disconnect from PC and press the box's physical button to flash.
  - Do not unplug or force-cancel mid-flash.

---

<a id="roadmap"></a>

## 🗺️ Roadmap

- [x] Import & manage SOFTUNE workspaces (`.wsp` / `.prj`) and virtual folders
- [x] SOFTUNE build & clean integration with visual builder options
- [x] Built-in C/C++ IntelliSense provider for MCU IO registers
- [x] Zeztek EasyProgramer one-click flashing
- [x] Native F2MC-LINK support (FW v0.3.0 / HW v1.2): flash, erase, verify-only, readout backup, recovery & voltage check
- [ ] Serial number programming
- [ ] On-chip debugging / emulation

---

<a id="development"></a>

## 🛠️ Development

Issues and pull requests are welcome! **Please open PRs against the latest version branch rather than `main`.**

<details>
<summary><b>🔧 Local Setup, Testing & Packaging</b></summary>

#### Prerequisites
- **Node.js**: `v20.20.2` recommended (via nvm)
- **Native build tools** (required by `node-hid` & `serialport`): Python `>= 3.10` + Visual Studio Desktop Development with C++ (`>= 2017`)

> 📦 **Dual Lockfiles**: This repository keeps both `yarn.lock` (preferred) and `package-lock.json`. Whenever dependencies change, run both `yarn install` and `npm install` to keep them in sync.

#### Common Commands

```bash
# 1. Install dependencies (yarn preferred, or use npm install)
corepack enable yarn
yarn install

# 2. Run linter & offline unit tests (no VS Code GUI needed)
npm run lint
npm run test:unit

# 3. Package .vsix (requires @vscode/vsce)
vsce package --yarn   # or: vsce package
```

Press **F5** in VS Code to launch the Extension Development Host.

</details>

---

## 👥 Contributors

Thanks to everyone who has contributed to this project:

<div align="center">
<table>
  <tr>
    <td align="center" width="160">
      <a href="https://github.com/EPCN-fla">
        <img src="https://github.com/EPCN-fla.png?size=100" width="72" height="72" alt="Fla1337" /><br />
        <b>Fla1337</b>
      </a><br />
      <sub>Creator · Core & F2MC-LINK</sub>
    </td>
    <td align="center" width="160">
      <a href="https://github.com/wwyr">
        <img src="https://github.com/wwyr.png?size=100" width="72" height="72" alt="DestinyW" /><br />
        <b>DestinyW</b>
      </a><br />
      <sub>Build Fixes · Zeztek Flasher</sub>
    </td>
  </tr>
</table>
</div>

---

## 📄 License

Licensed under the [GPL-3.0 License](LICENSE).
