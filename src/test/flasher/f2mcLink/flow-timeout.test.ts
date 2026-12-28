// 超时、EntryRetry 与取消纪律测试（验证不轮询 GET_STATE、不重放结果未知命令）。
import { equal, ok, rejects } from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ChipDef } from '../../../flasher/f2mcLink/chipdef';
import { ProgError, StatusCode } from '../../../flasher/f2mcLink/errors';
import { program, type CancelToken } from '../../../flasher/f2mcLink/flow';
import { parseHexImage } from '../../../flasher/f2mcLink/hexfile';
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

function makeImage(len = 64) {
	const data = Array.from({ length: len }, (_, i) => (i + 1) & 0xFF);
	let text = '';
	for (let i = 0; i < data.length; i += 16) {
		text += hexLine(0x8000 + i, 0, data.slice(i, i + 16));
	}
	return parseHexImage(text + hexLine(0, 1, []), CHIP);
}

function seedNvr(sim: SimProgrammer): void {
	const vals = [0x55, 0xA6, 0x39];
	for (let i = 0; i < 3; i++) {
		sim.flash.set(0xFFBB + i, vals[i]);
	}
}

function countCmd(sim: SimProgrammer, cmd: number): number {
	return sim.frameLog.filter(f => f[1] === cmd).length;
}

function noCancel(): CancelToken {
	return { cancelled: false };
}

const OPTS = { writeSecure: false, resetAfter: true };

/** 指定命令的下一次执行：固件照常执行并产出响应，但 USB 响应迟到进入 drain 队列（本次抛 timeout） */
class LateResponseSim extends SimProgrammer {
	public armNextTimeoutOn(cmd: number, times = 1): void {
		this.target = cmd;
		this.left = times;
	}
	private target = -1;
	private left = 0;

	public override async dapTransfer(request: Buffer, timeoutMs: number): Promise<Buffer> {
		if (request[1] === this.target && this.left > 0) {
			this.left--;
			this.timeoutNext = 1;
		}
		return super.dapTransfer(request, timeoutMs);
	}
}

