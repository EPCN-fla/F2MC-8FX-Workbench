import * as path from 'node:path';

import * as vscode from 'vscode';
import { SerialPort } from 'serialport';

import { BuilderOptionsWebview } from './build/builderOptionsWebview';
import { createBuildLayout, runProjectTask } from './build/buildRunner';
import { runFlashErase, runFlashPowerStatus, runFlashReadout, runFlashRecover, runFlashVerify } from './flasher/flasherService';
import { applyChipToProjectFiles } from './project/chipProjectWriter';
import { findChipByModel, getChipCategories, loadChipCatalog } from './project/chipCatalog';
import type { F2mcChipInfo } from './project/chipCatalog';
import { PROJECT_CONTEXT } from './constants';
import { registerCppConfigurationProvider } from './intellisense/cppConfigurationProvider';
import { parsePrjProject, parseWspProject } from './project/projectParser';
import { createProjectGitignore, createVsCodeWorkspace, discoverProjectConfig, persistProjectConfig } from './project/projectStorage';
import { F2mcProjectNode, F2mcProjectTreeProvider } from './project/projectTree';
import { saveProjectFiles } from './project/projectWriter';
import { F2mcChipSelectionKey, F2mcProgrammerSettingKey, F2mcProjectPropertyKey, F2mcSettingsTreeProvider, getProjectPropertyLabel } from './project/settingsTree';
import { getProgrammerSettings, initProgrammerSettings, updateProgrammerSetting } from './common/programmerSettings';
import { pickAndSetupToolchain } from './toolchain/toolchainInstaller';
import { toWorkspaceRelativePath } from './common/pathUtils';
import type { BuildKind, F2mcProjectConfig, F2mcProjectInfo } from './types';

