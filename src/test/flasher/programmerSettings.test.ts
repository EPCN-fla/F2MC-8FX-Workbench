// programmerSettingsModel 运行时校验单元测试。
import { deepEqual, equal } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_PROGRAMMER_SETTINGS, isProgrammerSettingValueValid, resolveProgrammerSettings } from '../../common/programmerSettingsModel';

describe('programmerSettingsModel 运行时校验', () => {
	it('合法 stored 值完整保留并优先于 legacy 回退', () => {
		const stored = {
			programmerType: 'f2mcLink',
			programmerMode: 'online',
			programmerPower: '3.3V',
			f2mcLinkSecure: true,
			f2mcLinkReset: false,
			programmerPort: 'COM7'
		};
		const legacy = { programmerType: 'zezhao', f2mcLinkSecure: false };
		deepEqual(resolveProgrammerSettings(stored, legacy), stored);
	});

	it('类型或枚举非法的脏值逐字段回退：stored 脏 → legacy 合法则取 legacy，否则取默认', () => {
		const stored = {
			programmerType: 'bad-type',
			programmerMode: 123,
			programmerPower: '12V',
			f2mcLinkSecure: 'true',
			f2mcLinkReset: 1,
			programmerPort: ''
		};
		const legacy = {
			programmerType: 'f2mcLink',
			programmerMode: 'online',
			programmerPower: '3.3V',
			f2mcLinkSecure: true,
			f2mcLinkReset: false,
			programmerPort: 'COM99'
		};
		deepEqual(resolveProgrammerSettings(stored, legacy), {
			programmerType: 'f2mcLink',
			programmerMode: 'online',
			programmerPower: '3.3V',
			f2mcLinkSecure: true,
			f2mcLinkReset: false,
			programmerPort: 'auto' // programmerPort 不走 legacy 回退（与原版一致），脏值回默认 auto
		});
	});

	it('stored 非对象/null/undefined/数组时不抛异常且回退到 legacy/默认', () => {
		for (const bad of [null, undefined, 42, 'string', []]) {
			deepEqual(resolveProgrammerSettings(bad, { f2mcLinkReset: false }), { ...DEFAULT_PROGRAMMER_SETTINGS, f2mcLinkReset: false });
		}
		deepEqual(resolveProgrammerSettings(undefined), DEFAULT_PROGRAMMER_SETTINGS);
	});

	it('部分字段脏值不污染其它合法字段；isProgrammerSettingValueValid 校验严格', () => {
		const got = resolveProgrammerSettings({ f2mcLinkSecure: true, f2mcLinkReset: 'yes' });
		equal(got.f2mcLinkSecure, true);
		equal(got.f2mcLinkReset, true);
		equal(isProgrammerSettingValueValid('programmerPort', '   '), false);
		equal(isProgrammerSettingValueValid('programmerPort', 'COM3'), true);
		equal(isProgrammerSettingValueValid('programmerPower', '5v'), false);
		equal(isProgrammerSettingValueValid('f2mcLinkSecure', 0), false);
	});
});
