// WritePermit 与 0x0D/0xA5 单次欠压授权流程测试（基于 v0.3.0 SimProgrammer）。
import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ChipDef } from '../../../flasher/f2mcLink/chipdef';
import { ProgError, StatusCode } from '../../../flasher/f2mcLink/errors';
import { eraseChip, program, type CancelToken } from '../../../flasher/f2mcLink/flow';
import { parseHexImage, type HexImage } from '../../../flasher/f2mcLink/hexfile';
import { Cmd, F2mcLinkClient } from '../../../flasher/f2mcLink/proto';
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

function hexLine(addr: number, recordType: number, data: number[]): string {
	const bytes = [data.length, (addr >> 8) & 0xFF, addr & 0xFF, recordType, ...data];
	const sum = bytes.reduce((acc, byte) => (acc + byte) & 0xFF, 0);
	const checksum = (~sum + 1) & 0xFF;
	return `:${[...bytes, checksum].map(b => b.toString(16).toUpperCase().padStart(2, '0')).join('')}\n`;
}

function makeImage(start: number, len: number): HexImage {
	const data = Array.from({ length: len }, (_, i) => (i * 7) & 0xFF);
	let text = '';
	for (let i = 0; i < data.length; i += 16) {
		text += hexLine(start + i, 0, data.slice(i, i + 16));
	}
	return parseHexImage(text + hexLine(0, 1, []), CHIP);
}

function seedNvr(sim: SimProgrammer): void {
	const vals = [0x55, 0xA6, 0x39];
	for (let i = 0; i < 3; i++) {
		sim.flash.set(0xFFBB + i, vals[i]);
	}
}

function noCancel(): CancelToken {
	return { cancelled: false };
}

/** 在第 N 条（1 起计）指定 L1 命令上注入一次自定义响应而不执行物理动作（模拟固件在 L2 前拒绝） */
class InjectL1Sim extends SimProgrammer {
	public rejectAtCall = 1;
	public rejectTimes = 1;
	public targetCmd: number = Cmd.WRITE_COMMIT;
	public rawResponse: number[] = [0x80, StatusCode.PWR_CONFIRM, 0x10, 0x0E]; // 3600 mV
	private seen = 0;

	public override async dapTransfer(request: Buffer, timeoutMs: number): Promise<Buffer> {
		if (request[1] === this.targetCmd) {
			this.seen++;
			if (this.seen >= this.rejectAtCall && this.rejectTimes > 0) {
				this.rejectTimes--;
				this.frameLog.push(Buffer.from(request));
				return Buffer.from(this.rawResponse);
			}
		}
		return super.dapTransfer(request, timeoutMs);
	}
}