describe('f2mcLink/flow 超时与 EntryRetry 纪律', () => {
	it('ERASE USB 超时：先 drain 吸收迟到响应，停止且绝不轮询 GET_STATE、不重发 ERASE，标记 preserveScene', async () => {
		const sim = new LateResponseSim();
		seedNvr(sim);
		sim.armNextTimeoutOn(Cmd.ERASE, 1);
		const client = new F2mcLinkClient(sim);

		await rejects(
			program(client, makeImage(), OPTS, () => undefined, noCancel()),
			(error: ProgError) => error.kind === 'transport' && error.preserveScene && error.message.includes('结果未知') && error.message.includes('未重发')
		);
		equal(countCmd(sim, Cmd.GET_STATE), 0, '超时后禁止向同一队列发 GET_STATE');
		equal(countCmd(sim, Cmd.ERASE), 1, 'ERASE 绝不重发');
		equal(sim.frameLog[sim.frameLog.length - 1][1], Cmd.ERASE, 'ERASE 超时后不得再发送任何新命令');
		equal(sim.lateResponses.length, 0, 'drain 应把迟到响应吸收干净');
		equal(sim.eraseCount, 1, '固件实际物理擦除只跑了一次');
	});

	it('ERASE 固件回 0x01 ACK 超时：不重发、不轮询 GET_STATE，报“结果未知、未重发”并保留现场', async () => {
		class EraseAckTimeoutSim extends SimProgrammer {
			public override async dapTransfer(request: Buffer, timeoutMs: number): Promise<Buffer> {
				if (request[1] === Cmd.ERASE) {
					this.frameLog.push(Buffer.from(request));
					return Buffer.from([0x80, StatusCode.TIMEOUT]);
				}
				return super.dapTransfer(request, timeoutMs);
			}
		}
		const sim = new EraseAckTimeoutSim();
		seedNvr(sim);
		const client = new F2mcLinkClient(sim);

		await rejects(
			program(client, makeImage(), OPTS, () => undefined, noCancel()),
			(error: ProgError) =>
				error.kind === 'transport' && error.preserveScene && error.message.includes('擦除 ACK 超时') && error.message.includes('未重发')
		);
		equal(countCmd(sim, Cmd.GET_STATE), 0);
		equal(countCmd(sim, Cmd.ERASE), 1);
		equal(sim.frameLog[sim.frameLog.length - 1][1], Cmd.ERASE);
	});

	it('ENTER_PGM USB 超时：不重进、不发 GET_STATE，drain 吸收后停止并保留现场', async () => {
		const sim = new LateResponseSim();
		seedNvr(sim);
		sim.armNextTimeoutOn(Cmd.ENTER_PGM, 1);
		const client = new F2mcLinkClient(sim);

		await rejects(
			program(client, makeImage(), OPTS, () => undefined, noCancel()),
			(error: ProgError) => error.kind === 'transport' && error.preserveScene && error.message.includes('USB')
		);
		equal(countCmd(sim, Cmd.ENTER_PGM), 1, 'USB 超时的 ENTER_PGM 绝不重发');
		equal(countCmd(sim, Cmd.GET_STATE), 0);
		equal(countCmd(sim, Cmd.ERASE), 0);
		equal(sim.frameLog[sim.frameLog.length - 1][1], Cmd.ENTER_PGM);
		equal(sim.lateResponses.length, 0);
	});

	it('ENTER_PGM 固件回 0x01 且耗时≥10s、GET_POWER 确认已断电（Off）→ 允许且只允许冷重进一次成功', async () => {
		const sim = new SimProgrammer();
		seedNvr(sim);
		const client = new F2mcLinkClient(sim);
		const realEnter = client.enterPgm.bind(client);
		const realNow = Date.now;
		let offsetMs = 0;
		let calls = 0;
		client.enterPgm = async () => {
			calls++;
			if (calls === 1) {
				offsetMs = 11_000;
				sim.voltageMv = 0; // 断电后残余电压 0mV → GET_POWER grade=Off
				throw ProgError.deviceStatus(StatusCode.TIMEOUT);
			}
			sim.voltageMv = 5000; // checkRetryPower 已在此之前检查完 Off，第二次上电恢复 5V
			await realEnter();
		};
		Date.now = () => realNow() + offsetMs;
		try {
			const report = await program(client, makeImage(), OPTS, () => undefined, noCancel());
			equal(report.bytesWritten, 64);
		} finally {
			Date.now = realNow;
		}
		equal(calls, 3, '第一次 entryEnter 重试 1 次后成功（2 次），第二次擦前冷进入再 1 次，共 3 次');
		equal(countCmd(sim, Cmd.GET_POWER), 2, '重进前 1 次断电确认 + 擦除前预检 1 次（绝不轮询）');
		equal(countCmd(sim, Cmd.GET_STATE), 0);
		equal(sim.eraseCount, 1);
	});

	it('ENTER_PGM 超时但 GET_POWER 显示目标未断电（非 Off）→ 拒绝冷重进，保留现场防回灌', async () => {
		const sim = new SimProgrammer();
		seedNvr(sim);
		const client = new F2mcLinkClient(sim);
		const realNow = Date.now;
		let offsetMs = 0;
		let calls = 0;
		client.enterPgm = async () => {
			calls++;
			offsetMs = 11_000;
			sim.voltageMv = 1200;
			throw ProgError.deviceStatus(StatusCode.TIMEOUT);
		};
		Date.now = () => realNow() + offsetMs;
		try {
			await rejects(
				program(client, makeImage(), OPTS, () => undefined, noCancel()),
				(error: ProgError) => error.kind === 'transport' && error.message.includes('无法确认目标已断电')
			);
		} finally {
			Date.now = realNow;
		}
		equal(calls, 1, '未能确认断电时绝不发第二次 ENTER_PGM');
		equal(countCmd(sim, Cmd.GET_POWER), 1);
		equal(countCmd(sim, Cmd.ERASE), 0);
	});

	it('旧固件（v0.2.0）不支持 GET_POWER，ENTER_PGM 超时时不自动重进也不发送 0x14', async () => {
		const sim = new SimProgrammer();
		sim.fwVersion = [0, 2, 0];
		seedNvr(sim);
		const client = new F2mcLinkClient(sim);
		const realNow = Date.now;
		let offsetMs = 0;
		let calls = 0;
		client.enterPgm = async () => {
			calls++;
			offsetMs = 11_000;
			throw ProgError.deviceStatus(StatusCode.TIMEOUT);
		};
		Date.now = () => realNow() + offsetMs;
		try {
			await rejects(
				program(client, makeImage(), OPTS, () => undefined, noCancel()),
				(error: ProgError) => error.kind === 'transport' && error.message.includes('无法确认断电')
			);
		} finally {
			Date.now = realNow;
		}
		equal(calls, 1);
		equal(countCmd(sim, Cmd.GET_POWER), 0, '旧固件绝不能发送 GET_POWER(0x14)');
		equal(countCmd(sim, Cmd.ERASE), 0);
	});

	it('stageWrite 后、commitWrite 前取消：已 staging 在编程器缓存的数据绝不提交到目标 Flash', async () => {
		const sim = new SimProgrammer();
		seedNvr(sim);
		const client = new F2mcLinkClient(sim);
		const cancel = noCancel();
		const realStage = client.stageWrite.bind(client);
		let userStaged = 0;
		client.stageWrite = async (addr: number, data: Buffer) => {
			await realStage(addr, data);
			if (addr < 0xFF00) {
				userStaged++;
				if (userStaged === 2) {
					cancel.cancelled = true;
				}
			}
		};

		await rejects(
			program(client, makeImage(600), OPTS, () => undefined, cancel),
			(error: ProgError) => error.kind === 'cancelled'
		);
		const userCommits = sim.frameLog.filter(f => f[1] === Cmd.WRITE_COMMIT).slice(3);
		equal(userCommits.length, 1, '只有第 1 个用户块 commit 到目标，第 2 块在缓存阶段取消未提交');
		ok(sim.flash.get(0x8000) !== undefined, '第 1 块已写入');
		equal(sim.flash.get(0x8000 + 512), undefined, '第 2 块缓存数据未写入 Flash');
	});

	it('写安全位 + 不复位：提示读保护生效且读写会话结束，不再提示保持编程模式；模拟复位提示兼容模式', async () => {
		const sim = new SimProgrammer();
		seedNvr(sim);
		const client = new F2mcLinkClient(sim);
		const logs: string[] = [];
		await program(
			client,
			makeImage(32),
			{ writeSecure: true, resetAfter: false },
			e => {
				if (e.type === 'log') {logs.push(e.message);}
			},
			noCancel()
		);
		ok(logs.some(m => m.includes('读保护已生效，读写会话已结束')));
		ok(!logs.some(m => m.includes('保持编程模式')), '写安全位并 QUIT 后绝不能声称仍保持编程模式');
		equal(sim.locked, true);

		const sim2 = new SimProgrammer();
		seedNvr(sim2);
		const client2 = new F2mcLinkClient(sim2);
		const logs2: string[] = [];
		await program(
			client2,
			makeImage(32),
			{ writeSecure: false, resetAfter: true },
			e => {
				if (e.type === 'log') {logs2.push(e.message);}
			},
			noCancel()
		);
		ok(logs2.some(m => m.includes('当前为兼容模式')));
	});
});
