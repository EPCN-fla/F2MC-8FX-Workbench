// 两套芯片表一致性：f2mcLink/chipdef（数据源 res/896.csv 第 40 列 RC 段）与 zeztek/mcuTable。
// 泽兆重叠型号的每个 4KB 块地址都必须落在 f2mcLink 的真实 Flash 区间内，避免切换编程器后地址口径冲突。
// 运行：npm run compile && npm run test:flasher
import * as fs from 'node:fs';
import * as path from 'node:path';
import { equal, ok } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { findChipByName, isValidAddr, parseChipsCsv } from '../../flasher/f2mcLink/chipdef';
import { BUILTIN_MCUS, blockAddrs, mcuAliases, totalKb } from '../../flasher/zeztek/mcuTable';

describe('chipTableConsistency', () => {
	it('mcuTable 全部型号的 Flash 容量与块地址落在 896.csv RC 映射内', () => {
		const csvPath = path.join(__dirname, '../../../res/896.csv');
		const chips = parseChipsCsv(fs.readFileSync(csvPath, 'latin1'));
		for (const mcu of BUILTIN_MCUS) {
			const matched = mcuAliases(mcu)
				.map(alias => findChipByName(chips, alias))
				.find(chip => chip !== undefined);
			ok(matched, `${mcu.name} 应在 896.csv 中存在`);
			equal(matched.upperLow, mcu.start, `${mcu.name} 最高段起始地址不一致`);
			equal(matched.flashBytes, totalKb(mcu) * 1024, `${mcu.name} Flash 容量不一致`);
			for (const blockStart of blockAddrs(mcu)) {
				ok(isValidAddr(matched, blockStart), `${mcu.name} 块起点 0x${blockStart.toString(16)} 不在 Flash 区间`);
				ok(isValidAddr(matched, blockStart + 0xFFF), `${mcu.name} 块末 0x${(blockStart + 0xFFF).toString(16)} 不在 Flash 区间`);
				ok(
					matched.ranges.some(([start, end]) => blockStart >= start && blockStart + 0xFFF <= end),
					`${mcu.name} 4KB 块 0x${blockStart.toString(16)} 不得跨区间空洞`
				);
			}
		}
	});
});