const IS_F2MC_LINK_CONTEXT = 'f2mc_workbench.isF2mcLinkProgrammer';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const treeProvider = new F2mcProjectTreeProvider(context.extensionPath);
	const settingsTreeProvider = new F2mcSettingsTreeProvider(context.extensionPath);
	initProgrammerSettings(context.globalState);
	const treeView = vscode.window.createTreeView('fh.view', {
		treeDataProvider: treeProvider,
		dragAndDropController: treeProvider,
		showCollapseAll: true
	});
	const settingsTreeView = vscode.window.createTreeView('fh.settings', {
		treeDataProvider: settingsTreeProvider,
		showCollapseAll: false
	});

	const outputChannel = vscode.window.createOutputChannel('F2MC-8FX Build');
	// 左侧对齐下 priority 越小越靠右：取负值让本插件按钮排在左侧区域的最右端
	const statusBarItems = [
		createStatusBarItem('f2mc_workbench.project.build', '$(tools)', '编译', '编译工程', -100),
		createStatusBarItem('f2mc_workbench.project.download', '$(arrow-circle-down)', '烧录', '烧录目标文件', -101),
		createStatusBarItem('f2mc_workbench.project.erase', '$(circle-slash)', '擦除', '整片擦除目标芯片', -102),
		createStatusBarItem('f2mc_workbench.project.clean', '$(trash)', '清理', '清理编译产物', -103)
	];
	context.subscriptions.push(...statusBarItems);

	// 状态栏执行动画：命令运行期间图标旋转，引用计数保证并发重复触发不会过早停止旋转
	const statusBarIdleText = new Map<string, string>();
	const statusBarSpinCount = new Map<string, number>();
	for (const item of statusBarItems) {
		const command = item.command;
		if (typeof command === 'string') {
			statusBarIdleText.set(command, item.text);
		}
	}
	async function withStatusBarSpin(command: string, run: () => Promise<void>): Promise<void> {
		const item = statusBarItems.find(entry => entry.command === command);
		const idleText = statusBarIdleText.get(command);
		if (!item || idleText === undefined) {
			await run();
			return;
		}
		const count = (statusBarSpinCount.get(command) ?? 0) + 1;
		statusBarSpinCount.set(command, count);
		if (count === 1) {
			const label = idleText.replace(/^\S+\s+/, '');
			item.text = `$(sync~spin) ${label}`;
		}
		try {
			await run();
		} finally {
			const remaining = (statusBarSpinCount.get(command) ?? 1) - 1;
			if (remaining <= 0) {
				statusBarSpinCount.delete(command);
				item.text = idleText;
			} else {
				statusBarSpinCount.set(command, remaining);
			}
		}
	}
	const chips = await loadChipCatalog(context.extensionPath);
	settingsTreeProvider.setChips(chips);
	context.subscriptions.push(treeView, settingsTreeView, outputChannel);
	context.subscriptions.push(treeProvider.onDidChangeProjectConfig(async config => {
		try {
			await persistProjectConfig(config);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			outputChannel.appendLine(`[project] 保存工程索引失败: ${message}`);
			void vscode.window.showErrorMessage(`保存 F2MC-8FX 工程索引失败：${message}`);
		}
	}));
	async function syncProgrammerContext(): Promise<void> {
		await vscode.commands.executeCommand('setContext', IS_F2MC_LINK_CONTEXT, getProgrammerSettings().programmerType === 'f2mcLink');
	}

	context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
		if (event.affectsConfiguration('f2mc-8fx-workbench')) {
			settingsTreeProvider.refresh();
			void syncProgrammerContext();
		}
	}));

	async function loadCurrentProject(showMessage = false): Promise<F2mcProjectConfig | undefined> {
		const config = await discoverProjectConfig();
		treeProvider.setProject(config);
		settingsTreeProvider.setProject(config);
		await vscode.commands.executeCommand('setContext', PROJECT_CONTEXT, Boolean(config));
		await syncProgrammerContext();
		for (const item of statusBarItems) {
			if (config) {
				item.show();
			} else {
				item.hide();
			}
		}

		if (showMessage) {
			if (config) {
				void vscode.window.showInformationMessage(`已加载 F2MC-8FX 工程：${path.basename(config.wspPath)}`);
			} else {
				void vscode.window.showInformationMessage('未在当前工作区发现 F2MC-8FX 工程');
			}
		}

		return config;
	}

	context.subscriptions.push(
		vscode.commands.registerCommand('f2mc_workbench.settings.editProjectProperty', async (propertyKey?: F2mcProjectPropertyKey) => {
			const config = treeProvider.getProjectConfig() ?? await ensureProjectLoaded(loadCurrentProject);
			if (config && propertyKey && await editProjectProperty(config, propertyKey)) {
				treeProvider.refresh();
				settingsTreeProvider.refresh();
				await persistProjectConfig(config);
				await saveProjectFiles(config);
			}
		}),
		vscode.commands.registerCommand('f2mc_workbench.settings.selectChip', async (selectionKey?: F2mcChipSelectionKey) => {
			const config = treeProvider.getProjectConfig() ?? await ensureProjectLoaded(loadCurrentProject);
			if (config && selectionKey && await selectProjectChip(config, chips, selectionKey)) {
				treeProvider.refresh();
				settingsTreeProvider.refresh();
				await persistProjectConfig(config);
				await saveProjectFiles(config);
			}
		}),
		vscode.commands.registerCommand('f2mc_workbench.settings.openBuilderOptions', async () => {
			const config = treeProvider.getProjectConfig() ?? await ensureProjectLoaded(loadCurrentProject);
			await BuilderOptionsWebview.open(context, config);
		}),
		vscode.commands.registerCommand('f2mc_workbench.settings.editProgrammerSetting', async (settingKey?: F2mcProgrammerSettingKey) => {
			if (settingKey) {
				await editProgrammerSetting(settingKey);
				settingsTreeProvider.refresh();
			}
		}),
		vscode.commands.registerCommand('f2mc_workbench.settings.installToolchain', async () => {
			await pickAndSetupToolchain();
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.importWsp', async () => {
			await importWspProject(outputChannel);
			await loadCurrentProject();
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.refresh', async () => {
			await loadCurrentProject(true);
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.build', async (node?: F2mcProjectNode) => {
			await withStatusBarSpin('f2mc_workbench.project.build', () => runProjectCommand(treeProvider, loadCurrentProject, outputChannel, context.extensionPath, 'build', node));
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.addFile', async (node?: F2mcProjectNode) => {
			const config = treeProvider.getProjectConfig() ?? await ensureProjectLoaded(loadCurrentProject);
			if (config) {
				await addProjectFile(treeProvider, config, node);
			}
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.addFolder', async (node?: F2mcProjectNode) => {
			const config = treeProvider.getProjectConfig() ?? await ensureProjectLoaded(loadCurrentProject);
			if (config) {
				await addProjectFolder(treeProvider, config, node);
			}
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.save_all', async () => {
			const config = treeProvider.getProjectConfig() ?? await ensureProjectLoaded(loadCurrentProject);
			if (config) {
				await saveProjectFiles(config);
				await persistProjectConfig(config);
				void vscode.window.showInformationMessage('已保存 F2MC-8FX 工程配置。');
			}
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.clean', async (node?: F2mcProjectNode) => {
			await withStatusBarSpin('f2mc_workbench.project.clean', () => runProjectCommand(treeProvider, loadCurrentProject, outputChannel, context.extensionPath, 'clean', node));
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.erase', async () => {
			// F2MC-LINK 擦除无需强制导入工程（内部按工程 cpuName 或手选型号严格校验），泽兆维持原工程入口
			if (getProgrammerSettings().programmerType === 'f2mcLink') {
				const cfg = treeProvider.getProjectConfig();
				const active = cfg ? (cfg.projects.find(p => p.isActive) ?? cfg.projects[0]) : undefined;
				await withStatusBarSpin('f2mc_workbench.project.erase', () => runFlashErase(outputChannel, active?.cpuName, context.extensionPath));
			} else {
				await withStatusBarSpin('f2mc_workbench.project.erase', () => runProjectCommand(treeProvider, loadCurrentProject, outputChannel, context.extensionPath, 'erase'));
			}
		}),

		vscode.commands.registerCommand('f2mc_workbench.project.download', async () => {
			await withStatusBarSpin('f2mc_workbench.project.download', () => runProjectCommand(treeProvider, loadCurrentProject, outputChannel, context.extensionPath, 'download'));
		}),
		vscode.commands.registerCommand('f2mc_workbench.flasher.verify', async () => {
			const cfg = treeProvider.getProjectConfig();
			const active = cfg ? (cfg.projects.find(p => p.isActive) ?? cfg.projects[0]) : undefined;
			await runFlashVerify(active ? createBuildLayout(active) : undefined, outputChannel, context.extensionPath);
		}),
		vscode.commands.registerCommand('f2mc_workbench.flasher.readout', async () => {
			const cfg = treeProvider.getProjectConfig();
			const active = cfg ? (cfg.projects.find(p => p.isActive) ?? cfg.projects[0]) : undefined;
			await runFlashReadout(active?.cpuName, outputChannel, context.extensionPath);
		}),
		vscode.commands.registerCommand('f2mc_workbench.flasher.recover', async () => {
			const cfg = treeProvider.getProjectConfig();
			const active = cfg ? (cfg.projects.find(p => p.isActive) ?? cfg.projects[0]) : undefined;
			await runFlashRecover(active?.cpuName, outputChannel, context.extensionPath);
		}),
		vscode.commands.registerCommand('f2mc_workbench.flasher.powerStatus', async () => {
			await runFlashPowerStatus(outputChannel);
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.addProject', async (node?: F2mcProjectNode) => {
			const config = treeProvider.getProjectConfig() ?? await ensureProjectLoaded(loadCurrentProject);
			if (config) {
				await addWorkspaceProject(treeProvider, config, node);
			}
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.setActive', async (node?: F2mcProjectNode) => {
			if (node?.project) {
				treeProvider.setActiveProject(node.project);
			}
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.removeNode', async (node?: F2mcProjectNode) => {
			await removeProjectNode(treeProvider, node);
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.removeProject', async (node?: F2mcProjectNode) => {
			await removeProjectNode(treeProvider, node);
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.openFile', async (node?: F2mcProjectNode) => {
			if (node?.resourceUri) {
				await vscode.commands.executeCommand('vscode.open', node.resourceUri);
			}
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.moveUp', (node?: F2mcProjectNode) => {
			if (node) {
				treeProvider.moveNode(node, -1);
			}
		}),
		vscode.commands.registerCommand('f2mc_workbench.project.moveDown', (node?: F2mcProjectNode) => {
			if (node) {
				treeProvider.moveNode(node, 1);
			}
		})
	);

	await loadCurrentProject();
	await registerCppConfigurationProvider(context, () => treeProvider.getProjectConfig());
}