describe('f2mcLink/flow WritePermit 欠压单次授权', () => {
	it('写中途用户第 2 块 COMMIT 触发 0x0D：确认后只重发该 COMMIT（不重传 BEGIN/DATA），本任务后续写与安全位逐条附 A5', async () => {
		const sim = new InjectL1Sim();
		seedNvr(sim);
		// 前 3 次 WRITE_COMMIT 是校准恢复（各 1 字节）；第 4 次是用户块 1，第 5 次是用户块 2 → 在第 5 次注入一次 0x0D
		sim.targetCmd = Cmd.WRITE_COMMIT;
		sim.rejectAtCall = 5;
		sim.rejectTimes = 1;
		const client = new F2mcLinkClient(sim);
		const image = makeImage(0x8000, 600);
		const prompts: number[] = [];

		const report = await program(
			client,
			image,
			{
				writeSecure: true,
				resetAfter: true,
				confirmLowVoltage: async mv => {
					prompts.push(mv);
					return true;
				}
			},
			() => undefined,
			noCancel()
		);

		deepEqual(prompts, [3600]);
		const userBegins = sim.frameLog.filter(f => {
			if (f[1] !== Cmd.WRITE_BEGIN) {return false;}
			const addr = (f[4] << 8) | f[5];
			return addr >= 0x8000 && addr < 0xFF00;
		});
		equal(userBegins.length, 2, '用户块恰好 2 次 WRITE_BEGIN，被拒块 BEGIN 未重传');
		const dataCount = sim.frameLog.filter(f => f[1] === Cmd.WRITE_DATA).length;
		equal(dataCount, Math.ceil(512 / 56) + Math.ceil(88 / 56) + report.crTrimFixed, '用户块 WRITE_DATA 未重传');
		const userCommits = sim.frameLog.filter(f => f[1] === Cmd.WRITE_COMMIT).slice(report.crTrimFixed);
		deepEqual(
			userCommits.map(f => [...f]),
			[
				[0x80, Cmd.WRITE_COMMIT, 0, 0],
				[0x80, Cmd.WRITE_COMMIT, 0, 0],
				[0x80, Cmd.WRITE_COMMIT, 1, 0, 0xA5]
			]
		);
		const secureFrames = sim.frameLog.filter(f => f[1] === Cmd.WRITE_SECURE);
		deepEqual(
			secureFrames.map(f => [...f]),
			[[0x80, Cmd.WRITE_SECURE, 1, 0, 0xA5]]
		);
		equal(report.bytesWritten, 600);
		equal(report.bytesVerified, 600);
		equal(report.crTrimFixed, 3);
	});

	it('授权确认只存在于当前任务栈上，绝不随同一 client/连接复用到下一次任务', async () => {
		class SwitchSim extends SimProgrammer {
			public armed = false;
			public override async dapTransfer(request: Buffer, timeoutMs: number): Promise<Buffer> {
				if (request[1] === Cmd.WRITE_COMMIT) {
					const lastBegin = [...this.frameLog].reverse().find(f => f[1] === Cmd.WRITE_BEGIN);
					const addr = lastBegin ? (lastBegin[4] << 8) | lastBegin[5] : 0;
					const isUserWrite = addr < 0xFF00;
					if (isUserWrite && this.armed) {
						this.armed = false; // 每次 arming 只拦一次
						this.frameLog.push(Buffer.from(request));
						return Buffer.from([0x80, 0x0D, 0x10, 0x0E]);
					}
				}
				return super.dapTransfer(request, timeoutMs);
			}
		}
		const sim = new SwitchSim();
		seedNvr(sim);
		const client = new F2mcLinkClient(sim); // 同一 client、同一连接连续跑两次任务
		const image = makeImage(0x8000, 64);

		await program(client, image, { writeSecure: false, resetAfter: true, confirmLowVoltage: async () => true }, () => undefined, noCancel());

		sim.armed = true; // 任务 2 开启首次用户 commit 注入 0x0D
		let task2Prompts = 0;
		await rejects(
			program(
				client,
				image,
				{
					writeSecure: false,
					resetAfter: true,
					confirmLowVoltage: async () => {
						task2Prompts++;
						return false;
					}
				},
				() => undefined,
				noCancel()
			),
			(error: ProgError) => error.kind === 'cancelled'
		);
		equal(task2Prompts, 1, '任务 2 必须重新询问确认，不能沿用任务 1 的 approved');
	});

	it('用户拒绝（false/Esc/关闭）时不发送任何带 A5 的擦写命令，也不重发被拒命令', async () => {
		const sim = new InjectL1Sim();
		seedNvr(sim);
		sim.targetCmd = Cmd.WRITE_COMMIT;
		sim.rejectAtCall = 4; // 前 3 次是校准恢复 commit（正常通过），第 4 次是第一个用户 COMMIT
		sim.rejectTimes = 1;
		const client = new F2mcLinkClient(sim);
		const image = makeImage(0x8000, 128);

		await rejects(
			program(client, image, { writeSecure: true, resetAfter: false, confirmLowVoltage: async () => false }, () => undefined, noCancel()),
			(error: ProgError) => error.kind === 'cancelled'
		);

		const userCommits = sim.frameLog.filter(f => f[1] === Cmd.WRITE_COMMIT).slice(3);
		equal(userCommits.length, 1, '被拒绝的用户 WRITE_COMMIT 未重发');
		equal(userCommits[0][2], 0, '未携带 0xA5');
		for (const f of sim.frameLog) {
			const len = f[2] | (f[3] << 8);
			const hasA5 = f[4] === 0xA5 || (len >= 1 && f[f.length - 1] === 0xA5);
			ok(!hasA5, `拒绝后不得出现任何带 0xA5 的载荷：${[...f].map(b => b.toString(16)).join(' ')}`);
		}
	});

	it('无人值守（未提供 confirmLowVoltage 回调）遇 0x0D 直接返回 lowVoltage 拒绝，不重发', async () => {
		const sim = new InjectL1Sim();
		seedNvr(sim);
		sim.targetCmd = Cmd.WRITE_COMMIT;
		sim.rejectAtCall = 4; // 第 1 个用户 COMMIT
		sim.rejectTimes = 5; // 若上层错误重发会再撞到 0x0D，借此暴露重发
		const client = new F2mcLinkClient(sim);
		const image = makeImage(0x8000, 64);

		await rejects(
			program(client, image, { writeSecure: false, resetAfter: true }, () => undefined, noCancel()),
			(error: ProgError) => error.kind === 'lowVoltage' && error.mv === 3600
		);
		const userCommits = sim.frameLog.filter(f => f[1] === Cmd.WRITE_COMMIT).slice(3);
		equal(userCommits.length, 1, '无人值守拒绝后绝不重发用户 COMMIT');
		equal(sim.writeCommitCount, 3, '只有前 3 次校准恢复发生物理写入，被 0x0D 拒绝的用户写未触达目标');
	});

	it('已发帧后压降回 0x0C PWR_FAULT：绝不弹确认、绝不重发 COMMIT', async () => {
		class CommitSagSim extends SimProgrammer {
			public override async dapTransfer(request: Buffer, timeoutMs: number): Promise<Buffer> {
				const lastBegin = [...this.frameLog].reverse().find(f => f[1] === Cmd.WRITE_BEGIN);
				const addr = lastBegin ? (lastBegin[4] << 8) | lastBegin[5] : 0;
				const isUserCommit = request[1] === Cmd.WRITE_COMMIT && addr < 0xFF00;
				if (isUserCommit) {
					this.postWriteVoltageMv = 3600; // 物理写已执行，结束后电压复测发现严重欠压 → 回 PWR_FAULT
				}
				try {
					return await super.dapTransfer(request, timeoutMs);
				} finally {
					if (isUserCommit) {
						this.postWriteVoltageMv = undefined;
					}
				}
			}
		}
		const sim = new CommitSagSim();
		seedNvr(sim);
		const client = new F2mcLinkClient(sim);
		const image = makeImage(0x8000, 64);
		let promptCalled = false;

		await rejects(
			program(
				client,
				image,
				{
					writeSecure: false,
					resetAfter: true,
					confirmLowVoltage: async () => {
						promptCalled = true;
						return true;
					}
				},
				() => undefined,
				noCancel()
			),
			(error: ProgError) => error.kind === 'deviceStatus' && error.status === StatusCode.PWR_FAULT
		);
		equal(promptCalled, false, '0x0C 绝不能进入低压确认弹窗');
		const userCommits = sim.frameLog.filter(f => f[1] === Cmd.WRITE_COMMIT).slice(3);
		equal(userCommits.length, 1, '0x0C 绝不重发 COMMIT');
	});

	it('擦除前预检返回 0x0D 且物理擦除未执行：确认后仅对该 ERASE 附 A5 重提，物理擦除只跑一次', async () => {
		const sim = new InjectL1Sim();
		seedNvr(sim);
		sim.targetCmd = Cmd.ERASE;
		sim.rejectAtCall = 1;
		sim.rejectTimes = 1;
		sim.rawResponse = [0x80, StatusCode.PWR_CONFIRM, 0x2A, 0x0E]; // 3626 mV
		const client = new F2mcLinkClient(sim);

		await program(
			client,
			makeImage(0x8000, 32),
			{
				writeSecure: false,
				resetAfter: true,
				confirmLowVoltage: async mv => {
					equal(mv, 3626);
					return true;
				}
			},
			() => undefined,
			noCancel()
		);

		const eraseFrames = sim.frameLog.filter(f => f[1] === Cmd.ERASE);
		deepEqual(
			eraseFrames.map(f => [...f]),
			[
				[0x80, Cmd.ERASE, 2, 0, 0, 0],
				[0x80, Cmd.ERASE, 3, 0, 0, 0, 0xA5]
			]
		);
		equal(sim.eraseCount, 1, '被 0x0D 预检拦截的 ERASE 未擦除，确认后物理擦除恰好一次');
	});

	it('eraseChip 独立擦除同样支持欠压确认（附 A5 重提一次）', async () => {
		const sim = new InjectL1Sim();
		seedNvr(sim);
		sim.targetCmd = Cmd.ERASE;
		sim.rejectAtCall = 1;
		sim.rejectTimes = 1;
		const client = new F2mcLinkClient(sim);
		let prompted = 0;
		await eraseChip(
			client,
			() => undefined,
			noCancel(),
			async mv => {
				prompted++;
				equal(mv, 3600);
				return true;
			}
		);
		equal(prompted, 1);
		equal(sim.eraseCount, 1);
	});
});
