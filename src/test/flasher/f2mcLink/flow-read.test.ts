// 仅校验（verifyOnly）与映射读回（readFlash/readOut）流程测试。
import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ChipDef } from '../../../flasher/f2mcLink/chipdef';
import { ProgError, StatusCode } from '../../../flasher/f2mcLink/errors';
import { program, readFlash, readOut, verifyOnly, type CancelToken } from '../../../flasher/f2mcLink/flow';
import { parseHexImage } from '../../../flasher/f2mcLink/hexfile';
import { Cmd, F2mcLinkClient } from '../../../flasher/f2mcLink/proto';
import { ReadFormat, ReadMode } from '../../../flasher/f2mcLink/readout';
import { SimProgrammer } from '../../../flasher/f2mcLink/sim';

const CHIP: ChipDef = {
	name: 'MB95F636H',
	ranges: [
		[0x1000, 0x1FFF],
		[0x8000, 0xFFFF]
	],
	upperLow: 0x8000,
	flashBytes: 36 * 1024,
	fram: false
};

const CHIP_262: ChipDef = {
	name: 'MB95F262H',
	ranges: [
		[0xB000, 0xBFFF],
		[0xF000, 0xFFFF]
	],
	upperLow: 0xF000,
	flashBytes: 8 * 1024,
	fram: false
};

function hexLine(addr: number, recordType: number, data: number[]): string {
	const bytes = [data.length, (addr >> 8) & 0xFF, addr & 0xFF, recordType, ...data];
	const sum = bytes.reduce((acc, byte) => (acc + byte) & 0xFF, 0);
	const checksum = (~sum + 1) & 0xFF;
	return `:${[...bytes, checksum].map(b => b.toString(16).toUpperCase().padStart(2, '0')).join('')}\n`;
}

function makeImage(start: number, data: number[]) {
	let text = '';
	for (let i = 0; i < data.length; i += 16) {
		text += hexLine(start + i, 0, data.slice(i, i + 16));
	}
	return parseHexImage(text + hexLine(0, 1, []), CHIP);
}

function countCmd(sim: SimProgrammer, cmd: number): number {
	return sim.frameLog.filter(f => f[1] === cmd).length;
}

function noCancel(): CancelToken {
	return { cancelled: false };
}

function seedUserFlash(sim: SimProgrammer, start: number, data: number[]): void {
	data.forEach((b, i) => sim.flash.set(start + i, b));
}

