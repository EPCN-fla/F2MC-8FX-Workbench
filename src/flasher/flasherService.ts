// 烧录分发器：按编程器设置 programmerType 选择烧录器实现。
// 泽兆（串口）见 zeztek/zeztekFlasher.ts；F2MC-LINK（CMSIS-DAP HID）见 f2mcLink/f2mcLinkFlasher.ts。

import * as vscode from 'vscode';

import type { BuildLayout } from '../build/buildRunner';
import { getProgrammerSettings } from '../common/programmerSettings';
import { runF2mcLinkDownload, runF2mcLinkErase, runF2mcLinkPowerStatus, runF2mcLinkReadout, runF2mcLinkRecover, runF2mcLinkVerify } from './f2mcLink/f2mcLinkFlasher';
import { runZeztekDownload } from './zeztek/zeztekFlasher';

let activeFlasherTask: string | undefined;

/** 串行化全部烧录器会话：禁止并发双击快捷键或叠加命令同时访问同一 USB/串口编程器 */
async function runExclusiveFlasherTask(taskLabel: string, run: () => Promise<void>): Promise<void> {
	if (activeFlasherTask !== undefined) {
		void vscode.window.showWarningMessage(`当前正在执行“${activeFlasherTask}”，请等待完成后再执行“${taskLabel}”。`);
		return;
	}
	activeFlasherTask = taskLabel;
	try {
		await run();
	} finally {
		activeFlasherTask = undefined;
	}
}

export async function runFlashDownload(layout: BuildLayout | undefined, outputChannel: vscode.OutputChannel, extensionPath: string): Promise<void> {
	await runExclusiveFlasherTask('烧录', async () => {
		if (getProgrammerSettings().programmerType === 'f2mcLink') {
			await runF2mcLinkDownload(layout, outputChannel, extensionPath);
			return;
		}
		await runZeztekDownload(layout, outputChannel);
	});
}

export async function runFlashErase(outputChannel: vscode.OutputChannel, cpuName?: string, extensionPath?: string): Promise<void> {
	await runExclusiveFlasherTask('擦除', async () => {
		if (getProgrammerSettings().programmerType === 'f2mcLink') {
			await runF2mcLinkErase(outputChannel, cpuName, extensionPath);
			return;
		}
		void vscode.window.showWarningMessage('泽兆烧录器暂不支持单独擦除（烧录流程已包含自动擦除）。');
	});
}

export async function runFlashVerify(layout: BuildLayout | undefined, outputChannel: vscode.OutputChannel, extensionPath: string): Promise<void> {
	await runExclusiveFlasherTask('仅校验', async () => {
		if (getProgrammerSettings().programmerType === 'f2mcLink') {
			await runF2mcLinkVerify(layout, outputChannel, extensionPath);
			return;
		}
		void vscode.window.showWarningMessage('独立“仅校验”命令目前仅支持 F2MC-LINK 编程器（泽兆烧录流程内含盒子校验）。');
	});
}

export async function runFlashReadout(cpuName: string | undefined, outputChannel: vscode.OutputChannel, extensionPath: string): Promise<void> {
	await runExclusiveFlasherTask('读取备份', async () => {
		if (getProgrammerSettings().programmerType === 'f2mcLink') {
			await runF2mcLinkReadout(cpuName, outputChannel, extensionPath);
			return;
		}
		void vscode.window.showWarningMessage('独立“读取备份”目前仅支持 F2MC-LINK 编程器。');
	});
}

export async function runFlashRecover(cpuName: string | undefined, outputChannel: vscode.OutputChannel, extensionPath: string): Promise<void> {
	await runExclusiveFlasherTask('链路恢复', async () => {
		if (getProgrammerSettings().programmerType === 'f2mcLink') {
			await runF2mcLinkRecover(cpuName, outputChannel, extensionPath);
			return;
		}
		void vscode.window.showWarningMessage('“链路恢复 (recover)”目前仅支持 F2MC-LINK 编程器。');
	});
}

export async function runFlashPowerStatus(outputChannel: vscode.OutputChannel): Promise<void> {
	await runExclusiveFlasherTask('电压查询', async () => {
		if (getProgrammerSettings().programmerType === 'f2mcLink') {
			await runF2mcLinkPowerStatus(outputChannel);
			return;
		}
		void vscode.window.showWarningMessage('5V_OUT 电压分级查询目前仅支持 F2MC-LINK 编程器。');
	});
}
