// F2MC-LINK 自制编程器 VS Code 入口：原生 CMSIS-DAP v1(HID) + vendor 协议 + v0.3.0 保护流程。
// 不依赖外部 f2mc-programmer-cli；供电/接线/电压限制遵循 Programmer v0.3.0 文档与 v1.2 硬件设计：
// 固定受控 5V 输出（USB 预算 500mA），仅支持允许 5V 的 New8FX 串行编程目标，禁止外部供电并联与 I/O 回灌。

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import * as vscode from 'vscode';

import type { BuildLayout } from '../../build/buildRunner';
import { getProgrammerSettings } from '../../common/programmerSettings';
import { type ChipDef, findChipByName, interfaceError, parseChipsCsv, rangesDesc } from './chipdef';
import { ProgError } from './errors';
import { eraseChip, type CancelToken, type FlowEvent, type FlowReport, program, readFlash, recover, STAGE_LABELS, verifyOnly } from './flow';
import { hexFormatLabel, type HexImage, needsMappingDropConfirmation, parseHexImage, totalBytes } from './hexfile';
import { describeChannel, enumerateHidChannels, HidTransport, type F2mcLinkChannelInfo } from './hidTransport';
import { F2mcLinkClient, formatPowerStatus } from './proto';
import { defaultReadoutFileName, listReadoutExportOptions, type Readout } from './readout';

// 支持 Intel HEX 与 S-record 常见扩展名（内容仍由 parseHexImage 嗅探确认）；.mot 与官方一致支持
const IMAGE_EXTENSIONS = ['.mhx', '.s19', '.mot', '.hex', '.ihx', '.ehx'];

/** 加载插件内置 896.csv 型号表（含真实第 40 列 RC 区间） */
export async function loadF2mcLinkChipTable(extensionPath: string): Promise<ChipDef[]> {
	const csvPath = path.join(extensionPath, 'res', '896.csv');
	return parseChipsCsv(await fs.promises.readFile(csvPath, 'latin1'));
}

/** 用户友好地展示流程错误：预期内 ProgError 只弹干净提示，非预期 stack 写日志；破坏性操作取消才提示整擦风险 */
function reportSessionError(error: unknown, failurePrefix: string, log: (m: string) => void, destructive = true): void {
	if (error instanceof ProgError && error.kind === 'cancelled') {
		if (destructive) {
			log('操作已取消。注意：若取消发生在物理整片擦除启动后，擦除与校准恢复可能已执行，原用户程序可能已被清除。');
			void vscode.window.showInformationMessage('F2MC-LINK 操作已取消（若整片擦除已启动，芯片原程序可能已被擦除，详见输出日志）。');
		} else {
			log('操作已取消（未执行擦除）。');
			void vscode.window.showInformationMessage('F2MC-LINK 操作已取消（未执行擦除）。');
		}
		return;
	}
	const message = error instanceof Error ? error.message : String(error);
	log(`${failurePrefix}: ${message}`);
	if (error instanceof Error && error.stack && !(error instanceof ProgError)) {
		log(`详情: ${error.stack}`);
	}
	if (error instanceof ProgError && (error.kind === 'lowVoltage' || error.kind === 'securityLocked')) {
		void vscode.window.showWarningMessage(`${failurePrefix}：${message}`);
		return;
	}
	void vscode.window.showErrorMessage(`${failurePrefix}：${message}`);
}

/** 打开编程器 HID 通道发 PING 探测，仅标识精确等于 "F2MC-LINK" 才认作本编程器；结束优雅关闭句柄 */
async function probeChannel(channel: F2mcLinkChannelInfo): Promise<boolean> {
	const transport = new HidTransport(channel);
	try {
		const client = new F2mcLinkClient(transport);
		return (await client.ping()) === 'F2MC-LINK';
	} catch {
		return false;
	} finally {
		await transport.close();
	}
}

