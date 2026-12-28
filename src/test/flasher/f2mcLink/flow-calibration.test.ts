// CR 校准擦前备份/擦后恢复/冲突保护/单次整擦流程测试。
import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ChipDef } from '../../../flasher/f2mcLink/chipdef';
import { ProgError } from '../../../flasher/f2mcLink/errors';
import { eraseChip, program, type CancelToken } from '../../../flasher/f2mcLink/flow';
import { parseHexImage } from '../../../flasher/f2mcLink/hexfile';
import { Cmd, F2mcLinkClient } from '../../../flasher/f2mcLink/proto';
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

function hexLine(addr: number, recordType: number, data: number[]): string {
	const bytes = [data.length, (addr >> 8) & 0xFF, addr & 0xFF, recordType, ...data];
	const sum = bytes.reduce((acc, byte) => (acc + byte) & 0xFF, 0);
	const checksum = (~sum + 1) & 0xFF;
	return `:${[...bytes, checksum].map(b => b.toString(16).toUpperCase().padStart(2, '0')).join('')}\n`;
}

function makeImage(addr = 0x8000, data: number[] = [0xDE, 0xAD, 0xBE, 0xEF, 1, 2, 3, 4]) {
	let text = '';
	for (let i = 0; i < data.length; i += 16) {
		text += hexLine(addr + i, 0, data.slice(i, i + 16));
	}
	return parseHexImage(text + hexLine(0, 1, []), CHIP);
}

function seedNvr(sim: SimProgrammer, vals: [number, number, number] = [0x55, 0xA6, 0x39]): void {
	for (let i = 0; i < 3; i++) {
		sim.flash.set(0xFFBB + i, vals[i]);
	}
}

function getNvr(sim: SimProgrammer): Array<number | undefined> {
	return [sim.flash.get(0xFFBB), sim.flash.get(0xFFBC), sim.flash.get(0xFFBD)];
}

function noCancel(): CancelToken {
	return { cancelled: false };
}

const OPTS = { writeSecure: false, resetAfter: true };

