// 烧录分发器：按编程器设置 programmerType 选择烧录器实现。
// 泽兆（串口）见 zeztek/zeztekFlasher.ts；F2MC-LINK（CMSIS-DAP HID）见 f2mcLink/f2mcLinkFlasher.ts。

import * as vscode from 'vscode';

import type { BuildLayout } from '../build/buildRunner';
import { getProgrammerSettings } from '../common/programmerSettings';
import { runF2mcLinkDownload, runF2mcLinkErase, runF2mcLinkPowerStatus, runF2mcLinkReadout, runF2mcLinkRecover, runF2mcLinkVerify } from './f2mcLink/f2mcLinkFlasher';
import { runZeztekDownload } from './zeztek/zeztekFlasher';

export async function runFlashDownload(layout: BuildLayout | undefined, outputChannel: vscode.OutputChannel, extensionPath: string): Promise<void> {
	if (getProgrammerSettings().programmerType === 'f2mcLink') {
		await runF2mcLinkDownload(layout, outputChannel, extensionPath);
		return;
	}
	await runZeztekDownload(layout, outputChannel);
}

export async function runFlashErase(outputChannel: vscode.OutputChannel, cpuName?: string, extensionPath?: string): Promise<void> {
	if (getProgrammerSettings().programmerType === 'f2mcLink') {
		await runF2mcLinkErase(outputChannel, cpuName, extensionPath);
		return;
	}
	void vscode.window.showWarningMessage('泽兆烧录器暂不支持单独擦除（烧录流程已包含自动擦除）。');
}


export async function runFlashVerify(layout: BuildLayout | undefined, outputChannel: vscode.OutputChannel, extensionPath: string): Promise<void> {
if (getProgrammerSettings().programmerType === 'f2mcLink') {
await runF2mcLinkVerify(layout, outputChannel, extensionPath);
return;
}
void vscode.window.showWarningMessage('独立“仅校验”命令目前仅支持 F2MC-LINK 编程器（泽兆烧录流程内含盒子校验）。');
}

export async function runFlashReadout(cpuName: string | undefined, outputChannel: vscode.OutputChannel, extensionPath: string): Promise<void> {
if (getProgrammerSettings().programmerType === 'f2mcLink') {
await runF2mcLinkReadout(cpuName, outputChannel, extensionPath);
return;
}
void vscode.window.showWarningMessage('独立“读取备份”目前仅支持 F2MC-LINK 编程器。');
}

export async function runFlashRecover(cpuName: string | undefined, outputChannel: vscode.OutputChannel, extensionPath: string): Promise<void> {
if (getProgrammerSettings().programmerType === 'f2mcLink') {
await runF2mcLinkRecover(cpuName, outputChannel, extensionPath);
return;
}
void vscode.window.showWarningMessage('“链路恢复 (recover)”目前仅支持 F2MC-LINK 编程器。');
}

export async function runFlashPowerStatus(outputChannel: vscode.OutputChannel): Promise<void> {
if (getProgrammerSettings().programmerType === 'f2mcLink') {
await runF2mcLinkPowerStatus(outputChannel);
return;
}
void vscode.window.showWarningMessage('5V_OUT 电压分级查询目前仅支持 F2MC-LINK 编程器。');
}
