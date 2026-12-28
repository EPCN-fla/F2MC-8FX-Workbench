// 破坏性恢复 recover 流程测试（单次整擦 + 校准恢复 + 独立冷启动复验）。
import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ProgError, StatusCode } from '../../../flasher/f2mcLink/errors';
import { recover, type CancelToken } from '../../../flasher/f2mcLink/flow';
import { Cmd, F2mcLinkClient } from '../../../flasher/f2mcLink/proto';
import { SimProgrammer } from '../../../flasher/f2mcLink/sim';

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

describe('f2mcLink/flow recover 恢复流程', () => {
	it('未锁正常片：仅一次物理整擦、恢复校准、清除用户程序，并在擦后再做一次独立冷启动复验（不二次擦除）', async () => {
		const sim = new SimProgrammer();
		seedNvr(sim);
		sim.flash.set(0x8000, 0xAB); // 原有用户程序
		sim.flash.set(0x8100, 0xCD);
		const client = new F2mcLinkClient(sim);

		const report = await recover(client, () => undefined, noCancel());

		equal(sim.eraseCount, 1, '整片擦除只能有一次');
		deepEqual(getNvr(sim), [0x55, 0xA6, 0x39], 'CR 出厂校准已恢复');
		equal(sim.flash.get(0x8000), undefined, 'recover 不恢复用户程序，用户代码已被擦除');
		equal(sim.flash.get(0x8100), undefined);
		equal(report.bytesWritten, 0);
		equal(report.crTrimFixed, 3);

		// 验证序列：最后一次物理 ERASE < 最后一次独立冷启动 ENTER_PGM < 最后一次 FLASH_INIT < 最后一次校准 READ_BEGIN
		const indicesOf = (cmd: number): number[] => sim.frameLog.map((f, i) => (f[1] === cmd ? i : -1)).filter(i => i >= 0);
		const erases = indicesOf(Cmd.ERASE);
		const enters = indicesOf(Cmd.ENTER_PGM);
		const inits = indicesOf(Cmd.FLASH_INIT);
		const reads = indicesOf(Cmd.READ_BEGIN);
		const lastErase = erases[erases.length - 1];
		const lastEnter = enters[enters.length - 1];
		const lastInit = inits[inits.length - 1];
		const lastRead = reads[reads.length - 1];
		ok(lastErase < lastEnter, '最后一次 ENTER_PGM 是整擦之后的独立冷启动');
		ok(lastEnter < lastInit, '独立冷启动 ENTER_PGM 之后才执行 FLASH_INIT');
		ok(lastInit < lastRead, 'FLASH_INIT 之后读回校准做 verifyTrim 复验');
		ok(!sim.frameLog.slice(lastErase + 1).some(f => f[1] === Cmd.ERASE), '冷启动复验期间绝不二次擦除');
	});

	it('recover 贯通 WritePermit：擦除遇 0x0D 确认一次后，后续恢复校准写也按任务授权附 0xA5', async () => {
		class EraseLowSim extends SimProgrammer {
			public rejectedOnce = false;
			public override async dapTransfer(request: Buffer, timeoutMs: number): Promise<Buffer> {
				if (request[1] === Cmd.ERASE && !this.rejectedOnce) {
					this.rejectedOnce = true;
					this.frameLog.push(Buffer.from(request));
					return Buffer.from([0x80, StatusCode.PWR_CONFIRM, 0x10, 0x0E]); // 3600 mV
				}
				return super.dapTransfer(request, timeoutMs);
			}
		}
		const sim = new EraseLowSim();
		seedNvr(sim);
		const client = new F2mcLinkClient(sim);
		const prompts: number[] = [];

		await recover(
			client,
			() => undefined,
			noCancel(),
			async mv => {
				prompts.push(mv);
				return true;
			}
		);

		deepEqual(prompts, [3600], '欠压确认在单次 recover 任务内只询问一次');
		equal(sim.eraseCount, 1);
		const commits = sim.frameLog.filter(f => f[1] === Cmd.WRITE_COMMIT);
		// 校准恢复 3 次 commit 发生在确认之后，必须全部带 0xA5
		ok(commits.length >= 3);
		for (const c of commits.slice(-3)) {
			equal(c.length, 5, 'WRITE_COMMIT 带 1B 0xA5');
			equal(c[4], 0xA5);
		}
		deepEqual(getNvr(sim), [0x55, 0xA6, 0x39]);
	});

	it('锁片解锁后校准为空无法自洽：recover 失败且不报“复验通过”、不二次擦除', async () => {
		const sim = new SimProgrammer(); // 默认擦除清空 NVR
		sim.locked = true;
		const client = new F2mcLinkClient(sim);
		const logs: string[] = [];

		await rejects(
			recover(
				client,
				e => {
					if (e.type === 'log') {
						logs.push(e.message);
					}
				},
				noCancel()
			),
			(e: ProgError) => e.message.includes('CR 校准')
		);
		equal(sim.eraseCount, 1, '解锁整擦后不再二次擦除');
		ok(!logs.some(m => m.includes('恢复复验通过')), '自洽失败时绝不上报复验通过');
	});
});