describe('f2mcLink/flow CR 校准保护与单次整擦', () => {
	it('未锁正常片：擦前备份、单次整擦后从本片备份恢复全部校准并复验通过', async () => {
		const sim = new SimProgrammer();
		seedNvr(sim);
		sim.flash.set(0x8000, 0x11);
		const client = new F2mcLinkClient(sim);
		const logs: string[] = [];

		const report = await program(
			client,
			makeImage(),
			OPTS,
			e => {
				if (e.type === 'log') {logs.push(e.message);}
			},
			noCancel()
		);

		equal(report.crTrimFixed, 3);
		deepEqual(getNvr(sim), [0x55, 0xA6, 0x39], 'NVR 校准恢复为擦前原值');
		equal(sim.eraseCount, 1, '未锁片整片擦除恰好一次');
		equal(sim.flash.get(0x8000), 0xDE);
		const nvrWrites = sim.frameLog.filter(f => f[1] === Cmd.WRITE_BEGIN && f[4] === 0xFF && f[5] >= 0xBB && f[5] <= 0xBF);
		equal(nvrWrites.length, 3, '只有 3 次来自本片擦前备份的校准恢复写，没有其它写 NVR 动作');
		ok(logs.some(m => m.includes('校准')));
	});

	it('630H（MB95F63*）trimMask=0x1F：寄存器高 3 位为 0 不误判失配，恢复进 NVR 的是完整原字节而非截断寄存器值', async () => {
		const sim = new SimProgrammer();
		const originalNvr: [number, number, number] = [0xC5, 0xE6, 0xB9];
		seedNvr(sim, originalNvr);
		const client = new F2mcLinkClient(sim);
		await client.setChip('MB95F636H');

		const report = await program(client, makeImage(), OPTS, () => undefined, noCancel());
		equal(report.crTrimFixed, 3);
		deepEqual(getNvr(sim), originalNvr, '必须恢复完整原 NVR 字节（含高三位），不能把寄存器掩码截断值写回 NVR');
	});

	it('擦前 NVR 与寄存器不一致：在擦除前中止，不擦除芯片、不改 NVR', async () => {
		class MismatchSim extends SimProgrammer {
			public override async dapTransfer(request: Buffer, timeoutMs: number): Promise<Buffer> {
				const resp = await super.dapTransfer(request, timeoutMs);
				// 冷启动会重新装载 CR 寄存器，所以在 FLASH_INIT 后、读取校准前模拟寄存器镜像异常
				if (request[1] === Cmd.FLASH_INIT) {
					this.corruptTrimRegister(0, 0x99);
				}
				return resp;
			}
		}
		const sim = new MismatchSim();
		seedNvr(sim);
		sim.flash.set(0x8000, 0x77);
		const client = new F2mcLinkClient(sim);

		await rejects(
			program(client, makeImage(), OPTS, () => undefined, noCancel()),
			(error: ProgError) => error.message.includes('CR 校准为空或不一致')
		);
		equal(sim.eraseCount, 0, '校准擦前核对失败必须在 ERASE 之前中止');
		equal(sim.flash.get(0x8000), 0x77, '原用户程序未被擦除');
		deepEqual(getNvr(sim), [0x55, 0xA6, 0x39]);
	});

	it('芯片出厂 NVR 原本已全空（0xFF）：拒绝擦写以防把异常片当正常片烧录', async () => {
		const sim = new SimProgrammer();
		sim.flash.set(0x8000, 0x33);
		const client = new F2mcLinkClient(sim);
		await rejects(
			program(client, makeImage(), OPTS, () => undefined, noCancel()),
			(error: ProgError) => error.message.includes('CR 校准为空或不一致')
		);
		equal(sim.eraseCount, 0);
		equal(sim.flash.get(0x8000), 0x33);
	});

	it('擦后出现非空冲突（NVR 非 FF 且与备份不符）：停止且不覆盖冲突字节', async () => {
		class ConflictSim extends SimProgrammer {
			protected override performChipErase(): void {
				super.performChipErase();
				this.flash.set(0xFFBB, 0x12);
			}
		}
		const sim = new ConflictSim();
		seedNvr(sim, [0x55, 0xA6, 0x39]);
		const client = new F2mcLinkClient(sim);

		await rejects(
			program(client, makeImage(), OPTS, () => undefined, noCancel()),
			(error: ProgError) => error.message.includes('擦后校准冲突')
		);
		equal(sim.flash.get(0xFFBB), 0x12, '非空冲突字节绝不被上位机覆盖');
		equal(sim.flash.get(0x8000), undefined, '冲突中止时不继续烧用户程序');
	});

	it('锁片且擦后校准自洽保留：整擦解锁仅一次、不二次擦除、烧录成功', async () => {
		const sim = new SimProgrammer();
		seedNvr(sim);
		sim.eraseClearsNvr = false;
		sim.locked = true;
		sim.flash.set(0x8000, 0xAB);
		const client = new F2mcLinkClient(sim);
		let eraseStages = 0;
		const report = await program(
			client,
			makeImage(),
			OPTS,
			e => {
				if (e.type === 'stage' && e.stage === 'erase') {eraseStages++;}
			},
			noCancel()
		);

		equal(report.unlocked, true);
		equal(sim.locked, false);
		equal(sim.eraseCount, 1);
		equal(eraseStages, 1, '流程只进入一个 erase 阶段');
		equal(sim.flash.get(0x8000), 0xDE);
	});

	it('锁片整擦后 NVR 校准被擦空：自洽检查失败即停，不写用户代码、不把伪值写进 NVR、不二次擦除', async () => {
		const sim = new SimProgrammer();
		sim.locked = true;
		const client = new F2mcLinkClient(sim);
		await client.setChip('MB95F636H');

		await rejects(
			program(client, makeImage(), OPTS, () => undefined, noCancel()),
			(error: ProgError) => error.message.includes('CR 校准')
		);
		equal(sim.eraseCount, 1, '锁片也只整擦一次，绝不二次擦除');
		equal(sim.flash.get(0x8000), undefined, '校准已失时不写入用户程序');
		ok(
			getNvr(sim).every(v => v !== 0x1F),
			'严禁把 630H 擦后寄存器伪值 0x1F 写进 NVR'
		);
		equal(sim.locked, false, '整擦已执行所以安全锁已解除');
	});

	it('单独擦除 eraseChip：清除用户程序，但保留并恢复本片出厂 CR 校准', async () => {
		const sim = new SimProgrammer();
		seedNvr(sim);
		sim.flash.set(0x8000, 0x99);
		sim.flash.set(0x1234, 0x66);
		const client = new F2mcLinkClient(sim);

		await eraseChip(client, () => undefined, noCancel());
		equal(sim.flash.get(0x8000), undefined);
		equal(sim.flash.get(0x1234), undefined);
		deepEqual(getNvr(sim), [0x55, 0xA6, 0x39]);
		equal(sim.eraseCount, 1);
		equal(sim.state, SimState.RW_MODE);
	});

	it('单独擦除 eraseChip：锁片解锁但校准丢失时明确报自洽错误（不误报普通擦除成功）', async () => {
		const sim = new SimProgrammer();
		sim.locked = true;
		const client = new F2mcLinkClient(sim);
		await rejects(
			eraseChip(client, () => undefined, noCancel()),
			(error: ProgError) => error.message.includes('CR 校准')
		);
		equal(sim.eraseCount, 1);
	});

	it('物理整片擦除期间用户点击取消：仍须先完成 CR 校准恢复与复验，再取消且绝不写入用户程序', async () => {
		const cancel = noCancel();
		class CancelDuringEraseSim extends SimProgrammer {
			public override async dapTransfer(request: Buffer, timeoutMs: number): Promise<Buffer> {
				if (request[1] === Cmd.ERASE) {
					cancel.cancelled = true; // 模拟物理擦除执行期间用户点击取消
				}
				return super.dapTransfer(request, timeoutMs);
			}
		}
		const sim = new CancelDuringEraseSim();
		seedNvr(sim, [0x55, 0xA6, 0x39]);
		const client = new F2mcLinkClient(sim);

		await rejects(
			program(client, makeImage(), OPTS, () => undefined, cancel),
			(error: ProgError) => error.kind === 'cancelled'
		);
		equal(sim.eraseCount, 1);
		deepEqual(getNvr(sim), [0x55, 0xA6, 0x39], '擦除期间取消绝不能跳过 CR 校准恢复，否则芯片校准变空白');
		equal(sim.flash.get(0x8000), undefined, '校准恢复完成后应及时取消，不写入用户代码');
	});

	it('首次冷进入未锁但后续预读/二次冷启动异常报安全锁：直接中止且绝不丢弃备份盲目擦除', async () => {
		class SecondEnterLockedSim extends SimProgrammer {
			private enters = 0;
			public override async dapTransfer(request: Buffer, timeoutMs: number): Promise<Buffer> {
				if (request[1] === Cmd.ENTER_PGM) {
					this.enters++;
					if (this.enters === 2) {
						this.frameLog.push(Buffer.from(request));
						return Buffer.from([0x80, 0x02]); // SECURITY_LOCKED
					}
				}
				return super.dapTransfer(request, timeoutMs);
			}
		}
		const sim = new SecondEnterLockedSim();
		seedNvr(sim);
		sim.flash.set(0x8000, 0x44);
		const client = new F2mcLinkClient(sim);

		await rejects(
			program(client, makeImage(), OPTS, () => undefined, noCancel()),
			(error: ProgError) => error.kind === 'securityLocked'
		);
		equal(sim.eraseCount, 0, '非首次进入报锁属异常现场，绝不能盲目擦除');
		equal(sim.flash.get(0x8000), 0x44);
	});
});