export function deactivate(): void {
	// No-op.
}

function createStatusBarItem(command: string, icon: string, text: string, tooltip: string, priority: number): vscode.StatusBarItem {
	const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, priority);
	item.text = `${icon} ${text}`;
	item.command = command;
	item.tooltip = tooltip;
	return item;
}

async function importWspProject(outputChannel: vscode.OutputChannel): Promise<void> {
	const selected = await vscode.window.showOpenDialog({
		canSelectFiles: true,
		canSelectFolders: false,
		canSelectMany: false,
		filters: {
			'F2MC-8FX Workspace': ['wsp'],
			'All Files': ['*']
		},
		title: '选择工程文件'
	});

	if (!selected || selected.length === 0) {
		return;
	}

	const wspUri = selected[0];
	const wspPath = wspUri.fsPath;
	const config = await parseWspProject(wspPath);
	await persistProjectConfig(config);
	const workspaceFile = await createVsCodeWorkspace(config);
	const gitignoreFile = await createProjectGitignore(config);

	const openAction = '打开工作区';
	const laterAction = '稍后';
	const choice = await vscode.window.showInformationMessage(
		`已导入 ${path.basename(wspPath)}，是否切换至工作区？`,
		openAction,
		laterAction
	);

	outputChannel.appendLine(`[import] .wsp: ${wspPath}`);
	outputChannel.appendLine(`[import] workspace: ${workspaceFile}`);
	outputChannel.appendLine(`[import] gitignore: ${gitignoreFile}`);

	if (choice === openAction) {
		await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(workspaceFile), false);
	}
}

