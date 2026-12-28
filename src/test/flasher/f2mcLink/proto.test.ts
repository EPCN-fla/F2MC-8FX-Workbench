// F2MC-LINK L1 协议（vendor/proto）单元测试（移植自 f2mc-core proto.rs 测试）。
// 运行：npm run compile && node --test dist/test/flasher/
import { deepEqual, equal, rejects } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ProgError } from '../../../flasher/f2mcLink/errors';
import { ALLOW_SEVERE, Cmd, F2mcLinkClient, PowerGrade, Timeout } from '../../../flasher/f2mcLink/proto';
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
		deepEqual(client.fwVersion, [0, 3, 0]);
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

	it('supportsPowerStatus 版本门控：>=[0,3,0] 才启用 GET_POWER', () => {
		const client = new F2mcLinkClient(new SimProgrammer());
		equal(client.supportsPowerStatus(), false); // 未 ping
		const cases: Array<[[number, number, number], boolean]> = [
			[[0, 2, 0], false], [[0, 2, 9], false], [[0, 3, 0], true], [[0, 3, 1], true], [[0, 4, 0], true], [[1, 0, 0], true]
		];
		for (const [ver, expected] of cases) {
			client.fwVersion = ver;
			equal(client.supportsPowerStatus(), expected, `ver=${ver.join('.')}`);
		}
	});

	it('GET_POWER(0x14) 请求帧与 7B 小端解析、极值无记录与 ADC 故障处理', async () => {
		const packets = [
			Buffer.from([0x80, 0x00, 1, 0x88, 0x13, 0xC0, 0x12, 0xEC, 0x13]), // grade1, mv=5000, min=4800, max=5100
			Buffer.from([0x80, 0x00, 0, 0xF4, 0x01, 0, 0, 0, 0]), // 断电 500mV，max=0 → 无极值记录
			Buffer.from([0x80, 0x00, 7, 0xFF, 0xFF, 0, 0, 0, 0]) // ADC 故障 grade=7, mv=0xFFFF 合法
		];
		const t = new ClientScriptTransport(() => packets.shift()!);
		const client = new F2mcLinkClient(t);

		const p1 = await client.getPower();
		equal(p1.grade, PowerGrade.Normal);
		equal(p1.mv, 5000);
		deepEqual(p1.eraseRange, [4800, 5100]);
		deepEqual([...t.requests[0]], [0x80, 0x14, 0x00, 0x00]);

		const p2 = await client.getPower();
		equal(p2.grade, PowerGrade.Off);
		equal(p2.mv, 500);
		equal(p2.eraseRange, undefined);

		const p3 = await client.getPower();
		equal(p3.grade, PowerGrade.AdcError);
		equal(p3.mv, 0xFFFF);
	});

	it('GET_POWER 对 grade 不符/min>max/max>6600/非法 mv 判传输错误且不重试不 drain', async () => {
		const invalid = [
			[1, 0x10, 0x0E, 0, 0, 0, 0], // grade=1 但 mv=3600 (Severe=4)
			[1, 0x88, 0x13, 0x00, 0x14, 0x00, 0x13], // min=5120 > max=4864
			[1, 0x88, 0x13, 0, 0, 0x04, 0x1B], // max=6916 > 6600
			[6, 0x58, 0x1B, 0, 0, 0, 0] // mv=7000 > 6600 且非 0xFFFF
		];
		for (const row of invalid) {
			const t = new ClientScriptTransport(() => Buffer.from([0x80, 0x00, ...row]));
			const client = new F2mcLinkClient(t);
			await rejects(client.getPower(), (error: ProgError) => error.kind === 'transport');
			equal(t.requests.length, 1, 'GET_POWER 非法响应不得重发');
		}
	});

	it('PING 校验设备标识不匹配并清空 fwVersion（防误判非 F2MC-LINK 的 CMSIS-DAP）', async () => {
		let good = true;
		const t = new ClientScriptTransport(() => good
			? Buffer.concat([Buffer.from([0x80, 0x00]), Buffer.from('F2MC-LINK', 'latin1'), Buffer.from([0, 3, 0])])
			: Buffer.concat([Buffer.from([0x80, 0x00]), Buffer.from('DAPLINK-X', 'latin1'), Buffer.from([0, 3, 0])]));
		const client = new F2mcLinkClient(t);
		await client.ping();
		deepEqual(client.fwVersion, [0, 3, 0]);
		equal(client.supportsPowerStatus(), true);
		good = false;
		await rejects(client.ping(), (error: ProgError) => error.kind === 'transport' && error.message.includes('F2MC-LINK'));
		equal(client.fwVersion, undefined);
		equal(client.supportsPowerStatus(), false);
	});

	it('setChip 转大写下发、设置 MB95F63* trimMask=0x1F、拦截禁烧系列与 FRAM 且不发帧', async () => {
		const sim = new SimProgrammer();
		const client = new F2mcLinkClient(sim);
		await client.setChip('mb95f636h');
		equal(sim.chipName, 'MB95F636H');
		equal(client.trimMask, 0x1F);
		await client.setChip('MB95F698K');
		equal(client.trimMask, 0xFF);

		const countBefore = sim.frameLog.length;
		for (const bad of ['MB95F314E', 'MB95F352L', 'MB95F202H', 'MB95F21', 'MB95R203']) {
			await rejects(client.setChip(bad), (error: ProgError) => error.kind === 'badParam');
		}
		await rejects(client.setChip(''), (error: ProgError) => error.kind === 'badParam');
		equal(sim.frameLog.length, countBefore);
	});

	it('readBlock/flashInit 拦截负数、NaN 与小数等非法参数，disconnect 同步复位 trimMask', async () => {
		const sim = new SimProgrammer();
		const client = new F2mcLinkClient(sim);
		await client.setChip('MB95F636H');
		equal(client.trimMask, 0x1F);

		const before = sim.frameLog.length;
		await rejects(client.readBlock(0x8000, -1), (error: ProgError) => error.kind === 'badParam');
		await rejects(client.readBlock(0x8000, Number.NaN), (error: ProgError) => error.kind === 'badParam');
		await rejects(client.readBlock(0x8000, 4.5), (error: ProgError) => error.kind === 'badParam');
		await rejects(client.flashInit(-1, 0x7C), (error: ProgError) => error.kind === 'badParam');
		await rejects(client.flashInit(0x02, 256), (error: ProgError) => error.kind === 'badParam');
		equal(sim.frameLog.length, before, '非法参数不得向总线发帧');

		await client.disconnect();
		equal(client.trimMask, 0xFF, 'DISCONNECT 后 trimMask 应随固件 DA 复位回默认值');
	});
});
