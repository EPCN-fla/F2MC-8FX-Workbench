// F2MC-LINK 烧录流程端到端测试（模拟器驱动，移植自 f2mc-core flow.rs 测试）。
// 运行：npm run compile && node --test dist/test/flasher/
import { deepEqual, equal, rejects } from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ChipDef } from '../../../flasher/f2mcLink/chipdef';
import { ProgError } from '../../../flasher/f2mcLink/errors';
import { eraseChip, program, type CancelToken, type FlowEvent, type FlowStage } from '../../../flasher/f2mcLink/flow';
import { parseHexImage } from '../../../flasher/f2mcLink/hexfile';
import { F2mcLinkClient } from '../../../flasher/f2mcLink/proto';
import { SimProgrammer, SimState } from '../../../flasher/f2mcLink/sim';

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
const DEFAULT_OPTIONS = { writeSecure: false, resetAfter: true };

function makeHex(data: Array<[number, number[]]>): string {
	let text = '';
	for (const [addr, bytes] of data) {
		for (let i = 0; i < bytes.length; i += 16) {
			const chunk = bytes.slice(i, i + 16);
			const recordAddr = addr + i;
			const record = [chunk.length, (recordAddr >> 8) & 0xFF, recordAddr & 0xFF, 0, ...chunk];
			const sum = record.reduce((acc, byte) => (acc + byte) & 0xFF, 0);
			const checksum = (~sum + 1) & 0xFF;
			text += `:${[...record, checksum].map(byte => byte.toString(16).toUpperCase().padStart(2, '0')).join('')}\n`;
		}
	}
	return text + ':00000001FF\n';
}

/** 给模拟器预置合法的出厂 NVR 校准值（真实芯片未擦前 NVR 存有出厂校准） */
function seedNvr(sim: SimProgrammer, values: [number, number, number] = [0x55, 0xA6, 0x39]): void {
	for (let i = 0; i < 3; i++) {
		sim.flash.set(0xFFBB + i, values[i]);
	}
}

function noCancel(): CancelToken {
	return { cancelled: false };
}

describe('f2mcLink/flow', () => {
	it('全流程：擦前备份校准 → 单次擦除恢复 → 写入 600B 跨两个 WRITE 块 → 逐字节校验通过', async () => {
		const payload = Array.from({ length: 600 }, (_, index) => index % 251);
		const image = parseHexImage(makeHex([[0x8000, payload]]), CHIP);
		const sim = new SimProgrammer();
		seedNvr(sim);
		const client = new F2mcLinkClient(sim);
		const stages: FlowStage[] = [];
		const report = await program(
			client,
			image,
			DEFAULT_OPTIONS,
			(event: FlowEvent) => {
				if (event.type === 'stage') {
					stages.push(event.stage);
				}
			},
			noCancel()
		);

		equal(report.bytesWritten, 600);
		equal(report.bytesVerified, 600);
		equal(report.unlocked, false);
		equal(report.crTrimFixed, 3, '擦空的 3 个校准字节已从本片备份恢复');
		deepEqual([sim.flash.get(0xFFBB), sim.flash.get(0xFFBC), sim.flash.get(0xFFBD)], [0x55, 0xA6, 0x39]);
		equal(sim.eraseCount, 1);
		for (let i = 0; i < payload.length; i++) {
			equal(sim.flash.get(0x8000 + i), payload[i], `mismatch at ${i}`);
		}
		deepEqual(stages, ['ping', 'enterPgm', 'erase', 'flashInit', 'crTrim', 'write', 'verify', 'resetRun', 'done']);
		equal(sim.state, SimState.IDLE); // resetAfter → RESET_RUN 归位 IDLE
	});

	it('安全锁：整片擦除只执行一次解锁，校准自洽后烧录成功', async () => {
		const image = parseHexImage(makeHex([[0x8000, Array(16).fill(0xAA)]]), CHIP);
		const sim = new SimProgrammer();
		seedNvr(sim);
		sim.eraseClearsNvr = false; // 模拟解锁擦除后仍能读到自洽校准的场景
		sim.locked = true;
		const client = new F2mcLinkClient(sim);
		const report = await program(client, image, DEFAULT_OPTIONS, () => undefined, noCancel());
		equal(report.unlocked, true);
		equal(sim.locked, false);
		equal(sim.eraseCount, 1, '解锁用的整片擦除已算一次，不允许再二次擦除');
	});

	it('写安全位选项：0xFFFC 写入 0x01 且 QUIT 后生效', async () => {
		const image = parseHexImage(makeHex([[0x8000, Array(8).fill(0x55)]]), CHIP);
		const sim = new SimProgrammer();
		seedNvr(sim);
		const client = new F2mcLinkClient(sim);
		await program(client, image, { writeSecure: true, resetAfter: true }, () => undefined, noCancel());
		equal(sim.locked, true); // QUIT 使安全位生效
	});

	it('取消令牌在块间生效', async () => {
		const image = parseHexImage(makeHex([[0x8000, Array(1024).fill(0x11)]]), CHIP); // 两个 WRITE 块
		const sim = new SimProgrammer();
		seedNvr(sim);
		const client = new F2mcLinkClient(sim);
		const cancel = noCancel();
		let writes = 0;
		await rejects(
			program(
				client,
				image,
				DEFAULT_OPTIONS,
				(event: FlowEvent) => {
					if (event.type === 'progress' && event.stage === 'write') {
						writes++;
						if (writes === 1) {
							cancel.cancelled = true; // 第一块后取消
						}
					}
				},
				cancel
			),
			(error: ProgError) => error.kind === 'cancelled'
		);
	});

	it('校验失败能检出（写不进的目标）', async () => {
		const image = parseHexImage(makeHex([[0x8000, Array(64).fill(0x42)]]), CHIP);
		class CorruptSim extends SimProgrammer {
			protected override readFlash(addr: number): number {
				// NVR 校准区正常读取（使校准备份/复验可通过），用户代码区读回全 0xFF 模拟写不进
				return addr >= 0xFFBB ? super.readFlash(addr) : 0xFF;
			}
		}
		const sim = new CorruptSim();
		seedNvr(sim);
		const client = new F2mcLinkClient(sim);
		await rejects(
			program(client, image, DEFAULT_OPTIONS, () => undefined, noCancel()),
			(error: ProgError) => error.message.includes('校验失败')
		);
	});

	it('连续擦除与烧录可从任意固件状态重新进入，且每次都只整擦一次并保护校准', async () => {
		const image = parseHexImage(makeHex([[0x8000, Array(64).fill(0x5A)]]), CHIP);
		const sim = new SimProgrammer();
		seedNvr(sim);
		const client = new F2mcLinkClient(sim);

		await eraseChip(client, () => undefined, noCancel());
		await program(client, image, { writeSecure: false, resetAfter: false }, () => undefined, noCancel());
		await eraseChip(client, () => undefined, noCancel());

		equal(sim.flash.get(0x8000), undefined, '用户程序已被整擦清除');
		deepEqual([sim.flash.get(0xFFBB), sim.flash.get(0xFFBC), sim.flash.get(0xFFBD)], [0x55, 0xA6, 0x39], '三次操作后校准仍是原出厂值');
		equal(sim.state, SimState.RW_MODE, 'erase_only 完成校准恢复后停留在 RW_MODE');
		equal(sim.eraseCount, 3, '三次顶层任务各恰好执行一次物理整擦');
	});
});