/** 枚举并探测 F2MC-LINK（支持多台时弹窗选择）；提示设备可能被其它上位机独占 */
async function pickChannel(): Promise<F2mcLinkChannelInfo | undefined> {
	let channels: F2mcLinkChannelInfo[];
	try {
		channels = await enumerateHidChannels();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		void vscode.window.showErrorMessage(`枚举 USB HID 设备失败：${message}`);
		return undefined;
	}

	if (channels.length === 0) {
		void vscode.window.showWarningMessage('未发现 F2MC-LINK 编程器（CMSIS-DAP HID 设备），请确认编程器已通过 USB 连接。');
		return undefined;
	}

	const probed = await Promise.all(channels.map(async channel => ({ channel, isF2mcLink: await probeChannel(channel) })));
	const f2mcChannels = probed.filter(entry => entry.isF2mcLink).map(entry => entry.channel);

	if (f2mcChannels.length === 0) {
		void vscode.window.showWarningMessage(
			`检测到 ${channels.length} 个 CMSIS-DAP HID 设备，但均未能确认为 F2MC-LINK（可能不是本编程器，或正被官方 Studio/CLI/OpenOCD 占用——Windows HID 独占）。请关闭其它上位机并确认连接后重试。`
		);
		return undefined;
	}
	if (f2mcChannels.length === 1) {
		return f2mcChannels[0];
	}

	const picked = await vscode.window.showQuickPick(
		f2mcChannels.map(channel => ({
			label: channel.product,
			description: describeChannel(channel),
			channel
		})),
		{
			title: '检测到多个 F2MC-LINK 编程器，请选择'
		}
	);
	return picked?.channel;
}

/**
 * 解析并校验目标芯片：
 * - 已给定 cpuName：严格按该型号查表并做 interfaceError 检查；不在库或被禁用时直接拒绝，绝不替换成其它型号；
 * - 未给定 cpuName 且 allowPickWhenMissing=true：弹窗仅从 167 款兼容型号中选择。
 */
export async function resolveChipForOperation(
	chipTable: ChipDef[],
	cpuName: string | undefined,
	actionLabel: string,
	allowPickWhenMissing: boolean
): Promise<ChipDef | undefined> {
	const trimmed = cpuName?.trim();
	if (trimmed) {
		const chip = findChipByName(chipTable, trimmed);
		if (!chip) {
			void vscode.window.showWarningMessage(
				`型号 ${trimmed} 不在 F2MC-8FX 型号库（${chipTable.length} 款 FMC8FX）中，已中止${actionLabel}（不会替换为其它型号）。`
			);
			return undefined;
		}
		const reason = interfaceError(chip);
		if (reason) {
			void vscode.window.showWarningMessage(`型号 ${chip.name} 不能使用 F2MC-LINK 进行${actionLabel}：${reason}。已在上电前中止。`);
			return undefined;
		}
		return chip;
	}

	if (!allowPickWhenMissing) {
		void vscode.window.showWarningMessage('未选择目标芯片型号，请先在插件“设置”视图中选择芯片后再执行。');
		return undefined;
	}

	const allowedChips = chipTable.filter(c => !interfaceError(c));
	const picked = await vscode.window.showQuickPick(
		allowedChips.map(c => ({
			label: c.name,
			description: `${(c.flashBytes / 1024).toString()} KB`,
			detail: rangesDesc(c),
			chip: c
		})),
		{
			title: `选择目标芯片型号（${actionLabel}；已过滤 FRAM 及不耐 5V/需 10V RSTX 的系列）`,
			placeHolder: '输入型号关键字筛选（如 636、698、262）',
			matchOnDetail: true
		}
	);
	return picked?.chip;
}

/** 非模态严重欠压确认：只有显式点击确认按钮才 resolve(true)；Esc/关窗/取消一律 resolve(false) */
function makeLowVoltageConfirmer(): (mv: number) => Promise<boolean> {
	return async (mv: number): Promise<boolean> => {
		const confirmLabel = '确认本次任务允许欠压擦写';
		const picked = await vscode.window.showWarningMessage(
			`F2MC-LINK 实测 5V_OUT 为 ${mv} mV（3.500–3.799 V 严重欠压区间）。被拒命令尚未向目标发送帧；确认后仅对本次任务放行严重欠压（不降低 3.500 V 硬下限，不用于下一任务）。`,
			confirmLabel,
			'取消'
		);
		return picked === confirmLabel;
	};
}

/** 超出型号 Flash 物理映射的数据被剔除时，必须在任何擦除/USB 操作前由用户显式确认；NVR/安全位保护剔除只打日志 */
export async function confirmMappingDropIfNeeded(image: HexImage): Promise<boolean> {
	if (!needsMappingDropConfirmation(image)) {
		return true;
	}
	const confirmLabel = '已知悉缺失数据风险，仍继续';
	const count = image.droppedOutOfRange ?? 0;
	const picked = await vscode.window.showWarningMessage(
		`镜像中有 ${count} 字节超出当前所选型号的 Flash 物理映射而被剔除（已输出警告日志）。直接继续可能烧入不完整固件。请核对工程芯片型号或链接配置后再决定。`,
		confirmLabel,
		'取消'
	);
	return picked === confirmLabel;
}

