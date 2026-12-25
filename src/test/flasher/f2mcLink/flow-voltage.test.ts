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
	it('写中途第 2 块 COMMIT 触发 0x0D：确认后只重发该 COMMIT（不重传 BEGIN/DATA），本任务后续写与安全位逐条附 A5', async () => {
		const sim = new InjectL1Sim();
		sim.targetCmd = Cmd.WRITE_COMMIT;
		sim.rejectAtCall = 2; // 第 2 次 COMMIT 注入一次 0x0D（600B 分为 512B + 88B 两块）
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

		deepEqual(prompts, [3600]); // 整个任务只确认一次
		const beginCount = sim.frameLog.filter(f => f[1] === Cmd.WRITE_BEGIN).length;
		const dataCount = sim.frameLog.filter(f => f[1] === Cmd.WRITE_DATA).length;
		const commitFrames = sim.frameLog.filter(f => f[1] === Cmd.WRITE_COMMIT);
		equal(beginCount, 2, 'WRITE_BEGIN 不得因 0x0D 重传');
		equal(dataCount, Math.ceil(512 / 56) + Math.ceil(88 / 56), 'WRITE_DATA 不得重传');
		equal(commitFrames.length, 3, '2 个物理块共 3 次 COMMIT 尝试（其中一次被拒后重提）');
		// 前两次（未授权首次尝试 + 被拒那次）不带 A5；重提的那次带 A5
		deepEqual(
			commitFrames.map(f => [...f]),
			[
				[0x80, Cmd.WRITE_COMMIT, 0, 0],
				[0x80, Cmd.WRITE_COMMIT, 0, 0],
				[0x80, Cmd.WRITE_COMMIT, 1, 0, 0xA5]
			]
		);
		// 确认后本任务后续 WRITE_SECURE 也附带 0xA5
		const secureFrames = sim.frameLog.filter(f => f[1] === Cmd.WRITE_SECURE);
		deepEqual(
			secureFrames.map(f => [...f]),
			[[0x80, Cmd.WRITE_SECURE, 1, 0, 0xA5]]
		);
		// 被拒的 COMMIT 未写目标，确认后写入一次，最终镜像完整一致
		equal(report.bytesWritten, 600);
		equal(report.bytesVerified, 600);
		equal(report.crTrimFixed, 0);
	});

	it('授权确认只存在于当前任务栈上，绝不随连接或 RW 会话复用到下一次任务', async () => {
		const sim = new InjectL1Sim();
		sim.targetCmd = Cmd.WRITE_COMMIT;
		sim.rejectAtCall = 1;
		sim.rejectTimes = 0;
		const client = new F2mcLinkClient(sim);
		const image = makeImage(0x8000, 64);

		// 任务 1：不触发拒绝
		await program(client, image, { writeSecure: false, resetAfter: true, confirmLowVoltage: async () => true }, () => undefined, noCancel());

		// 任务 2：同样通过同一 client 再烧（换目标内容），第 1 次 COMMIT 又遇 0x0D：必须重新弹窗，且用户拒绝后不发 A5
		sim.rejectTimes = 1;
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
						return false; // 用户拒绝
					}
				},
				() => undefined,
				noCancel()
			),
			(error: ProgError) => error.kind === 'cancelled'
		);
		equal(task2Prompts, 1, '下一任务必须重新确认，不得复用上次授权');
	});

	it('用户拒绝（false/Esc/关闭）时不发送任何带 A5 的命令，也不重发被拒命令', async () => {
		const sim = new InjectL1Sim();
		sim.rejectAtCall = 1;
		sim.rejectTimes = 1;
		const client = new F2mcLinkClient(sim);
		const image = makeImage(0x8000, 128);

		await rejects(
			program(client, image, { writeSecure: true, resetAfter: false, confirmLowVoltage: async () => false }, () => undefined, noCancel()),
			(error: ProgError) => error.kind === 'cancelled'
		);

		const commits = sim.frameLog.filter(f => f[1] === Cmd.WRITE_COMMIT);
		equal(commits.length, 1, '拒绝后不得重发 WRITE_COMMIT');
		for (const f of sim.frameLog) {
			const len = f[2] | (f[3] << 8);
			const isA5Only = len === 1 && f[4] === 0xA5;
			const isCommitA5 = f[1] === Cmd.WRITE_COMMIT && len > 0;
			ok(!isA5Only && !isCommitA5, '不得发出任何附带 0xA5 的擦写授权帧');
		}
	});

	it('无人值守（未提供 confirmLowVoltage 回调）遇 0x0D 直接返回 lowVoltage 拒绝，不重发', async () => {
		const sim = new InjectL1Sim();
		sim.rejectAtCall = 1;
		sim.rejectTimes = 5; // 即便固件多次回 0x0D 也不应触发第二次请求
		const client = new F2mcLinkClient(sim);
		const image = makeImage(0x8000, 64);

		await rejects(
			program(client, image, { writeSecure: false, resetAfter: true }, () => undefined, noCancel()),
			(error: ProgError) => error.kind === 'lowVoltage' && error.mv === 3600
		);
		equal(sim.frameLog.filter(f => f[1] === Cmd.WRITE_COMMIT).length, 1);
		equal(sim.writeCommitCount, 0, '被 0x0D 拒绝的写未触达目标');
	});

	it('已发帧后压降（postWriteVoltageMv=3600）回 0x0C PWR_FAULT：绝不弹确认、绝不重发 COMMIT', async () => {
		// 只在 WRITE_COMMIT 阶段模拟发帧后电压跌落到 3600mV（不影响前面的 ERASE 预检与擦后复测）
		class CommitSagSim extends SimProgrammer {
			public override async dapTransfer(request: Buffer, timeoutMs: number): Promise<Buffer> {
				const isCommit = request[1] === Cmd.WRITE_COMMIT;
				if (isCommit) {
					this.postWriteVoltageMv = 3600;
				}
				try {
					return await super.dapTransfer(request, timeoutMs);
				} finally {
					if (isCommit) {
						this.postWriteVoltageMv = undefined;
					}
				}
			}
		}
		const sim = new CommitSagSim();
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
		equal(sim.frameLog.filter(f => f[1] === Cmd.WRITE_COMMIT).length, 1, '0x0C 绝不重发 COMMIT');
	});

	it('擦除前预检返回 0x0D 且物理擦除未执行：确认后仅对该 ERASE 附 A5 重提，物理擦除只跑一次', async () => {
		const sim = new InjectL1Sim();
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