async function addProjectFile(treeProvider: F2mcProjectTreeProvider, config: F2mcProjectConfig, node?: F2mcProjectNode): Promise<void> {
	const selected = await vscode.window.showOpenDialog({
		canSelectFiles: true,
		canSelectFolders: false,
		canSelectMany: false,
		defaultUri: vscode.Uri.file(config.rootPath),
		filters: {
			'F2MC-8FX Files': ['c', 'asm', 'lib'],
			'All Files': ['*']
		},
		title: '添加文件'
	});

	if (!selected || selected.length === 0) {
		return;
	}

	treeProvider.addFile(selected[0].fsPath, node);
}

async function addProjectFolder(treeProvider: F2mcProjectTreeProvider, _config: F2mcProjectConfig, node?: F2mcProjectNode): Promise<void> {
	const folderName = await vscode.window.showInputBox({
		title: '创建新文件夹',
		prompt: '请输入文件夹名称',
		placeHolder: 'New Folder',
		validateInput: value => value.trim().length > 0 ? undefined : '文件夹名称不能为空'
	});

	if (!folderName) {
		return;
	}

	treeProvider.addFolder(folderName.trim(), node);
}

async function addWorkspaceProject(treeProvider: F2mcProjectTreeProvider, config: F2mcProjectConfig, _node?: F2mcProjectNode): Promise<void> {
	const selected = await vscode.window.showOpenDialog({
		canSelectFiles: true,
		canSelectFolders: false,
		canSelectMany: false,
		defaultUri: vscode.Uri.file(config.rootPath),
		filters: {
			'F2MC-8FX Project': ['prj'],
			'All Files': ['*']
		},
		title: '添加项目'
	});

	if (!selected || selected.length === 0) {
		return;
	}

	const project = await parsePrjProject(selected[0].fsPath);
	treeProvider.addProject(project);
}

async function runProjectCommand(
	treeProvider: F2mcProjectTreeProvider,
	loader: () => Promise<F2mcProjectConfig | undefined>,
	outputChannel: vscode.OutputChannel,
	extensionPath: string,
	kind: BuildKind,
	node?: F2mcProjectNode
): Promise<void> {
	const config = treeProvider.getProjectConfig() ?? await ensureProjectLoaded(loader);
	if (!config) {
		return;
	}

	const taskConfig = node?.project
		? {
			...config,
			projects: config.projects.map(project => ({
				...project,
				isActive: project === node.project
			}))
		}
		: config;
	await runProjectTask(taskConfig, kind, outputChannel, extensionPath);
}

async function removeProjectNode(treeProvider: F2mcProjectTreeProvider, node?: F2mcProjectNode): Promise<void> {
	if (!node) {
		return;
	}

	const label = typeof node.label === 'string' ? node.label : node.label?.label ?? '所选节点';
	const isProject = node.kind === 'project';
	const message = isProject
		? `确认移除项目“${label}”吗？`
		: `确认移除“${label}”吗？本地文件仍保留`;
	const confirm = '移除';
	const choice = await vscode.window.showWarningMessage(message, { modal: true }, confirm);
	if (choice === confirm) {
		treeProvider.removeNode(node);
	}
}