export interface FlashSessionContext {
	client: F2mcLinkClient;
	transport: HidTransport;
	cancel: CancelToken;
	confirmLowVoltage: (mv: number) => Promise<boolean>;
	onEvent: (event: FlowEvent) => void;
}

type RunOutcome<V> = { completed: true; value: V } | { completed: false };

/** 判断失败后固件是否已明确回包、串行队列仍同步（只有此时才适合查询 GET_POWER 或发 DISCONNECT） */
function canCommunicateWithSession(transport: HidTransport, bodyError: unknown, preserveScene: boolean): boolean {
	if (preserveScene || transport.requiresReconnect()) {
		return false;
	}
	if (bodyError === undefined) {
		return true;
	}
	if (!(bodyError instanceof ProgError)) {
		return false;
	}
	// cancelled 来自传输层 finish_abort（已 drain 双响应）或流程检查点主动抛出（无在途命令），队列均已同步
	return (
		bodyError.kind === 'deviceStatus' ||
		bodyError.kind === 'securityLocked' ||
		bodyError.kind === 'lowVoltage' ||
		bodyError.kind === 'verifyMismatch' ||
		bodyError.kind === 'cancelled'
	);
}

interface SessionRunOptions<V> {
	title: string;
	failurePrefix: string;
	/** 是否为可能触发擦除/写入的破坏性会话（用于取消提示文案区分） */
	destructive?: boolean;
	/** 是否跳过收尾阶段的额外 GET_POWER 采样日志（供纯电压查询命令避免重复采样） */
	skipPostPowerLog?: boolean;
	log: (msg: string) => void;
	body: (ctx: FlashSessionContext, progress: vscode.Progress<{ message?: string }>) => Promise<V>;
}

/** 在当前已打开会话上先 PING 确认 F2MC-LINK 身份与版本，再下发 SET_CHIP（对齐官方 CLI 顺序） */
async function prepareChipSession(ctx: FlashSessionContext, chip: ChipDef, log: (msg: string) => void): Promise<void> {
	await ctx.client.ping();
	if (ctx.cancel.cancelled) {
		throw ProgError.cancelled();
	}
	log(`下发型号 SET_CHIP: ${chip.name}`);
	await ctx.client.setChip(chip.name);
}

/** 通用单次 F2MC-LINK 会话执行器：选通道、取消令牌、进度与事件汇接、现场保护收尾、优雅关闭句柄 */
async function runFlasherSession<V>(opts: SessionRunOptions<V>): Promise<RunOutcome<V>> {
	const { log } = opts;
	const destructive = opts.destructive ?? true;
	try {
		return await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: opts.title,
				cancellable: true
			},
			async (progress, token): Promise<RunOutcome<V>> => {
				// 必须在 pickChannel 之前订阅取消令牌，否则通道枚举/选择期间点击取消会被静默忽略
				const cancel: CancelToken = { cancelled: token.isCancellationRequested };
				const cancellation = token.onCancellationRequested(() => {
					cancel.cancelled = true;
				});
				try {
					progress.report({ message: '连接编程器…' });
					const channel = await pickChannel();
					if (cancel.cancelled) {
						log('操作已取消（尚未打开编程器会话）。');
						return { completed: false };
					}
					if (!channel) {
						return { completed: false }; // pickChannel 已提示原因（未发现/被占用/用户取消选择）
					}
					log(`通道: ${describeChannel(channel)}`);

					const transport = new HidTransport(channel);
					transport.setCancel(cancel);
					const client = new F2mcLinkClient(transport);

					const onEvent = (event: FlowEvent): void => {
						if (event.type === 'stage') {
							const text = STAGE_LABELS[event.stage];
							progress.report({ message: `${text}…` });
							if (event.stage !== 'done') {
								log(`=== ${text} ===`);
							}
						} else if (event.type === 'progress') {
							progress.report({ message: `${STAGE_LABELS[event.stage]} ${event.done}/${event.total} 字节…` });
						} else if (event.type === 'warn') {
							log(`警告: ${event.message}`);
						} else {
							log(event.message);
						}
					};

					let box: { value: V } | undefined;
					let bodyError: unknown;
					try {
						const value = await opts.body({ client, transport, cancel, confirmLowVoltage: makeLowVoltageConfirmer(), onEvent }, progress);
						box = { value };
					} catch (error) {
						bodyError = error;
					}

					const preserveScene = transport.requiresReconnect() || (bodyError instanceof ProgError && bodyError.preserveScene);
					try {
						if (canCommunicateWithSession(transport, bodyError, preserveScene)) {
							if (!opts.skipPostPowerLog && client.supportsPowerStatus()) {
								try {
									const power = await client.getPower();
									// 必须在 DISCONNECT 之前读：DISCONNECT 会清除固件保存的最近擦除电压极值
									log(`结束电压采样：${formatPowerStatus(power)}`);
								} catch {
									// 诊断采样失败不阻塞关闭
								}
							}
							try {
								await client.disconnect();
							} catch {
								// 断开通知失败不阻塞释放句柄
							}
						} else if (preserveScene) {
							log('会话结果未知或传输失步：未向编程器发送 DISCONNECT。已停止发送命令并释放 USB；请保持接线与供电、勿拔 USB，确认目标不忙后再重连。');
						} else {
							log('操作异常中止：已按现场保护策略跳过 DISCONNECT 并释放 USB，请结合输出日志检查现场状态。');
						}
					} finally {
						try {
							await transport.close();
						} catch {
							// 关闭兜底不抛出
						}
					}

					if (box !== undefined) {
						return { completed: true, value: box.value };
					}
					if (bodyError !== undefined) {
						throw bodyError;
					}
					return { completed: false };
				} finally {
					cancellation.dispose();
				}
			}
		);
	} catch (error) {
		reportSessionError(error, opts.failurePrefix, log, destructive);
		return { completed: false };
	}
}

