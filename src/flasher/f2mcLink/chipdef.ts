// F2MC-8FX 型号库。
// 对齐官方 F2MC-8FX-Programmer v0.3.0 hmi/crates/f2mc-core/src/chipdef.rs。
// 数据源：res/896.csv（与官方 hmi/crates/f2mc-core/data/896.csv 同源）。
// Flash 物理布局以 896.csv 第 40 列（索引 39）的 RC 代码段表为准（例如 "2:0x1000:0x1fff:RC:0x8000:0xffff:RC"），
// 第 3 列只有最高一段，不能据此假定所有型号都有固定的 0x1000~0x1FFF 下 bank。

/** 可烧录地址下限（所有 RC 段起始不得低于该值） */
export const FLASH_LOW = 0x1000;
/** 地址空间上限（L2 仅 16 位地址） */
export const FLASH_HIGH = 0xFFFF;

export interface ChipDef {
	/** 型号名，如 "MB95F636H" */
	name: string;
	/** 物理 Flash 代码区间（[起始地址, 结束地址]，含首尾），按地址升序、互不重叠，最终覆盖到 0xFFFF */
	ranges: ReadonlyArray<readonly [number, number]>;
	/** 最高一段的起始地址（仅为最高段起点；完整 Flash 映射以 ranges 为准） */
	upperLow: number;
	/** Flash 总容量 = 各 RC 区间长度之和（不含区间之间的空洞） */
	flashBytes: number;
	/** 非 MB95F 前缀（FRAM/掩膜器件，New8FX 串行编程不适用，仅列出提示） */
	fram: boolean;
}

/** 地址是否落在该型号真实的 Flash 物理映射内（区间之间的空洞与 >0xFFFF 均为 false） */
export function isValidAddr(chip: ChipDef, addr: number): boolean {
	if (!Number.isInteger(addr) || addr < FLASH_LOW || addr > FLASH_HIGH) {
		return false;
	}
	return chip.ranges.some(([start, end]) => addr >= start && addr <= end);
}

/** 有效区间描述（如 "0x1000~0x1FFF + 0x8000~0xFFFF" 或连续映射的 "0x1000~0xFFFF"） */
export function rangesDesc(chip: ChipDef): string {
	const hex = (value: number): string => `0x${value.toString(16).toUpperCase().padStart(4, '0')}`;
	return chip.ranges.map(([start, end]) => `${hex(start)}~${hex(end)}`).join(' + ');
}

/**
 * 按型号名判断 F2MC-LINK 硬件接口/供电是否允许对该目标执行烧录/擦除/上电类操作。
 * 依据官方 v0.3.0 interface_error（a8213d3）与 docs/供电排障与恢复.md：
 * - 非 MB95F 前缀：FRAM/掩膜器件不支持 New8FX 串行烧录；
 * - 系列号 31/35/37（MB95F31x/35x/37x，写压上限约 3.6 V）：不适用本板固定 5 V 输出；
 * - 系列号 20/21/22（MB95F20x/21x/22x）：需要本板不具备的 10 V RSTX 电源。
 * 返回 undefined 表示允许使用本接口；返回字符串则为禁止原因。
 */
export function interfaceErrorForName(name: string): string | undefined {
	const normalized = name.trim().toUpperCase();
	if (!normalized.startsWith('MB95F')) {
		return 'FRAM/掩膜器件不支持 New8FX 串行烧录';
	}
	const series = normalized.slice(5, 7);
	if (series === '31' || series === '35' || series === '37') {
		return '该系列不适用本板固定 5 V 输出';
	}
	if (series === '20' || series === '21' || series === '22') {
		return '该系列需要本板不具备的 10 V RSTX 电源';
	}
	return undefined;
}

/** ChipDef 版本的接口/电压适用性检查 */
export function interfaceError(chip: ChipDef): string | undefined {
	if (chip.fram) {
		return 'FRAM/掩膜器件不支持 New8FX 串行烧录';
	}
	return interfaceErrorForName(chip.name);
}

function parseHexAddr(field: string): number | undefined {
	if (!field.startsWith('0x')) {
		return undefined;
	}
	const digits = field.slice(2);
	if (!/^[0-9a-fA-F]+$/.test(digits)) {
		return undefined;
	}
	const value = Number.parseInt(digits, 16);
	return Number.isSafeInteger(value) && value <= 0xFFFFFFFF ? value : undefined;
}

/**
 * 解析第 40 列 RC 区间字符串，例如 "2:0xb000:0xbfff:RC:0xf000:0xffff:RC"。
 * 严格对齐官方 parse_ranges：段数匹配、每段以 0x 十六进制给出且带 RC 标记、
 * 从 >=0x1000 开始严格升序不重叠、最终恰好连续覆盖到 0xFFFF（0x10000 边界）。
 * 解析失败返回 undefined，绝不退回猜测的默认区间。
 */
function parseRanges(value: string | undefined): Array<[number, number]> | undefined {
	if (!value) {
		return undefined;
	}
	const fields = value.split(':');
	const countField = fields[0];
	if (!countField || !/^\d+$/.test(countField)) {
		return undefined;
	}
	const count = Number.parseInt(countField, 10);
	const ranges: Array<[number, number]> = [];
	let next = FLASH_LOW;
	let index = 1;
	for (let i = 0; i < count; i++) {
		if (index + 2 >= fields.length) {
			return undefined;
		}
		const start = parseHexAddr(fields[index]);
		const end = parseHexAddr(fields[index + 1]);
		const tag = fields[index + 2];
		if (start === undefined || end === undefined || tag !== 'RC') {
			return undefined;
		}
		if (start < next || end < start || end > FLASH_HIGH) {
			return undefined;
		}
		ranges.push([start, end]);
		next = end + 1;
		index += 3;
	}
	return next === FLASH_HIGH + 1 && index === fields.length ? ranges : undefined;
}

/** 解析 896.csv 全文为型号表（只收录 family=FMC8FX 且第 40 列 RC 区间合法的行，按名称排序） */
export function parseChipsCsv(csvText: string): ChipDef[] {
	const chips: ChipDef[] = [];
	for (const line of csvText.split(/\r?\n/)) {
		const columns = line.split(',');
		const name = columns[0]?.trim() ?? '';
		if (columns.length < 40 || columns[1]?.trim() !== 'FMC8FX' || !name) {
			continue;
		}
		const ranges = parseRanges(columns[39]?.trim());
		if (!ranges) {
			continue; // 缺失或错误的地址表不能退回猜测的默认区间
		}
		const upperLow = ranges[ranges.length - 1][0];
		const flashBytes = ranges.reduce((sum, [start, end]) => sum + (end - start + 1), 0);
		chips.push({
			name,
			ranges,
			upperLow,
			flashBytes,
			fram: !name.startsWith('MB95F')
		});
	}
	chips.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
	return chips;
}

/** 按名称精确查找型号（忽略首尾空白与大小写） */
export function findChipByName(chips: ChipDef[], name: string): ChipDef | undefined {
	const normalized = name.trim().toUpperCase();
	return chips.find(chip => chip.name.toUpperCase() === normalized);
}
