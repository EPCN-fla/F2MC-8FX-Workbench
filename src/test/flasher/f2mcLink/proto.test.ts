// F2MC-LINK L1 协议（vendor/proto）单元测试（移植自 f2mc-core proto.rs 测试）。
// 运行：npm run compile && node --test dist/test/flasher/
import { deepEqual, equal, rejects } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ProgError } from '../../../flasher/f2mcLink/errors';
import { ALLOW_SEVERE, Cmd, F2mcLinkClient, Timeout } from '../../../flasher/f2mcLink/proto';
import { SimProgrammer, SimState } from '../../../flasher/f2mcLink/sim';
import { transact, type DapTransport } from '../../../flasher/f2mcLink/vendor';

/** 恒超时传输层（验证超时不重试） */
class TimeoutTransport implements DapTransport {
	public calls = 0;
	public async dapTransfer(_request: Buffer, _timeoutMs: number): Promise<Buffer> {
		this.calls++;
		throw ProgError.timeout();
	}
}


/** 记录请求帧并按脚本返回响应的模拟传输层 */
class ClientScriptTransport implements DapTransport {
	public readonly requests: Buffer[] = [];
	public constructor(private readonly handler: (request: Buffer, callIndex: number) => Buffer) {}
	public async dapTransfer(request: Buffer, _timeoutMs: number): Promise<Buffer> {
		this.requests.push(Buffer.from(request));
		return this.handler(request, this.requests.length);
	}
}