function makeLog(outputChannel: vscode.OutputChannel, prefix: string): (msg: string) => void {
	return msg => outputChannel.appendLine(`[${prefix}] ${msg}`);
}

async function loadChipTableOrNotify(extensionPath: string): Promise<ChipDef[] | undefined> {
	try {
		return await loadF2mcLinkChipTable(extensionPath);
	} catch (error) {
		void vscode.window.showErrorMessage(`加载芯片型号库失败：${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
}

/** F2MC-LINK 一键烧录（PING → 擦前校准保护 + 单次整擦 → 写入 → 逐字节校验 → [写安全位] → 复位） */
export async function runF2mcLinkDownload(layout: BuildLayout | undefined, outputChannel: vscode.OutputChannel, extensionPath: string): Promise<void> {
	if (!layout) {
		void vscode.window.showWarningMessage('工程配置不完整，无法确定烧录文件。请先导入工程。');
		return;
	}
	const flashPath = layout.convertedModulePath;
	const extension = path.extname(flashPath).toLowerCase();
	if (!IMAGE_EXTENSIONS.includes(extension)) {
		void vscode.window.showWarningMessage(
			`F2MC-LINK 支持 Intel HEX 与 S-record 文件（${extension || '(无扩展名)'} 不在支持列表 ${IMAGE_EXTENSIONS.join(' ')}），请重新编译生成。`
		);
		return;
	}
	if (!fs.existsSync(flashPath)) {
		void vscode.window.showWarningMessage(`未找到烧录文件 ${path.basename(flashPath)}，请先点击“编译”生成烧录产物。`);
		return;
	}
	if (!layout.project.cpuName) {
		void vscode.window.showWarningMessage('未选择芯片型号，请先在插件“设置”视图中选择芯片。');
		return;
	}

	const log = makeLog(outputChannel, 'flash');
	const chipTable = await loadChipTableOrNotify(extensionPath);
	if (!chipTable) {
		return;
	}
	const chip = await resolveChipForOperation(chipTable, layout.project.cpuName, '烧录', false);
	if (!chip) {
		return;
	}

	let image: HexImage;
	try {
		image = parseHexImage((await fs.promises.readFile(flashPath)).toString('latin1'), chip);
	} catch (error) {
		reportSessionError(error, '烧录文件解析失败', log);
		return;
	}
	log(`文件: ${flashPath}`);
	log(`型号: ${chip.name} Flash ${(chip.flashBytes / 1024).toString()}KB（${rangesDesc(chip)}）`);
	log(`镜像: ${hexFormatLabel(image.format)}，${totalBytes(image)} 字节，${image.segments.length} 个区间`);
	for (const warning of image.warnings) {
		log(`警告: ${warning}`);
	}

	if (!(await confirmMappingDropIfNeeded(image))) {
		log('用户取消：镜像存在超映射剔除字节，未连接编程器');
		return;
	}

	const settings = getProgrammerSettings();
	const outcome = await runFlasherSession<FlowReport>({
		title: 'F2MC-LINK 烧录',
		failurePrefix: '烧录失败',
		destructive: true,
		log,
		body: async ctx => {
			await prepareChipSession(ctx, chip, log);
			return program(
				ctx.client,
				image,
				{
					writeSecure: settings.f2mcLinkSecure,
					resetAfter: settings.f2mcLinkReset,
					confirmLowVoltage: ctx.confirmLowVoltage
				},
				ctx.onEvent,
				ctx.cancel
			);
		}
	});

	if (outcome.completed) {
		const report = outcome.value;
		log(
			`烧录成功：写入 ${report.bytesWritten} 字节，校验 ${report.bytesVerified} 字节，校准恢复 ${report.crTrimFixed} 字节，用时 ${report.elapsedSecs.toFixed(1)} s`
		);
		const unlockNote = report.unlocked ? '（曾加安全锁，已整片擦除解锁）' : '';
		void vscode.window.showInformationMessage(
			`烧录成功：${path.basename(flashPath)}${unlockNote}（写入 ${report.bytesWritten} 字节，用时 ${report.elapsedSecs.toFixed(1)} s）。`
		);
	}
}

/**
 * 独立整片擦除（对齐官方 erase_only 校准保护）：
 * 校验明确型号且兼容接口/电压，保留并恢复未锁片的 CR 校准；锁片只擦一次解锁并做自洽检查。
 * 可在未导入工程时通过手选型号执行；给出 cpuName 时严格按该型号校验不替换。
 */
export async function runF2mcLinkErase(outputChannel: vscode.OutputChannel, cpuName?: string, extensionPath?: string): Promise<void> {
	const resolvedExtPath = extensionPath ?? vscode.extensions.getExtension('Fla1337.f2mc-8fx-workbench')?.extensionPath ?? '';
	if (!resolvedExtPath) {
		void vscode.window.showErrorMessage('无法定位插件安装目录以加载芯片型号库。');
		return;
	}

	const log = makeLog(outputChannel, 'erase');
	const chipTable = await loadChipTableOrNotify(resolvedExtPath);
	if (!chipTable) {
		return;
	}
	// 先校验目标型号并拦截禁区，再弹窗让用户核对具体型号确认擦除
	const chip = await resolveChipForOperation(chipTable, cpuName, '整片擦除', true);
	if (!chip) {
		return;
	}

	const confirm = '确认整片擦除';
	const choice = await vscode.window.showWarningMessage(
		`确认整片擦除目标芯片 ${chip.name}？芯片内用户程序将全部清除并解除安全锁（程序不可恢复）。未锁片会自动备份并恢复出厂 CR 校准；锁片无法预读，擦后仅检查校准自洽性，若校准已丢失将中止。擦除期间请勿断电或拔 USB。`,
		{ modal: true },
		confirm
	);
	if (choice !== confirm) {
		return;
	}
	log(`目标型号: ${chip.name}（${rangesDesc(chip)}）`);

	const outcome = await runFlasherSession<{ done: true }>({
		title: 'F2MC-LINK 擦除',
		failurePrefix: '擦除失败',
		destructive: true,
		log,
		body: async ctx => {
			await prepareChipSession(ctx, chip, log);
			await eraseChip(ctx.client, ctx.onEvent, ctx.cancel, ctx.confirmLowVoltage);
			return { done: true };
		}
	});

	if (outcome.completed) {
		log('整片擦除完成（出厂 CR 校准已按流程保护/检查）');
		void vscode.window.showInformationMessage('擦除成功：目标芯片用户程序已整片清除（出厂 CR 校准已保护/检查）。');
	}
}

/** 解析用于仅校验的镜像路径：优先工程编译产物，不存在/无工程时弹窗让用户选 hex/mhx/s19/mot 文件 */
async function resolveVerifyImagePath(layout: BuildLayout | undefined): Promise<string | undefined> {
	const candidate = layout?.convertedModulePath;
	if (candidate && IMAGE_EXTENSIONS.includes(path.extname(candidate).toLowerCase()) && fs.existsSync(candidate)) {
		return candidate;
	}
	const picked = await vscode.window.showOpenDialog({
		canSelectFiles: true,
		canSelectFolders: false,
		canSelectMany: false,
		title: '选择用于仅校验的镜像文件（只读比对，不会擦除目标）',
		filters: {
			'Intel HEX / S-record': ['mhx', 's19', 'mot', 'hex', 'ihx', 'ehx'],
			'All Files': ['*']
		}
	});
	return picked?.[0]?.fsPath;
}

/** 仅校验（不擦除，目标加锁遇锁即停绝不整擦解锁） */
export async function runF2mcLinkVerify(layout: BuildLayout | undefined, outputChannel: vscode.OutputChannel, extensionPath: string): Promise<void> {
	const log = makeLog(outputChannel, 'verify');
	const chipTable = await loadChipTableOrNotify(extensionPath);
	if (!chipTable) {
		return;
	}
	const chip = await resolveChipForOperation(chipTable, layout?.project.cpuName, '仅校验', true);
	if (!chip) {
		return;
	}
	const imagePath = await resolveVerifyImagePath(layout);
	if (!imagePath) {
		return;
	}

	let image: HexImage;
	try {
		image = parseHexImage((await fs.promises.readFile(imagePath)).toString('latin1'), chip);
	} catch (error) {
		reportSessionError(error, '镜像解析失败', log);
		return;
	}
	log(`仅校验镜像: ${imagePath}（${hexFormatLabel(image.format)}，${totalBytes(image)} 字节）`);
	for (const warning of image.warnings) {
		log(`警告: ${warning}`);
	}
	const dropped = image.droppedOutOfRange ?? 0;

	const outcome = await runFlasherSession<number>({
		title: 'F2MC-LINK 仅校验',
		failurePrefix: '仅校验失败',
		destructive: false,
		log,
		body: async ctx => {
			await prepareChipSession(ctx, chip, log);
			return verifyOnly(ctx.client, image, ctx.onEvent, ctx.cancel);
		}
	});

	if (outcome.completed) {
		const note = dropped > 0 ? `（注意：另有 ${dropped} 字节超映射未纳入比对）` : '';
		log(`仅校验通过：比对 ${outcome.value} 字节，未执行擦除${note}`);
		void vscode.window.showInformationMessage(`仅校验通过（未擦除）：${path.basename(imagePath)} 比对 ${outcome.value} 字节一致${note}。`);
	}
}

/** 按所选型号 RC 物理区间读取并导出备份（Full/Compact × HEX/MHX + Full BIN；先内存编码再保存，绝不因空数据覆盖文件） */
export async function runF2mcLinkReadout(cpuName: string | undefined, outputChannel: vscode.OutputChannel, extensionPath: string): Promise<void> {
	const log = makeLog(outputChannel, 'readout');
	const chipTable = await loadChipTableOrNotify(extensionPath);
	if (!chipTable) {
		return;
	}
	const chip = await resolveChipForOperation(chipTable, cpuName, '读取备份', true);
	if (!chip) {
		return;
	}
	const opts = listReadoutExportOptions();
	const pickedFormat = await vscode.window.showQuickPick(
		opts.map(o => ({
			label: o.label,
			detail: o.detail,
			option: o
		})),
		{
			title: `选择 ${chip.name} 读回导出格式（只读不擦除；目标加锁将停止）`
		}
	);
	if (!pickedFormat) {
		return;
	}
	const option = pickedFormat.option;

	const outcome = await runFlasherSession<Readout>({
		title: 'F2MC-LINK 读取备份',
		failurePrefix: '读取失败',
		destructive: false,
		log,
		body: async ctx => {
			await prepareChipSession(ctx, chip, log);
			return readFlash(ctx.client, chip, ctx.onEvent, ctx.cancel);
		}
	});
	if (!outcome.completed) {
		return;
	}
	const readout = outcome.value;
	log(`读取完成：共 ${readout.totalBytes()} 字节，${readout.segments.length} 段`);

	// 关键安全顺序：先在内存编码成功（Compact 全空或 Compact BIN 会在此抛错），再弹保存框写盘——绝不创建/覆盖出无效空文件
	let encoded: Buffer;
	try {
		encoded = readout.encode(option.mode, option.format);
	} catch (error) {
		reportSessionError(error, '未保存导出文件', log);
		return;
	}

	const defaultName = defaultReadoutFileName(chip.name, option);
	const defaultDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
	const uri = await vscode.window.showSaveDialog({
		title: '保存 F2MC-LINK 读回文件',
		defaultUri: vscode.Uri.file(path.join(defaultDir, defaultName)),
		filters: {
			[option.ext.toUpperCase()]: [option.ext]
		}
	});
	if (!uri) {
		log('用户取消保存，未写入任何文件');
		return;
	}
	try {
		await fs.promises.writeFile(uri.fsPath, encoded);
		log(`已保存读回文件: ${uri.fsPath}（${encoded.length} 字节；注意重新烧录 HEX/MHX 时仍按导入规则保护 NVR/安全位）`);
		void vscode.window.showInformationMessage(`已保存读回文件：${path.basename(uri.fsPath)}（${readout.totalBytes()} 字节，未擦除目标）。`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log(`写入文件失败: ${message}`);
		void vscode.window.showErrorMessage(`写入读回文件失败：${message}`);
	}
}

/** 破坏性链路恢复（recover）：强确认后单次整擦 + 校准恢复 + 独立冷启动复验 */
export async function runF2mcLinkRecover(cpuName: string | undefined, outputChannel: vscode.OutputChannel, extensionPath: string): Promise<void> {
	const log = makeLog(outputChannel, 'recover');
	const chipTable = await loadChipTableOrNotify(extensionPath);
	if (!chipTable) {
		return;
	}
	// 先校验目标型号并拦截禁区，再弹窗让用户核对具体型号确认破坏性恢复
	const chip = await resolveChipForOperation(chipTable, cpuName, '链路恢复（recover）', true);
	if (!chip) {
		return;
	}

	const confirm = '确认执行破坏性恢复（整片擦除）';
	const picked = await vscode.window.showWarningMessage(
		`警告：对 ${chip.name} 执行 F2MC-LINK 恢复（recover）是破坏性操作！会整片擦除一次清空全部用户程序并解除安全锁，恢复/检查 CR 校准后做独立冷启动复验。它不会恢复用户程序，也无法越过完全无法握手的硬件故障。请勿用于普通连接检查。`,
		{ modal: true },
		confirm
	);
	if (picked !== confirm) {
		return;
	}
	log(`恢复目标型号: ${chip.name}（破坏性：整片擦除用户程序）`);

	const outcome = await runFlasherSession<FlowReport>({
		title: 'F2MC-LINK 链路恢复',
		failurePrefix: '恢复失败',
		destructive: true,
		log,
		body: async ctx => {
			await prepareChipSession(ctx, chip, log);
			return recover(ctx.client, ctx.onEvent, ctx.cancel, ctx.confirmLowVoltage);
		}
	});
	if (outcome.completed) {
		const report = outcome.value;
		log(`恢复复验通过：校准恢复 ${report.crTrimFixed} 字节，用时 ${report.elapsedSecs.toFixed(1)} s`);
		void vscode.window.showInformationMessage('恢复链路复验通过：冷启动握手、DA 初始化与 CR 校准读回正常。芯片用户程序已被清除，请重新烧录确认过的镜像。');
	}
}

/** 查询 5V_OUT 实时电压分级与最近擦除极值（只读 GET_POWER，不切换电源、不擦写目标；需固件 >=v0.3.0） */
export async function runF2mcLinkPowerStatus(outputChannel: vscode.OutputChannel): Promise<void> {
	const log = makeLog(outputChannel, 'power');
	const outcome = await runFlasherSession<{ supported: boolean; text: string }>({
		title: 'F2MC-LINK 查询目标电压',
		failurePrefix: '电压查询失败',
		destructive: false,
		skipPostPowerLog: true,
		log,
		body: async ctx => {
			await ctx.client.ping();
			const ver = ctx.client.fwVersion?.join('.') ?? '?';
			if (!ctx.client.supportsPowerStatus()) {
				return { supported: false, text: `当前固件 v${ver} 不支持 GET_POWER（需固件 v0.3.0 及以上）` };
			}
			const p = await ctx.client.getPower();
			const text = `固件 v${ver} | ${formatPowerStatus(p)}`;
			log(text);
			return { supported: true, text };
		}
	});
	if (outcome.completed) {
		if (outcome.value.supported) {
			void vscode.window.showInformationMessage(`F2MC-LINK 5V_OUT：${outcome.value.text}`);
		} else {
			void vscode.window.showInformationMessage(outcome.value.text);
		}
	}
}