async function ensureProjectLoaded(loader: () => Promise<F2mcProjectConfig | undefined>): Promise<F2mcProjectConfig | undefined> {
	const config = await loader();
	if (!config) {
		const action = '导入';
		const choice = await vscode.window.showWarningMessage('请先导入 F2MC-8FX 工程。', action);
		if (choice === action) {
			await vscode.commands.executeCommand('f2mc_workbench.project.importWsp');
		}
	}
	return config;
}

async function selectProjectChip(config: F2mcProjectConfig, chips: F2mcChipInfo[], selectionKey: F2mcChipSelectionKey): Promise<boolean> {
	const project = config.projects.find(existingProject => existingProject.isActive) ?? config.projects[0];
	if (!project) {
		return false;
	}

	const selectedChip = selectionKey === 'category'
		? await selectChipByCategory(chips, project)
		: await selectChipByModelInCurrentCategory(chips, project);
	if (!selectedChip) {
		return false;
	}

	await applyChipToProjectFiles(project, selectedChip);
	void vscode.window.showInformationMessage(`已选择芯片：${selectedChip.model}`);
	return true;
}

// showQuickPick 总是高亮首项（placeHolder 仅是提示文本）；
// 用 createQuickPick + activeItems 把高亮移到当前配置项，列表顺序保持不变
function showQuickPickActive<T extends vscode.QuickPickItem>(items: T[], options: vscode.QuickPickOptions, active: T | undefined): Promise<T | undefined> {
	return new Promise<T | undefined>(resolve => {
		const picker = vscode.window.createQuickPick<T>();
		picker.items = items;
		picker.title = options.title;
		picker.placeholder = options.placeHolder;
		picker.matchOnDescription = options.matchOnDescription ?? false;
		picker.matchOnDetail = options.matchOnDetail ?? false;
		if (active) {
			picker.activeItems = [active];
		}
		picker.onDidAccept(() => {
			resolve(picker.selectedItems[0]);
			picker.hide();
		});
		picker.onDidHide(() => {
			resolve(undefined);
			picker.dispose();
		});
		picker.show();
	});
}

async function selectChipByCategory(chips: F2mcChipInfo[], project: F2mcProjectInfo): Promise<F2mcChipInfo | undefined> {
	const currentChip = findChipByModel(chips, project.cpuName);
	const items = getChipCategories(chips).map(category => ({ label: category }));
	const selectedCategory = await showQuickPickActive(items, {
		title: '选择芯片类别',
		placeHolder: currentChip?.category ?? '请选择芯片类别'
	}, items.find(item => item.label === currentChip?.category));
	if (!selectedCategory) {
		return undefined;
	}

	return selectChipByModel(chips.filter(chip => chip.category === selectedCategory.label), project, selectedCategory.label);
}

async function selectChipByModelInCurrentCategory(chips: F2mcChipInfo[], project: F2mcProjectInfo): Promise<F2mcChipInfo | undefined> {
	const currentChip = findChipByModel(chips, project.cpuName);
	const category = currentChip?.category;
	const filteredChips = category ? chips.filter(chip => chip.category === category) : chips;
	return selectChipByModel(filteredChips, project, category);
}

async function selectChipByModel(chips: F2mcChipInfo[], project: F2mcProjectInfo, category?: string): Promise<F2mcChipInfo | undefined> {
	const items = chips.map(chip => ({
		label: chip.model,
		description: chip.category,
		detail: `ROM ${chip.romStart}-${chip.romEnd} / RAM ${chip.ramStart}-${chip.ramEnd}`,
		chip
	}));
	const selected = await showQuickPickActive(items, {
		title: category ? `选择芯片型号 - ${category}` : '选择芯片型号',
		placeHolder: project.cpuName ?? '请选择芯片型号',
		matchOnDescription: true,
		matchOnDetail: true
	}, items.find(item => item.chip.model === project.cpuName));
	return selected?.chip;
}

