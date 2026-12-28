// 编程器设置存储：持久化到 globalState（Memento），不注册到 package.json configuration——
// 这些选项只在插件“设置”视图中编辑，VS Code 不允许写入未注册的配置键。
// 兼容：早期版本写入 settings.json 的同名键作为回退值读取（只读，不再写入）。
// 运行时防护：globalState 中的值经 programmerSettingsModel 做类型与枚举校验，防脏数据导致逻辑误判。

import * as vscode from 'vscode';
import { isProgrammerSettingValueValid, resolveProgrammerSettings, type ProgrammerSettings } from './programmerSettingsModel';

export type { ProgrammerMode, ProgrammerPower, ProgrammerSettings, ProgrammerType } from './programmerSettingsModel';

const STORAGE_KEY = 'f2mc-8fx-workbench.programmerSettings';
const CONFIG_SECTION = 'f2mc-8fx-workbench';

let storage: vscode.Memento | undefined;

export function initProgrammerSettings(memento: vscode.Memento): void {
	storage = memento;
}

export function getProgrammerSettings(): ProgrammerSettings {
	const stored = storage?.get<unknown>(STORAGE_KEY);
	const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
	const legacy: Partial<Record<keyof ProgrammerSettings, unknown>> = {
		programmerType: cfg.get<unknown>('programmerType'),
		programmerMode: cfg.get<unknown>('programmerMode'),
		programmerPower: cfg.get<unknown>('programmerPower'),
		f2mcLinkSecure: cfg.get<unknown>('f2mcLinkSecure'),
		f2mcLinkReset: cfg.get<unknown>('f2mcLinkReset')
	};
	return resolveProgrammerSettings(stored, legacy);
}

export async function updateProgrammerSetting<K extends keyof ProgrammerSettings>(key: K, value: ProgrammerSettings[K]): Promise<void> {
	if (!storage) {
		throw new Error('编程器设置存储未初始化');
	}
	if (!isProgrammerSettingValueValid(key, value)) {
		throw new Error(`编程器设置项 ${String(key)} 的值不合法：${String(value)}`);
	}
	await storage.update(STORAGE_KEY, { ...getProgrammerSettings(), [key]: value });
}
