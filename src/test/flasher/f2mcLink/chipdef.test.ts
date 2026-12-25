// F2MC-LINK 型号库单元测试（对齐官方 v0.3.0 chipdef.rs 行为）。
// 运行：npm run compile && npm run test:flasher
import * as fs from 'node:fs';
import * as path from 'node:path';
import { deepEqual, equal, ok } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { findChipByName, interfaceError, interfaceErrorForName, isValidAddr, parseChipsCsv, rangesDesc } from '../../../flasher/f2mcLink/chipdef';

/** 构造补足 40 列的测试 CSV 行：cols[2] 最高段、cols[39] 完整 RC 区间表 */
function csvRow(name: string, col2: string, col39: string | undefined, family = 'FMC8FX'): string {
	const cols = Array<string>(40).fill('0');
	cols[0] = name;
	cols[1] = family;
	cols[2] = col2;
	if (col39 !== undefined) {
		cols[39] = col39;
	} else {
		cols.splice(39, 1); // 仅 39 列，缺第 40 列
	}
	return cols.join(',');
}

const SAMPLE_CSV = [
	'08,33,01_2012.06.01,,,',
	csvRow('MB95F636H', '0x8000:0xFFFF', '2:0x1000:0x1fff:RC:0x8000:0xffff:RC'),
	csvRow('MB95F632H', '0xF000:0xFFFF', '2:0x1000:0x1fff:RC:0xf000:0xffff:RC'),
	csvRow('MB95F698K', '0x1000:0xFFFF', '1:0x1000:0xffff:RC'),
	csvRow('MB95F262H', '0xF000:0xFFFF', '2:0xb000:0xbfff:RC:0xf000:0xffff:RC'),
	csvRow('MB95F104AMS', '0xC000:0xFFFF', '1:0xC000:0xffff:RC'),
	csvRow('MB95R203', '0xE000:0xFFFF', '1:0xE000:0xffff:RC'),
	csvRow('MB95F314E', '0xC000:0xFFFF', '2:0x1000:0x1fff:RC:0xC000:0xffff:RC'),
	csvRow('MB95F210H', '0xF000:0xFFFF', '1:0xF000:0xffff:RC'),
	csvRow('MB90F123', '0x8000:0xFFFF', '1:0x8000:0xffff:RC', 'FMC8L'),
	// 第 40 列缺失或格式非法：必须整行跳过，不能退回用第 3 列猜下 bank
	csvRow('MB95FMISSING', '0xF000:0xFFFF', undefined),
	csvRow('MB95FBADRC', '0xF000:0xFFFF', '1:0xf000:0xffff:RA'),
	csvRow('MB95FGAP', '0xF000:0xFFFF', '1:0xf000:0xfeff:RC'), // 未覆盖到 0xFFFF
	csvRow('MB95FOVERLAP', '0x8000:0xFFFF', '2:0x1000:0x8fff:RC:0x8000:0xffff:RC') // 区间重叠
].join('\n');