async function editProgrammerSetting(settingKey: F2mcProgrammerSettingKey): Promise<void> {
	const settings = getProgrammerSettings();
	if (settingKey === 'port') {
		let ports;
		try {
			ports = await SerialPort.list();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			void vscode.window.showErrorMessage(`枚举串口失败：${message}`);
			return;
		}
		const items = [{ label: '自动检测', value: 'auto' }, ...ports.map(port => ({ label: port.path, description: port.manufacturer, value: port.path }))];
		const picked = await showQuickPickActive(items, { title: '选择泽兆烧录器串口', placeHolder: settings.programmerPort === 'auto' ? '自动检测' : settings.programmerPort }, items.find(item => item.value === settings.programmerPort));
		if (picked && picked.value !== settings.programmerPort) {
			await updateProgrammerSetting('programmerPort', picked.value);
			void vscode.window.showInformationMessage(`已设置泽兆烧录器串口：${picked.label}。`);
		}
		return;
	}
	if (settingKey === 'type') {
		const current = settings.programmerType;
		const typeItems = [
			{ label: 'Zeztek', description: '上海泽兆烧录器', value: 'zezhao' as const },
			{ label: 'F2MC-LINK', description: '自制编程器', value: 'f2mcLink' as const }
		];
		const picked = await showQuickPickActive(typeItems, {
			title: '选择编程器型号',
			placeHolder: current === 'f2mcLink' ? 'F2MC-LINK' : 'Zeztek'
		}, typeItems.find(item => item.value === current));
		if (picked && picked.value !== current) {
			await updateProgrammerSetting('programmerType', picked.value);
			await vscode.commands.executeCommand('setContext', IS_F2MC_LINK_CONTEXT, picked.value === 'f2mcLink');
			void vscode.window.showInformationMessage(`已切换编程器：${picked.label}。`);
		}
		return;
	}

	if (settingKey === 'mode') {
		const current = settings.programmerMode;
		const modeItems = [
			{ label: '离线', description: '参数与固件保存到烧录器，也可按盒子编程键烧写（推荐）', value: 'offline' as const },
			{ label: '在线', description: '全程由 PC 控制，盒子上的按键失效', value: 'online' as const }
		];
		const picked = await showQuickPickActive(modeItems, {
			title: '选择编程器模式',
			placeHolder: current === 'online' ? '在线' : '离线'
		}, modeItems.find(item => item.value === current));
		if (picked && picked.value !== current) {
			await updateProgrammerSetting('programmerMode', picked.value);
			void vscode.window.showInformationMessage(`已切换编程器模式：${picked.label}。`);
		}
		return;
	}

	if (settingKey === 'secure' || settingKey === 'reset') {
		const title = settingKey === 'secure' ? '写安全位' : '复位运行';
		const descriptions = settingKey === 'secure'
			? { on: '烧录校验后写 0xFFFC=0x01 并发送 QUIT，保护随即生效；读取/校验遇锁停止，解锁需整片擦除且程序全丢', off: '不写安全位（默认）' }
			: { on: '烧录完成后断电重新上电运行用户程序（默认；本板为模拟复位兼容模式）', off: '流程内不执行复位（写安全位时会话结束；操作结束插件仍会断开并释放 USB）' };
		const current = settingKey === 'secure' ? settings.f2mcLinkSecure : settings.f2mcLinkReset;
		const toggleItems = [
			{ label: '开启', description: descriptions.on, value: true },
			{ label: '关闭', description: descriptions.off, value: false }
		];
		const picked = await showQuickPickActive(toggleItems, {
			title: `F2MC-LINK ${title}`,
			placeHolder: current ? '开启' : '关闭'
		}, toggleItems.find(item => item.value === current));
		if (picked && picked.value !== current) {
			await updateProgrammerSetting(settingKey === 'secure' ? 'f2mcLinkSecure' : 'f2mcLinkReset', picked.value);
			void vscode.window.showInformationMessage(`已${picked.value ? '开启' : '关闭'}${title}。`);
		}
		return;
	}

	const current = settings.programmerPower;
	const powerItems = [
		{ label: '5V', value: '5V' as const },
		{ label: '3.3V', value: '3.3V' as const }
	];
	const picked = await showQuickPickActive(powerItems, {
		title: '选择目标电压',
		placeHolder: current
	}, powerItems.find(item => item.value === current));
	if (picked && picked.value !== current) {
		await updateProgrammerSetting('programmerPower', picked.value);
		void vscode.window.showInformationMessage(`已切换目标电压：${picked.label}。`);
	}
}

