import * as path from 'node:path';

import * as vscode from 'vscode';

import type { F2mcChipInfo } from './chipCatalog';
import { getProgrammerSettings } from '../common/programmerSettings';
import { toWorkspaceRelativePath } from '../common/pathUtils';
import type { F2mcProjectConfig, F2mcProjectInfo } from '../types';

export type F2mcSettingsNodeKind = 'section' | 'property' | 'chip' | 'programmer' | 'empty';

export type F2mcProjectPropertyKey = 'loadModuleName' | 'loadModuleDirectory' | 'objectDirectory' | 'listDirectory';
export type F2mcChipSelectionKey = 'category' | 'model';
export type F2mcProgrammerSettingKey = 'type' | 'mode' | 'power' | 'secure' | 'reset' | 'port';

interface F2mcSettingsNodeInit {
	label: string;
	kind: F2mcSettingsNodeKind;
	iconName?: string;
	icon?: vscode.ThemeIcon;
	collapsibleState?: vscode.TreeItemCollapsibleState;
	command?: vscode.Command;
	project?: F2mcProjectInfo;
	propertyKey?: F2mcProjectPropertyKey;
	chipKey?: F2mcChipSelectionKey;
	programmerKey?: F2mcProgrammerSettingKey;
	description?: string;
	tooltip?: string;
}

interface ProjectPropertyDefinition {
	key: F2mcProjectPropertyKey;
	label: string;
	icon: vscode.ThemeIcon;
	value: (project: F2mcProjectInfo, workspaceRootPath: string) => string;
}

const PROJECT_PROPERTY_DEFINITIONS: ProjectPropertyDefinition[] = [
	{
		key: 'loadModuleName',
		label: '生成文件名称',
		icon: new vscode.ThemeIcon('symbol-file'),
		value: project => project.loadModule ? path.basename(project.loadModule) : `${project.name}.abs`
	},
	{
		key: 'loadModuleDirectory',
		label: '生成文件目录',
		icon: new vscode.ThemeIcon('folder-opened'),
		value: (project, workspaceRootPath) => toWorkspaceRelativePath(project.loadModule ? path.dirname(project.loadModule) : project.directories?.config, workspaceRootPath)
	},
	{
		key: 'objectDirectory',
		label: '编译文件目录',
		icon: new vscode.ThemeIcon('folder-library'),
		value: (project, workspaceRootPath) => toWorkspaceRelativePath(project.directories?.obj, workspaceRootPath)
	},
	{
		key: 'listDirectory',
		label: '列表文件目录',
		icon: new vscode.ThemeIcon('list-tree'),
		value: (project, workspaceRootPath) => toWorkspaceRelativePath(project.directories?.lst, workspaceRootPath)
	}
];

export function getProjectPropertyLabel(propertyKey: F2mcProjectPropertyKey): string {
	return PROJECT_PROPERTY_DEFINITIONS.find(definition => definition.key === propertyKey)?.label ?? propertyKey;
}

export class F2mcSettingsNode extends vscode.TreeItem {
	public readonly kind: F2mcSettingsNodeKind;
	public readonly project: F2mcProjectInfo | undefined;
	public readonly propertyKey: F2mcProjectPropertyKey | undefined;
	public readonly chipKey: F2mcChipSelectionKey | undefined;
	public readonly programmerKey: F2mcProgrammerSettingKey | undefined;

	public constructor(init: F2mcSettingsNodeInit, extensionPath: string) {
		super(init.label, init.collapsibleState ?? vscode.TreeItemCollapsibleState.None);
		this.kind = init.kind;
		this.project = init.project;
		this.propertyKey = init.propertyKey;
		this.chipKey = init.chipKey;
		this.programmerKey = init.programmerKey;
		this.contextValue = `f2mc.setting.${init.kind}`;
		this.command = init.command;
		this.description = init.description;
		this.tooltip = init.tooltip;

		if (init.icon) {
			this.iconPath = init.icon;
		} else if (init.iconName) {
			this.iconPath = vscode.Uri.file(path.join(extensionPath, 'res', 'icon', init.iconName));
		}
	}
}

export class F2mcSettingsTreeProvider implements vscode.TreeDataProvider<F2mcSettingsNode> {
	private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<F2mcSettingsNode | undefined | null | void>();
	public readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;
	private config: F2mcProjectConfig | undefined;
	private chips: F2mcChipInfo[] = [];