describe('f2mcLink/flow 仅校验与映射读回', () => {
	it('verifyOnly 不擦除直接校验：冷进入后停留在 RW_MODE，随后同会话 verifyOnly 复用干净 RW 不重复 ENTER_PGM', async () => {
		const data = Array.from({ length: 300 }, (_, i) => (i % 7 === 0 ? 0 : (i * 13) & 0xFF)); // 包含 0x00 字节
		const image = makeImage(0x8000, data);
		const sim = new SimProgrammer();
		seedUserFlash(sim, 0x8000, data);
		const client = new F2mcLinkClient(sim);

		const n1 = await verifyOnly(client, image, () => undefined, noCancel());
		equal(n1, 300);
		equal(countCmd(sim, Cmd.ERASE), 0, '仅校验绝不擦除');
		equal(countCmd(sim, Cmd.ENTER_PGM), 1);
		equal(countCmd(sim, Cmd.FLASH_INIT), 1);

		const n2 = await verifyOnly(client, image, () => undefined, noCancel());
		equal(n2, 300);
		equal(countCmd(sim, Cmd.ENTER_PGM), 1, '干净 RW_MODE 会话直接复用，不重复 ENTER_PGM');
		equal(countCmd(sim, Cmd.FLASH_INIT), 1);
		equal(countCmd(sim, Cmd.ERASE), 0);
	});

	it('lastErr≠0 的脏 RW 会话不被复用（即使 GET_STATE 报 state=3），重新完整冷进入', async () => {
		const data = [1, 2, 3, 4, 5, 6, 7, 8];
		const image = makeImage(0x8000, data);
		const sim = new SimProgrammer();
		seedUserFlash(sim, 0x8000, data);
		const client = new F2mcLinkClient(sim);

		await client.enterPgm();
		await client.flashInit(0x02, 0x7C); // 直接进 RW_MODE（state=3, lastErr=0）
		// 故意触发非 OK 且不改变 state 的命令（CR_TRIM_WRITE 真机回 ACK_ERROR），使 lastErr≠0 且 state 仍为 RW_MODE
		await rejects(client.crTrimWrite(0xFFBB, 0x12), (e: ProgError) => e.kind === 'deviceStatus' && e.status === StatusCode.ACK_ERROR);
		const enterBefore = countCmd(sim, Cmd.ENTER_PGM);

		await verifyOnly(client, image, () => undefined, noCancel());
		equal(countCmd(sim, Cmd.ENTER_PGM), enterBefore + 1, 'last_err≠0 的 RW 会话不复用，必须重新冷进入');
	});

	it('verifyOnly 发现不一致时抛 verifyMismatch 且不擦除芯片', async () => {
		const image = makeImage(0x8000, [0x10, 0x20, 0x30, 0x40]);
		const sim = new SimProgrammer();
		seedUserFlash(sim, 0x8000, [0x10, 0x99, 0x30, 0x40]); // 第二个字节不符
		const client = new F2mcLinkClient(sim);
		await rejects(
			verifyOnly(client, image, () => undefined, noCancel()),
			(e: ProgError) => e.kind === 'verifyMismatch' && e.message.includes('0x8001')
		);
		equal(sim.eraseCount, 0);
	});

	it('安全锁目标：verifyOnly 与 readFlash 遇锁即停止，绝不自动整片擦除解锁，用户数据保留', async () => {
		const sim = new SimProgrammer();
		sim.locked = true;
		sim.flash.set(0x8000, 0x77);
		const client = new F2mcLinkClient(sim);

		await rejects(
			verifyOnly(client, makeImage(0x8000, [0x77]), () => undefined, noCancel()),
			(e: ProgError) => e.kind === 'securityLocked'
		);
		await rejects(
			readFlash(client, CHIP, () => undefined, noCancel()),
			(e: ProgError) => e.kind === 'securityLocked'
		);
		equal(countCmd(sim, Cmd.ERASE), 0, '读取/校验遇锁绝不发 ERASE');
		equal(sim.eraseCount, 0);
		equal(sim.locked, true, '目标仍保持锁状态');
		equal(sim.flash.get(0x8000), 0x77, '用户数据完好');
	});

	class PatternSim extends SimProgrammer {
		protected override readFlash(addr: number): number {
			return (addr * 31 + 7) & 0xFF;
		}
	}

	it('readFlash 严格按型号 RC 物理段读取、跳过段间空洞、总字节与地址映射精确', async () => {
		const sim = new PatternSim();
		const client = new F2mcLinkClient(sim);
		const r = await readFlash(client, CHIP, () => undefined, noCancel());

		equal(r.segments.length, 2);
		equal(r.segments[0][0], 0x1000);
		equal(r.segments[0][1].length, 0x1000);
		equal(r.segments[1][0], 0x8000);
		equal(r.segments[1][1].length, 0x8000);
		equal(r.totalBytes(), 0x9000, '36KB 总容量（不含 0x2000~0x7FFF 空洞）');

		const checkSeg = (base: number, buf: Buffer): void => {
			for (const off of [0, 1, 15, 16, 512, buf.length - 1]) {
				equal(buf[off], ((base + off) * 31 + 7) & 0xFF, `0x${(base + off).toString(16)} 读取值按物理地址对应`);
			}
		};
		checkSeg(0x1000, r.segments[0][1]);
		checkSeg(0x8000, r.segments[1][1]);
		// 空洞地址 0x2000 不应被任何 READ_BEGIN 请求
		const readAddrs = sim.frameLog.filter(f => f[1] === Cmd.READ_BEGIN).map(f => (f[4] << 8) | f[5]);
		ok(
			readAddrs.every(a => (a >= 0x1000 && a < 0x2000) || (a >= 0x8000 && a <= 0xFFFF)),
			'不读取段间空洞地址'
		);

		// 编码 Full Intel HEX 不抛错且记录包含物理地址
		const encoded = r.encode(ReadMode.Full, ReadFormat.IntelHex).toString('ascii');
		ok(encoded.includes(':00000001FF'));
	});

	it('readFlash 对 0xB000 低段型号（如 MB95F262H）按真实区间读取', async () => {
		const sim = new PatternSim();
		const client = new F2mcLinkClient(sim);
		const r = await readFlash(client, CHIP_262, () => undefined, noCancel());
		deepEqual(
			r.segments.map(s => [s[0], s[1].length]),
			[
				[0xB000, 0x1000],
				[0xF000, 0x1000]
			]
		);
		equal(r.totalBytes(), 8 * 1024);
	});

	it('readOut 范围参数在本地拦截非法值（不发 READ_BEGIN），合法区间精确返回字节', async () => {
		const sim = new PatternSim();
		const client = new F2mcLinkClient(sim);
		for (const [start, len] of [
			[0, 0],
			[0x8000, -1],
			[0xFFF0, 32],
			[0x10000, 1],
			[32768.5, 4]
		] as Array<[number, number]>) {
			await rejects(
				readOut(client, start, len, () => undefined, noCancel()),
				(e: ProgError) => e.kind === 'badParam'
			);
		}
		equal(countCmd(sim, Cmd.READ_BEGIN), 0, '非法参数不得发出 READ_BEGIN');

		const got = await readOut(client, 0x8120, 100, () => undefined, noCancel());
		equal(got.length, 100);
		for (let i = 0; i < 100; i++) {
			equal(got[i], ((0x8120 + i) * 31 + 7) & 0xFF);
		}
	});
});