async function editProjectProperty(config: F2mcProjectConfig, propertyKey: F2mcProjectPropertyKey): Promise<boolean> {
	const project = config.projects.find(existingProject => existingProject.isActive) ?? config.projects[0];
	if (!project) {
		return false;
	}

	const currentValue = getProjectPropertyValue(config, project, propertyKey);
	const nextValue = await vscode.window.showInputBox({
		title: `编辑${getProjectPropertyLabel(propertyKey)}`,
		prompt: getProjectPropertyPrompt(propertyKey),
		value: currentValue,
		validateInput: value => validateProjectPropertyInput(value, propertyKey)
	});

	if (nextValue === undefined) {
		return false;
	}

	setProjectPropertyValue(config, project, propertyKey, nextValue.trim());
	void vscode.window.showInformationMessage(`已更新${getProjectPropertyLabel(propertyKey)}。`);
	return true;
}

function getProjectPropertyValue(config: F2mcProjectConfig, project: F2mcProjectInfo, propertyKey: F2mcProjectPropertyKey): string {
	switch (propertyKey) {
		case 'loadModuleName':
			return stripAbsExtension(project.loadModule ? path.basename(project.loadModule) : `${project.name}.abs`);
		case 'loadModuleDirectory':
			return toWorkspaceRelativePath(project.loadModule ? path.dirname(project.loadModule) : project.directories?.config, config.rootPath);
		case 'objectDirectory':
			return toWorkspaceRelativePath(project.directories?.obj, config.rootPath);
		case 'listDirectory':
			return toWorkspaceRelativePath(project.directories?.lst, config.rootPath);
	}
}

function setProjectPropertyValue(config: F2mcProjectConfig, project: F2mcProjectInfo, propertyKey: F2mcProjectPropertyKey, value: string): void {
	const projectRootPath = project.path ? path.dirname(project.path) : undefined;
	const resolveWorkspacePath = (input: string): string => path.resolve(config.rootPath, input);

	if (!project.directories) {
		project.directories = {};
	}

	switch (propertyKey) {
		case 'loadModuleName': {
			const currentDirectory = project.loadModule ? path.dirname(project.loadModule) : project.directories.config ?? projectRootPath ?? '';
			const loadModuleName = `${stripAbsExtension(value)}.abs`;
			project.loadModule = currentDirectory ? path.join(currentDirectory, loadModuleName) : loadModuleName;
			return;
		}
		case 'loadModuleDirectory': {
			const currentName = project.loadModule ? path.basename(project.loadModule) : `${project.name}.abs`;
			project.loadModule = path.join(resolveWorkspacePath(value), currentName);
			return;
		}
		case 'objectDirectory':
			project.directories.obj = resolveWorkspacePath(value);
			return;
		case 'listDirectory':
			project.directories.lst = resolveWorkspacePath(value);
			return;
	}
}

function isDirectoryProjectProperty(propertyKey: F2mcProjectPropertyKey): boolean {
	return propertyKey === 'loadModuleDirectory' || propertyKey === 'objectDirectory' || propertyKey === 'listDirectory';
}

function validateProjectPropertyInput(value: string, propertyKey: F2mcProjectPropertyKey): string | undefined {
	const trimmed = value.trim();
	if (!trimmed) {
		return `${getProjectPropertyLabel(propertyKey)}不能为空`;
	}

	if (propertyKey === 'loadModuleName') {
		if (/[\\/]/.test(trimmed)) {
			return '生成文件名称不能包含路径分隔符';
		}
		if (path.extname(trimmed)) {
			return '生成文件名称只允许输入名称';
		}
	}

	if (isDirectoryProjectProperty(propertyKey) && path.isAbsolute(trimmed)) {
		return `${getProjectPropertyLabel(propertyKey)}必须是 VS Code 工作区的相对路径`;
	}

	return undefined;
}

function getProjectPropertyPrompt(propertyKey: F2mcProjectPropertyKey): string {
	if (propertyKey === 'loadModuleName') {
		return '请输入生成文件名称';
	}

	return isDirectoryProjectProperty(propertyKey)
		? `请输入${getProjectPropertyLabel(propertyKey)}的相对路径`
		: `请输入${getProjectPropertyLabel(propertyKey)}`;
}

function stripAbsExtension(fileName: string): string {
	return path.extname(fileName).toLowerCase() === '.abs'
		? fileName.slice(0, -path.extname(fileName).length)
		: fileName;
}