	public constructor(private readonly extensionPath: string) {
	}

	public setProject(config: F2mcProjectConfig | undefined): void {
		this.config = config;
		this.onDidChangeTreeDataEmitter.fire();
	}

	public setChips(chips: F2mcChipInfo[]): void {
		this.chips = chips;
		this.onDidChangeTreeDataEmitter.fire();
	}

	public refresh(): void {
		this.onDidChangeTreeDataEmitter.fire();
	}

	public getTreeItem(element: F2mcSettingsNode): vscode.TreeItem {
		return element;
	}

	public getChildren(element?: F2mcSettingsNode): F2mcSettingsNode[] {
		if (!element) {
			return this.createRootNodes();
		}

		if (element.kind === 'section' && element.label === '项目属性') {
			return this.createProjectPropertyNodes();
		}

		if (element.kind === 'section' && element.label === '芯片选择') {
			return this.createChipSelectionNodes();
		}

		if (element.kind === 'section' && element.label === '编程器配置') {
			return this.createProgrammerNodes();
		}

		return [];
	}

	private createRootNodes(): F2mcSettingsNode[] {
		return [
			new F2mcSettingsNode({
				label: '项目属性',
				kind: 'section',
				iconName: 'project.svg',
				collapsibleState: vscode.TreeItemCollapsibleState.Collapsed
			}, this.extensionPath),
			new F2mcSettingsNode({
				label: '芯片选择',
				kind: 'section',
				iconName: 'chip.svg',
				collapsibleState: vscode.TreeItemCollapsibleState.Collapsed
			}, this.extensionPath),
			new F2mcSettingsNode({
				label: '编程器配置',
				kind: 'section',
				iconName: 'download.svg',
				collapsibleState: vscode.TreeItemCollapsibleState.Collapsed
			}, this.extensionPath),
			new F2mcSettingsNode({
				label: '构建器选项',
				kind: 'section',
				iconName: 'builder.svg',
				command: {
					command: 'f2mc_workbench.settings.openBuilderOptions',
					title: '打开构建器选项'
				}
			}, this.extensionPath),
			new F2mcSettingsNode({
				label: '工具链安装',
				kind: 'section',
				iconName: 'toolbox.svg',
				command: {
					command: 'f2mc_workbench.settings.installToolchain',
					title: '工具链安装'
				}
			}, this.extensionPath)
		];
	}

	private createProjectPropertyNodes(): F2mcSettingsNode[] {
		const project = this.getActiveProject();
		if (!project) {
			return [new F2mcSettingsNode({
				label: '请先导入工程',
				kind: 'empty',
				icon: new vscode.ThemeIcon('info'),
				description: '无可编辑项目'
			}, this.extensionPath)];
		}

		return PROJECT_PROPERTY_DEFINITIONS.map(definition => {
			const value = definition.value(project, this.config?.rootPath ?? '');
			return new F2mcSettingsNode({
				label: definition.label,
				kind: 'property',
				icon: definition.icon,
				project,
				propertyKey: definition.key,
				description: value,
				tooltip: value ? `${definition.label}: ${value}` : `${definition.label}: 未设置`,
				command: {
					command: 'f2mc_workbench.settings.editProjectProperty',
					title: `编辑${definition.label}`,
					arguments: [definition.key]
				}
			}, this.extensionPath);
		});
	}

	private createChipSelectionNodes(): F2mcSettingsNode[] {
		const project = this.getActiveProject();
		if (!project) {
			return [new F2mcSettingsNode({
				label: '请先导入工程',
				kind: 'empty',
				icon: new vscode.ThemeIcon('info'),
				description: '无可编辑项目'
			}, this.extensionPath)];
		}

		const chip = this.chips.find(item => item.model.toLowerCase() === project.cpuName?.toLowerCase());
		return [
			new F2mcSettingsNode({
				label: '类别',
				kind: 'chip',
				icon: new vscode.ThemeIcon('symbol-class'),
				chipKey: 'category',
				description: chip?.category ?? '未设置',
				tooltip: `类别: ${chip?.category ?? '未设置'}`,
				command: {
					command: 'f2mc_workbench.settings.selectChip',
					title: '选择芯片类别',
					arguments: ['category']
				}
			}, this.extensionPath),
			new F2mcSettingsNode({
				label: '型号',
				kind: 'chip',
				icon: new vscode.ThemeIcon('chip'),
				chipKey: 'model',
				description: project.cpuName ?? '未设置',
				tooltip: `型号: ${project.cpuName ?? '未设置'}`,
				command: {
					command: 'f2mc_workbench.settings.selectChip',
					title: '选择芯片型号',
					arguments: ['model']
				}
			}, this.extensionPath)
		];
	}