describe('f2mcLink/chipdef', () => {
	it('只收录 FMC8FX 且第 40 列 RC 区间合法的型号，并按名称排序', () => {
		const chips = parseChipsCsv(SAMPLE_CSV);
		deepEqual(
			chips.map(chip => chip.name),
			['MB95F104AMS', 'MB95F210H', 'MB95F262H', 'MB95F314E', 'MB95F632H', 'MB95F636H', 'MB95F698K', 'MB95R203']
		);
	});

	it('双 bank 型号按真实 RC 段计算区间与容量', () => {
		const chips = parseChipsCsv(SAMPLE_CSV);
		const f636 = findChipByName(chips, 'MB95F636H');
		ok(f636);
		deepEqual(f636.ranges, [
			[0x1000, 0x1FFF],
			[0x8000, 0xFFFF]
		]);
		equal(f636.upperLow, 0x8000);
		equal(f636.flashBytes, 36 * 1024);
		equal(isValidAddr(f636, 0x8000), true);
		equal(isValidAddr(f636, 0x1000), true);
		equal(isValidAddr(f636, 0x1FFF), true);
		equal(isValidAddr(f636, 0x2000), false);
		equal(isValidAddr(f636, 0x7000), false);
		equal(isValidAddr(f636, 0xFFFF), true);
		equal(isValidAddr(f636, 0x10000), false);
		equal(isValidAddr(f636, 0x1FFBB), false);
		equal(rangesDesc(f636), '0x1000~0x1FFF + 0x8000~0xFFFF');
	});

	it('0xB000 低段型号：不虚构 0x1000 下 bank，也不漏掉 0xB000~0xBFFF', () => {
		const chips = parseChipsCsv(SAMPLE_CSV);
		const f262 = findChipByName(chips, 'MB95F262H');
		ok(f262);
		deepEqual(f262.ranges, [
			[0xB000, 0xBFFF],
			[0xF000, 0xFFFF]
		]);
		equal(f262.flashBytes, 8 * 1024);
		equal(isValidAddr(f262, 0x1000), false);
		equal(isValidAddr(f262, 0x1FFF), false);
		equal(isValidAddr(f262, 0xB000), true);
		equal(isValidAddr(f262, 0xBFFF), true);
		equal(isValidAddr(f262, 0xC000), false);
	});

	it('无低 bank 单段型号不额外添加 0x1000~0x1FFF', () => {
		const chips = parseChipsCsv(SAMPLE_CSV);
		const f104 = findChipByName(chips, 'MB95F104AMS');
		ok(f104);
		deepEqual(f104.ranges, [[0xC000, 0xFFFF]]);
		equal(f104.flashBytes, 16 * 1024);
		equal(isValidAddr(f104, 0x1000), false);
		equal(isValidAddr(f104, 0xC000), true);
	});

	it('0x1000 起连续映射型号：容量不虚增 4KB，描述区间不重叠', () => {
		const chips = parseChipsCsv(SAMPLE_CSV);
		const f698 = findChipByName(chips, 'MB95F698K');
		ok(f698);
		deepEqual(f698.ranges, [[0x1000, 0xFFFF]]);
		equal(f698.flashBytes, 60 * 1024);
		equal(rangesDesc(f698), '0x1000~0xFFFF');
	});

	it('interfaceError：区分 FRAM/掩膜、固定 5V 不耐受系列、10V RSTX 系列', () => {
		const chips = parseChipsCsv(SAMPLE_CSV);
		equal(interfaceError(findChipByName(chips, 'MB95F636H')!), undefined);
		equal(interfaceError(findChipByName(chips, 'MB95F262H')!), undefined);
		equal(interfaceErrorForName('mb95f636h'), undefined); // 与官方 set_chip 先转大写一致
		equal(interfaceErrorForName('mb95f314e'), '该系列不适用本板固定 5 V 输出');
		equal(findChipByName(chips, 'MB95R203')?.fram, true);
		equal(interfaceError(findChipByName(chips, 'MB95R203')!), 'FRAM/掩膜器件不支持 New8FX 串行烧录');
		equal(interfaceErrorForName('MB95F314E'), '该系列不适用本板固定 5 V 输出');
		equal(interfaceErrorForName('MB95F352L'), '该系列不适用本板固定 5 V 输出');
		equal(interfaceErrorForName('MB95F37'), '该系列不适用本板固定 5 V 输出');
		equal(interfaceErrorForName('MB95F202H'), '该系列需要本板不具备的 10 V RSTX 电源');
		equal(interfaceErrorForName('MB95F21'), '该系列需要本板不具备的 10 V RSTX 电源');
		equal(interfaceError(findChipByName(chips, 'MB95F210H')!), '该系列需要本板不具备的 10 V RSTX 电源');
	});

	it('真实 res/896.csv 全量校验：216 款 FMC8FX、49 款禁用、167 款放行且区间连续到 0xFFFF', () => {
		const csvPath = path.join(__dirname, '../../../../res/896.csv');
		const chips = parseChipsCsv(fs.readFileSync(csvPath, 'latin1'));
		equal(chips.length, 216);

		let framCount = 0;
		let voltageSeriesCount = 0;
		let rstxSeriesCount = 0;
		let allowedCount = 0;
		for (const chip of chips) {
			ok(chip.ranges.length >= 1);
			let next = 0x1000;
			for (const [start, end] of chip.ranges) {
				ok(start >= next, `${chip.name} 区间重叠或低于 0x1000`);
				ok(end >= start && end <= 0xFFFF);
				next = end + 1;
			}
			equal(next, 0x10000, `${chip.name} RC 段未恰好覆盖到 0xFFFF`);
			equal(
				chip.flashBytes,
				chip.ranges.reduce((sum, [s, e]) => sum + (e - s + 1), 0)
			);

			const reason = interfaceError(chip);
			if (!reason) {
				allowedCount++;
				continue;
			}
			if (chip.fram) {
				framCount++;
			} else if (chip.name.slice(5, 7) === '20' || chip.name.slice(5, 7) === '21' || chip.name.slice(5, 7) === '22') {
				rstxSeriesCount++;
			} else {
				voltageSeriesCount++;
			}
		}
		equal(framCount, 14);
		equal(voltageSeriesCount, 19);
		equal(rstxSeriesCount, 16);
		equal(allowedCount, 167);
	});
});