describe('f2mcLink/vendor+proto', () => {
	it('ABORTED(0x0B) 状态码映射为用户取消', async () => {
		const abortedTransport: DapTransport = {
			dapTransfer: async () => Buffer.from([0x80, 0x0B])
		};
		await rejects(
			transact(abortedTransport, Cmd.ENTER_PGM, Buffer.alloc(0), 0, 1000),
			(error: ProgError) => error.kind === 'cancelled'
		);
	});

	it('传输层错误重试一次后成功（sim.failNext=1）', async () => {
		const sim = new SimProgrammer();
		sim.failNext = 1;
		const client = new F2mcLinkClient(sim);
		const id = await client.ping();
		equal(id, 'F2MC-LINK');
		deepEqual(client.fwVersion, [0, 1, 0]);
	});

	it('设备状态码错误不重试（安全锁）', async () => {
		const sim = new SimProgrammer();
		sim.locked = true;
		const client = new F2mcLinkClient(sim);
		await rejects(client.enterPgm(), (error: ProgError) => error.kind === 'securityLocked');
		const enterCount = sim.frameLog.filter(frame => frame[1] === Cmd.ENTER_PGM).length;
		equal(enterCount, 1);
	});

	it('命令超时不重试（固件可能仍在执行）', async () => {
		const transport = new TimeoutTransport();
		await rejects(
			transact(transport, Cmd.PING, Buffer.alloc(0), 12, 100),
			(error: ProgError) => error.kind === 'timeout'
		);
		equal(transport.calls, 1);
	});

	it('WRITE_BEGIN/DATA/COMMIT 帧格式与 ≤56B 拆包', async () => {
		const sim = new SimProgrammer();
		const client = new F2mcLinkClient(sim);
		await client.ping();
		await client.enterPgm();
		await client.erase(0);
		await client.flashInit(0x02, 0x7C);

		const data = Buffer.alloc(130, 0xAB); // 130 = 56+56+18 → 3 个 DATA 包
		await client.writeBlock(0x8123, data);

		const begin = sim.frameLog.find(frame => frame[1] === Cmd.WRITE_BEGIN);
		if (!begin) {
			throw new Error('缺少 WRITE_BEGIN 帧');
		}
		deepEqual([...begin.subarray(4, 8)], [0x81, 0x23, 0x00, 130]);
		const dataFrames = sim.frameLog.filter(frame => frame[1] === Cmd.WRITE_DATA);
		equal(dataFrames.length, 3);
		equal(dataFrames[0].length - 4, 56);
		equal(dataFrames[1].length - 4, 56);
		equal(dataFrames[2].length - 4, 18);
		equal(sim.flash.get(0x8123), 0xAB);
		equal(sim.flash.get(0x8123 + 129), 0xAB);
	});

	it('SET_CHIP 下发型号名供固件选择 DA', async () => {
		const sim = new SimProgrammer();
		const client = new F2mcLinkClient(sim);
		await client.setChip('MB95F698K');
		equal(sim.chipName, 'MB95F698K');
		const frame = sim.frameLog.find(item => item[1] === Cmd.SET_CHIP);
		if (!frame) {
			throw new Error('缺少 SET_CHIP 帧');
		}
		equal(frame.subarray(4).toString('ascii'), 'MB95F698K');
	});

	it('RESET_RUN 解析新版固件复位方式', async () => {
		const client = new F2mcLinkClient(new SimProgrammer());
		equal(await client.resetRun(), 'simulated');
	});

	it('READ_BEGIN/DATA 分块取回', async () => {
		const sim = new SimProgrammer();
		const client = new F2mcLinkClient(sim);
		await client.ping();
		await client.enterPgm();
		await client.erase(0);
		await client.flashInit(0x02, 0x7C);
		await client.writeBlock(0x9000, Buffer.alloc(100, 7));

		const got = await client.readBlock(0x9000, 100);
		equal(got.length, 100);
		equal(got.every(byte => byte === 7), true);
		const readDataCount = sim.frameLog.filter(frame => frame[1] === Cmd.READ_DATA).length;
		equal(readDataCount, 2); // 56 + 44
	});

	it('状态机防呆：SYNCED 态发 WRITE_BEGIN → STATE_ERROR', async () => {
		const sim = new SimProgrammer();
		const client = new F2mcLinkClient(sim);
		await client.ping();
		await client.enterPgm();
		equal(sim.state, SimState.SYNCED);
		await rejects(
			client.writeBlock(0x8000, Buffer.from([1, 2, 3])),
			(error: ProgError) => error.kind === 'deviceStatus'
		);
	});

	it('0xA5 单次授权载荷精确编码在 ERASE / WRITE_COMMIT / WRITE_SECURE 末尾，默认命令不带', async () => {
		const t = new ClientScriptTransport(() => Buffer.from([0x80, 0x00]));
		const client = new F2mcLinkClient(t);
		await client.eraseWithPermission(0x1234, true);
		await client.eraseWithPermission(0x1234, false);
		await client.commitWrite(true);
		await client.commitWrite(false);
		await client.secureWithPermission(true);
		await client.writeSecure();

		deepEqual(t.requests.map(frame => [...frame]), [
			[0x80, 0x04, 0x03, 0x00, 0x12, 0x34, ALLOW_SEVERE],
			[0x80, 0x04, 0x02, 0x00, 0x12, 0x34],
			[0x80, 0x08, 0x01, 0x00, ALLOW_SEVERE],
			[0x80, 0x08, 0x00, 0x00],
			[0x80, 0x0F, 0x01, 0x00, ALLOW_SEVERE],
			[0x80, 0x0F, 0x00, 0x00]
		]);
	});

	it('stageWrite 与 commitWrite 分离：WRITE_COMMIT 被 0x0D 拒绝后只重发 COMMIT 不重传写缓冲', async () => {
		const t = new ClientScriptTransport(request => {
			if (request[1] === Cmd.WRITE_COMMIT) {
				const commits = t.requests.filter(r => r[1] === Cmd.WRITE_COMMIT).length;
				if (commits === 1) {
					return Buffer.from([0x80, 0x0D, 0x10, 0x0E]); // 第一次 commit 回 3600 mV 欠压拒绝
				}
			}
			return Buffer.from([0x80, 0x00]);
		});
		const client = new F2mcLinkClient(t);
		await client.stageWrite(0x8000, Buffer.alloc(100, 0x5A));
		await rejects(client.commitWrite(false), (error: ProgError) => error.kind === 'lowVoltage' && error.mv === 3600);
		await client.commitWrite(true);

		const beginCount = t.requests.filter(r => r[1] === Cmd.WRITE_BEGIN).length;
		const dataCount = t.requests.filter(r => r[1] === Cmd.WRITE_DATA).length;
		const commitFrames = t.requests.filter(r => r[1] === Cmd.WRITE_COMMIT);
		equal(beginCount, 1);
		equal(dataCount, 2); // 100 = 56 + 44
		equal(commitFrames.length, 2);
		deepEqual([...commitFrames[0]], [0x80, 0x08, 0x00, 0x00]);
		deepEqual([...commitFrames[1]], [0x80, 0x08, 0x01, 0x00, 0xA5]);
	});

	it('客户端本地拦截地址折返与跨 0x10000 块（不发任何帧到总线）', async () => {
		const t = new ClientScriptTransport(() => Buffer.from([0x80, 0x00]));
		const client = new F2mcLinkClient(t);
		await rejects(client.writeBlock(0x10000, Buffer.from([1])), (error: ProgError) => error.kind === 'badParam');
		await rejects(client.writeBlock(0xFF00, Buffer.alloc(512, 1)), (error: ProgError) => error.kind === 'badParam'); // 0xFF00+512 = 0x10100
		await rejects(client.readBlock(0xFFF0, 32), (error: ProgError) => error.kind === 'badParam');
		await rejects(client.erase(0x10000), (error: ProgError) => error.kind === 'badParam');
		await rejects(client.erase(0x1FFBB), (error: ProgError) => error.kind === 'badParam');
		equal(t.requests.length, 0);
	});

	it('CR_TRIM_WRITE/SEND_BREAK/ABORT 包装命令帧与超时配置完整', async () => {
		const t = new ClientScriptTransport(() => Buffer.from([0x80, 0x00]));
		const client = new F2mcLinkClient(t);
		await client.crTrimWrite(0xFFBB, 0x5A);
		await client.crTrimWrite(0xFFBB, 0x5A, true);
		await client.sendBreak();
		await client.abort();
		equal(Timeout.CR_TRIM_WRITE, 2_000);
		equal(Timeout.SEND_BREAK, 1_000);
		equal(Timeout.ABORT, 1_000);
		deepEqual(t.requests.map(f => [...f]), [
			[0x80, 0x0B, 0x03, 0x00, 0xFF, 0xBB, 0x5A],
			[0x80, 0x0B, 0x04, 0x00, 0xFF, 0xBB, 0x5A, 0xA5],
			[0x80, 0x10, 0x00, 0x00],
			[0x80, 0x12, 0x00, 0x00]
		]);
		await rejects(client.crTrimWrite(0x10000, 0), (error: ProgError) => error.kind === 'badParam');
		await rejects(client.crTrimWrite(0xFFBB, 256), (error: ProgError) => error.kind === 'badParam');
		equal(t.requests.length, 4);
	});

	it('ENTER_PGM 超时预算对齐 v0.3.0 为 70 s（覆盖固件 3 轮放电/上电/握手/时钟重试最坏路径）', () => {
		equal(Timeout.ENTER_PGM, 70_000);
	});
});