	private createProgrammerNodes(): F2mcSettingsNode[] {
		const settings = getProgrammerSettings();
		const isZezhao = settings.programmerType === 'zezhao';
		const typeLabel = isZezhao ? 'Zeztek（泽兆）' : 'F2MC-LINK（自制）';
		const modeLabel = settings.programmerMode === 'online' ? '在线' : '离线';
		const powerLabel = settings.programmerPower;
		const portLabel = settings.programmerPort === 'auto' ? '自动检测' : settings.programmerPort;
		const secureOn = settings.f2mcLinkSecure;
		const resetOn = settings.f2mcLinkReset;

		const programmerNode = (init: Omit<F2mcSettingsNodeInit, 'kind'>): F2mcSettingsNode =>
			new F2mcSettingsNode({ ...init, kind: 'programmer' }, this.extensionPath);

		const nodes = [
			programmerNode({
				label: '型号选择',
				icon: new vscode.ThemeIcon('circuit-board'),
				programmerKey: 'type',
				description: typeLabel,
				tooltip: `型号选择: ${typeLabel}`,
				command: {
					command: 'f2mc_workbench.settings.editProgrammerSetting',
					title: '选择编程器型号',
					arguments: ['type']
				}
			}),
			programmerNode({
				label: '编程器模式',
				icon: new vscode.ThemeIcon('settings-gear'),
				programmerKey: 'mode',
				description: isZezhao ? modeLabel : '在线（固定）',
				tooltip: isZezhao ? `编程器模式: ${modeLabel}` : '编程器模式: F2MC-LINK 全程由 PC 控制（在线）',
				command: isZezhao ? {
					command: 'f2mc_workbench.settings.editProgrammerSetting',
					title: '选择编程器模式',
					arguments: ['mode']
				} : undefined
			}),
			programmerNode({
				label: '目标电压',
				icon: new vscode.ThemeIcon('plug'),
				programmerKey: 'power',
				description: isZezhao ? powerLabel : '5V（固定）',
				tooltip: isZezhao ? `目标电压: ${powerLabel}` : '目标电压: F2MC-LINK 固定受控 5V（USB 供电预算 500mA；不耐 5V 与需 10V RSTX 的系列禁用）',
				command: isZezhao ? {
					command: 'f2mc_workbench.settings.editProgrammerSetting',
					title: '选择目标电压',
					arguments: ['power']
				} : undefined
			})
		];

		if (isZezhao) {
			nodes.splice(1, 0, programmerNode({
				label: '串口号', iconName: 'serialport.svg', programmerKey: 'port', description: portLabel,
				command: { command: 'f2mc_workbench.settings.editProgrammerSetting', title: '选择串口号', arguments: ['port'] }
			}));
		} else {
			nodes.push(
				programmerNode({
					label: '写安全位',
					icon: new vscode.ThemeIcon('shield'),
					programmerKey: 'secure',
					description: secureOn ? '开启' : '关闭',
					tooltip: `写安全位: ${secureOn ? '开启' : '关闭'}（校验后写 0xFFFC=0x01 并 QUIT 生效；读取/校验遇锁停止，解锁需整片擦除且程序全丢）`,
					command: {
						command: 'f2mc_workbench.settings.editProgrammerSetting',
						title: '设置写安全位',
						arguments: ['secure']
					}
				}),
				programmerNode({
					label: '复位运行',
					icon: new vscode.ThemeIcon('refresh'),
					programmerKey: 'reset',
					description: resetOn ? '开启' : '关闭',
					tooltip: `复位运行: ${resetOn ? '开启' : '关闭'}（开启：烧录后断电重上电运行用户程序；关闭：流程内保持会话，但操作结束插件仍断开并释放 USB）`,
					command: {
						command: 'f2mc_workbench.settings.editProgrammerSetting',
						title: '设置复位运行',
						arguments: ['reset']
					}
				})
			);
		}

		return nodes;
	}

	private getActiveProject(): F2mcProjectInfo | undefined {
		return this.config?.projects.find(project => project.isActive) ?? this.config?.projects[0];
	}
}
