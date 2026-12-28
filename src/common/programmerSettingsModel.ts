// 编程器设置的纯数据模型与运行时校验（不依赖 vscode 模块，便于单元测试与持久化脏数据防御）。
// 存储位置为 globalState（Memento），旧版本兼容回退读取 settings.json 的同名键（只读）。

export type ProgrammerType = 'zezhao' | 'f2mcLink';
export type ProgrammerMode = 'online' | 'offline';
export type ProgrammerPower = '5V' | '3.3V';

export interface ProgrammerSettings {
	programmerType: ProgrammerType;
	programmerMode: ProgrammerMode;
	programmerPower: ProgrammerPower;
	f2mcLinkSecure: boolean;
	f2mcLinkReset: boolean;
	programmerPort: string;
}

export const DEFAULT_PROGRAMMER_SETTINGS: ProgrammerSettings = {
	programmerType: 'zezhao',
	programmerMode: 'offline',
	programmerPower: '5V',
	f2mcLinkSecure: false,
	f2mcLinkReset: true,
	programmerPort: 'auto'
};

type SettingsKey = keyof ProgrammerSettings;

/** 校验某个设置键的值是否符合合法类型与枚举（programmerPort 必须为非空白字符串） */
export function isProgrammerSettingValueValid<K extends SettingsKey>(key: K, value: unknown): value is ProgrammerSettings[K] {
	switch (key) {
		case 'programmerType':
			return value === 'zezhao' || value === 'f2mcLink';
		case 'programmerMode':
			return value === 'online' || value === 'offline';
		case 'programmerPower':
			return value === '5V' || value === '3.3V';
		case 'f2mcLinkSecure':
		case 'f2mcLinkReset':
			return typeof value === 'boolean';
		case 'programmerPort':
			return typeof value === 'string' && value.trim().length > 0;
	}
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * 按 stored（globalState）→ legacy（settings.json 回退，仅非 port 键）→ DEFAULT 的优先级逐字段解析，
 * 每一层都先校验值类型与枚举合法性，脏值不会穿透到返回值。
 */
export function resolveProgrammerSettings(stored: unknown, legacy: unknown = {}): ProgrammerSettings {
	const s = asRecord(stored);
	const l = asRecord(legacy);
	const result = { ...DEFAULT_PROGRAMMER_SETTINGS };
	const keys: SettingsKey[] = ['programmerType', 'programmerMode', 'programmerPower', 'f2mcLinkSecure', 'f2mcLinkReset', 'programmerPort'];
	for (const key of keys) {
		if (isProgrammerSettingValueValid(key, s[key])) {
			assignKey(result, key, s[key]);
		} else if (key !== 'programmerPort' && isProgrammerSettingValueValid(key, l[key])) {
			assignKey(result, key, l[key]);
		}
	}
	return result;
}

function assignKey<K extends SettingsKey>(target: ProgrammerSettings, key: K, value: ProgrammerSettings[K]): void {
	target[key] = value;
}
