import { Component, ElementRef, EventEmitter, Injector, Input, Output, ViewChild } from '@angular/core'
import { BaseTabComponent, ConfigService, FileDownload, FileUpload, NotificationsService, PlatformService, ThemesService } from 'tabby-core'
import { interval } from 'rxjs'
import * as nodePath from 'path'
import * as os from 'os'
import { promises as fsPromises } from 'fs'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { SFTPFileLike, SFTPSessionLike, SSHTabLike } from '../interfaces'
import { execRemoteCommand, probeInteractiveCwd, CwdProbeFlavor } from '../services/remoteProbe'
import {
    buildPackCommand, buildUnpackCommand, countFiles, M_ARCHFAIL, M_ARCHIVE, M_END, M_UNPACK_FAIL, M_UNPACK_OK,
    PACK_MIN_FILES, resolvePackTargets, sectionBetween, TEMP_ARCHIVE_PREFIX, UploadEntryLike,
} from '../services/pack'
import { isLightTheme } from '../theme'
import { FOLDER_ICON_SVG } from '../icons'

const execFileAsync = promisify(execFile)

/** 文件名排序用共享 Collator（比逐次 String.localeCompare 快一个量级） */
const NAME_COLLATOR = new Intl.Collator()

/** 渐进渲染的首批行数：点击后先显示这些，随后分片追加 */
const INITIAL_RENDER_ROWS = 200
/** 每个分片追加的行数 */
const RENDER_CHUNK_ROWS = 300

/** 目录树节点（懒加载：children === null 表示尚未加载） */
interface TreeNode {
    path: string
    name: string
    expanded: boolean
    loading: boolean
    children: TreeNode[]|null
}

/** 目录树的扁平展示项（仅展开的分支；按 treeRev 缓存） */
interface FlatNode {
    node: TreeNode
    level: number
}

/** 文件行的预格式化展示字段（按 fullPath 缓存，避免每秒 change detection 重复格式化） */
interface FileDisp {
    icon: string
    type: string
    size: string
    sizeTitle: string
    time: string
    mode: string
}

/** 路径规范化：折叠 '.' / '..'，保证 '/' 开头的绝对路径 */
function normalizePath (input: string): string {
    const out: string[] = []
    for (const part of (input ?? '').split('/')) {
        if (!part || part === '.') {
            continue
        }
        if (part === '..') {
            out.pop()
        } else {
            out.push(part)
        }
    }
    return '/' + out.join('/')
}

/** 拼接目录与名称为绝对路径 */
function joinPath (dir: string, name: string): string {
    return normalizePath(`${dir}/${name}`)
}

/**
 * 文件传输面板：以 Tabby 原生分屏插入到 SSH 会话**底部**（FinalShell 底部文件面板风格）。
 * 左侧目录树（懒加载）+ 右侧文件列表（名称/类型/大小/修改时间/权限），
 * 传输基于 tabby-ssh 的 SFTP 会话与 tabby-core 的文件选择/进度 UI，不占用终端交互会话。
 */
@Component({
    selector: 'sm-file-pane',
    template: `
        <div class="fp-panel" [class.fp-light]='isLight'>
            <div class="fp-head">
                <strong class="fp-title">文件传输</strong>
                <span class="fp-host" [title]='hostLabel'>{{ hostLabel }}</span>
                <span class="fp-msg fp-muted" [class.fp-error]='error' *ngIf='error || statusText'>
                    {{ error || statusText }}
                </span>
                <span class="fp-spacer"></span>
                <button class="btn btn-sm btn-secondary" (click)='refresh()' [disabled]='busy || !sftp'>刷新</button>
                <button class="btn btn-sm btn-secondary" (click)='close.emit()' title='关闭面板'>✕</button>
            </div>

            <div class="fp-path">
                <button class="btn btn-sm btn-secondary" (click)='goUp()' [disabled]='busy || path === "/"'
                        title='上级目录'>↑</button>
                <input class="form-control form-control-sm fp-input" [(ngModel)]='pathInput'
                       (keyup.enter)='navigate(pathInput)' (blur)='pathInput = path'
                       [disabled]='busy'
                       spellcheck='false' placeholder='输入远程路径后回车跳转' [title]='path'>
                <button class="btn btn-sm btn-secondary" (click)='followTerminalCwd()'
                        [disabled]='busy || !sftp'
                        title='跳转到终端（SSH 会话）当前使用的目录；自动跟随时也可手动触发'>终端目录</button>
            </div>

            <div class="fp-actions">
                <button class="btn btn-sm btn-primary" (click)='upload()' [disabled]='busy || !sftp'>上传文件</button>
                <button class="btn btn-sm btn-primary" (click)='uploadFolder()' [disabled]='busy || !sftp'>上传文件夹</button>
                <button class="btn btn-sm btn-primary" (click)='downloadSelected()' [disabled]='busy || !sftp || (!selected.length && !highlighted)'>下载{{ selected.length > 1 ? '（' + selected.length + '）' : '' }}</button>
                <button class="btn btn-sm btn-secondary" (click)='startCreateFolder()' [disabled]='busy || !sftp'>新建文件夹</button>
                <button class="btn btn-sm btn-secondary" (click)='deleteSelected()' [disabled]='busy || !sftp || (!selected.length && !highlighted)'>删除{{ selected.length > 1 ? '（' + selected.length + '）' : '' }}</button>
                <label class="fp-check" title='是否显示以 . 开头的隐藏文件（设置 → 服务器监控 → 文件传输）'>
                    <input type='checkbox' [(ngModel)]='showHidden'> 隐藏文件
                </label>
                <span class="fp-spacer"></span>
                <span class="fp-muted fp-hint" *ngIf='selected.length' [title]='selectedTitle'>已勾选 {{ selected.length }} 项</span>
                <span class="fp-muted fp-hint" *ngIf='!selected.length && highlighted' [title]='highlighted.name'>当前：{{ highlighted.name }}</span>
            </div>

            <div class="fp-newfolder" *ngIf='creating'>
                <input #newFolderInput class="form-control form-control-sm fp-input" [(ngModel)]='newName'
                       (keyup.enter)='confirmCreateFolder()' (keyup.escape)='creating = false'
                       spellcheck='false' placeholder='新文件夹名称（回车创建，Esc 取消）'>
                <button class="btn btn-sm btn-primary" (click)='confirmCreateFolder()'>创建</button>
                <button class="btn btn-sm btn-secondary" (click)='creating = false'>取消</button>
            </div>

            <div class="fp-body" (drop)='onDrop($event)' (dragover)='$event.preventDefault()'>
                <div class="fp-tree">
                    <div class="fp-node" *ngFor='let item of visibleNodes; trackBy: trackFlat'
                         [style.paddingLeft.px]='item.level * 14 + 4'
                         [class.fp-active]='item.node.path === path'
                         (click)='onNodeClick(item.node)'>
                        <span class="fp-arrow" [class.fp-arrow-open]='item.node.expanded'>{{ item.node.loading ? '…' : '▸' }}</span>
                        <span class="fp-node-name" [title]='item.node.path'>{{ item.node.name }}</span>
                    </div>
                </div>
                <div class="fp-list">
                    <table class="fp-table">
                        <thead>
                            <tr>
                                <th class="fp-c-check" title='全选/清空当前目录可见文件'><input type='checkbox' class='fp-box'
                                    [checked]='allSelected' (change)='toggleAll($event)'></th>
                                <th class="fp-c-name" (click)='setSort("name")'>文件名{{ sortMark("name") }}</th>
                                <th class="fp-c-type">类型</th>
                                <th class="fp-c-size" (click)='setSort("size")'>大小{{ sortMark("size") }}</th>
                                <th class="fp-c-time" (click)='setSort("modified")'>修改时间{{ sortMark("modified") }}</th>
                                <th class="fp-c-mode">权限</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr *ngFor='let f of displayedFiles; trackBy: trackFile'
                                [class.fp-active]='isSelected(f)'
                                [class.fp-current]='isCurrent(f)'
                                (click)='onRowClick(f, $event)'
                                (dblclick)='openItem(f)'>
                                <td class="fp-c-check" (click)='$event.stopPropagation()'>
                                    <input type='checkbox' class='fp-box' [checked]='isSelected(f)'
                                        (change)='onRowCheck(f, $event)'>
                                </td>
                                <td class="fp-c-name">
                                    <span class="fp-ico">{{ disp(f).icon }}</span>
                                    <span class="fp-name" [title]='f.name'>{{ f.name }}</span>
                                </td>
                                <td class="fp-c-type">{{ disp(f).type }}</td>
                                <td class="fp-c-size" [title]='disp(f).sizeTitle'>{{ disp(f).size }}</td>
                                <td class="fp-c-time">{{ disp(f).time }}</td>
                                <td class="fp-c-mode" [title]='disp(f).mode'>{{ disp(f).mode }}</td>
                            </tr>
                        </tbody>
                    </table>
                    <div class="fp-empty" *ngIf='loading'>加载中…</div>
                    <div class="fp-empty" *ngIf='!loading && !files.length'>{{ emptyText }}</div>
                </div>
            </div>

            <div class="fp-foot">
                <span class="fp-path-label" [title]='path'>{{ path }}</span>
                <span class="fp-muted">{{ visibleFiles.length }} 项<ng-container
                    *ngIf='visibleFiles.length > displayedFiles.length'>（已显示 {{ displayedFiles.length }}）</ng-container></span>
                <span class="fp-muted" *ngIf='selected.length'>勾选 {{ selected.length }} 项</span>
                <span class="fp-muted" *ngIf='!selected.length && highlighted'>当前：{{ highlighted.name }}</span>
                <span class="fp-muted fp-cwd-hint" *ngIf='cwdHint' [title]='cwdHint'>⚠ {{ cwdHint }}</span>
            </div>
        </div>
    `,
    styles: [`
        :host {
            display: flex;
            flex-direction: column;
            height: 100%;
            overflow: hidden;
            background: #232326;
            color: #eee;
        }
        :host(.fp-light) {
            background: #f2f3f5;
            color: #1e1e1e;
        }
        .fp-panel { display: flex; flex-direction: column; height: 100%; overflow: hidden; }
        .fp-head {
            display: flex; align-items: center; gap: 8px;
            padding: 6px 10px; flex: none;
            border-bottom: 1px solid rgba(127, 127, 127, .25);
            user-select: none;
        }
        .fp-title { font-size: 13px; }
        .fp-host {
            font-size: 12px; opacity: .85; max-width: 180px;
            overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        .fp-msg {
            font-size: 11px; overflow: hidden; text-overflow: ellipsis;
            white-space: nowrap; max-width: 50%;
        }
        .fp-error { color: #e57373; }
        .fp-spacer { flex: 1; }
        .fp-muted { opacity: .6; font-size: 11px; }
        .fp-path, .fp-actions, .fp-newfolder {
            display: flex; align-items: center; gap: 6px;
            padding: 6px 10px 0; flex: none;
        }
        .fp-actions { padding-top: 6px; }
        .fp-newfolder { padding-bottom: 2px; }
        .fp-input { flex: 1; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
        .fp-hint { max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .fp-check {
            display: flex; align-items: center; gap: 4px; margin: 0;
            font-size: 11px; opacity: .8; user-select: none; white-space: nowrap;
            cursor: pointer;
        }
        .fp-check input { margin: 0; }
        .fp-body {
            display: flex; flex: 1; min-height: 0;
            margin-top: 6px;
            border-top: 1px solid rgba(127, 127, 127, .25);
        }
        .fp-tree {
            width: 170px; flex: none; overflow: auto;
            padding: 4px 0; user-select: none;
            border-right: 1px solid rgba(127, 127, 127, .25);
        }
        .fp-node {
            display: flex; align-items: center; gap: 4px;
            font-size: 12px; line-height: 20px; cursor: pointer;
            white-space: nowrap; overflow: hidden;
        }
        .fp-node:hover { background: rgba(127, 127, 127, .18); }
        .fp-node.fp-active > .fp-node-name { color: #64b5f6; font-weight: 600; }
        .fp-arrow { width: 12px; flex: none; opacity: .7; transition: transform .12s; text-align: center; }
        .fp-arrow-open { transform: rotate(90deg); }
        .fp-node-name { overflow: hidden; text-overflow: ellipsis; }
        .fp-list { flex: 1; min-width: 0; overflow: auto; position: relative; }
        .fp-table { width: 100%; border-collapse: collapse; font-size: 12px; table-layout: fixed; }
        .fp-table th {
            position: sticky; top: 0; z-index: 1;
            text-align: left; font-weight: 600; opacity: .85;
            padding: 4px 8px; cursor: default; user-select: none;
            background: #2b2b2e;
            border-bottom: 1px solid rgba(127, 127, 127, .3);
        }
        .fp-table th:not(.fp-c-type):not(.fp-c-mode):not(.fp-c-check) { cursor: pointer; }
        .fp-table td {
            padding: 2px 8px; white-space: nowrap;
            overflow: hidden; text-overflow: ellipsis;
        }
        .fp-table tbody tr:hover { background: rgba(127, 127, 127, .14); }
        .fp-table tbody tr.fp-current { background: rgba(100, 181, 246, .20); }
        .fp-table tbody tr.fp-active { background: rgba(76, 175, 80, .28); }
        .fp-c-name { max-width: 0; width: 45%; }
        .fp-c-type { width: 84px; }
        .fp-c-size { width: 84px; text-align: right; font-variant-numeric: tabular-nums; }
        .fp-c-time { width: 132px; font-variant-numeric: tabular-nums; }
        .fp-c-mode { width: 104px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
        .fp-c-check { width: 28px; text-align: center; }
        .fp-table td.fp-c-check { padding: 2px 4px; }
        .fp-box {
            margin: 0; width: 14px; height: 14px; vertical-align: middle;
            accent-color: #4caf50; cursor: pointer;
        }
        .fp-cwd-hint {
            max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
            color: #ffb74d; font-weight: 600; opacity: .95;
        }
        .fp-ico { margin-right: 6px; }
        .fp-name { vertical-align: bottom; }
        .fp-empty {
            padding: 24px 12px; text-align: center;
            opacity: .6; font-size: 12px;
        }
        .fp-foot {
            display: flex; align-items: center; gap: 12px;
            padding: 4px 10px; flex: none; font-size: 11px;
            border-top: 1px solid rgba(127, 127, 127, .25);
            user-select: none;
        }
        .fp-path-label {
            flex: 1; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
            overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        /* 亮色主题：跟随 Tabby 亮/暗色切换（类挂在 .fp-panel 上，由模板 [class.fp-light] 标记） */
        .fp-panel.fp-light .fp-table th { background: #e8eaed; }
        .fp-panel.fp-light .fp-table tbody tr.fp-current { background: rgba(25, 118, 210, .14); }
        .fp-panel.fp-light .fp-table tbody tr.fp-active { background: rgba(76, 175, 80, .25); }
        .fp-panel.fp-light .fp-cwd-hint { color: #e65100; }
        .fp-panel.fp-light .fp-node.fp-active > .fp-node-name { color: #1565c0; }
        .fp-panel.fp-light .fp-error { color: #c62828; }
    `],
})
export class FilePaneComponent extends BaseTabComponent {
    /** 对应的 SSH 标签页（由 buttonProvider 通过 inputs 注入） */
    @Input() set tab (value: SSHTabLike|null) {
        this._tab = value
        this.sftp = null
        this.pathLoaded = false
        this.statusText = value ? '正在连接…' : ''
        if (value) {
            void this.ensureSftp(false)
        }
    }

    get tab (): SSHTabLike|null {
        return this._tab
    }

    @Output() close = new EventEmitter<void>()

    @ViewChild('newFolderInput') newFolderInput: ElementRef<HTMLInputElement>|null = null

    /** 是否亮色主题（跟随 Tabby 亮/暗色切换） */
    isLight = false

    sftp: SFTPSessionLike|null = null
    path = '/'
    pathInput = '/'
    files: SFTPFileLike[] = []
    /** 当前高亮行（普通单击设置；仅用于定位与双击打开，不改变勾选集合） */
    highlighted: SFTPFileLike|null = null
    /** 勾选的文件（仅由复选框 / Ctrl·⌘ 点击 / Shift 区间 / 表头全选产生） */
    selected: SFTPFileLike[] = []
    /** 勾选项 fullPath 集合（isSelected O(1) 查询） */
    private selectedPaths = new Set<string>()
    /** Shift 区间选择的锚点（最近一次单击/切换的项） */
    private selectionAnchor: string|null = null
    /** 底部跟随提示（原因动态更新：未检测到 / 多候选不一致 / 仅依赖 shell 上报） */
    cwdHint = ''
    loading = false
    busy = false
    error = ''
    statusText = ''
    creating = false
    newName = ''
    sortKey: 'name'|'size'|'modified' = 'name'
    sortAsc = true

    root: TreeNode = { path: '/', name: '/', expanded: false, loading: false, children: null }

    private _tab: SSHTabLike|null = null
    private connecting = false
    private pathLoaded = false
    private navSeq = 0
    /** 终端最近一次检测到的工作目录：仅在其变化时跟随，不干扰面板内手动浏览 */
    private lastCwd: string|null = null
    private cwdProbeAt = 0
    private cwdProbing = false
    /** 连续未检测到终端目录的次数（用于提示 cd 跟随未生效） */
    private cwdProbeMisses = 0
    /** 实时 /proc 探测已成功过：此后以探测值为权威，避免被可能过期的 shell 上报值带偏 */
    private probeAuthoritative = false
    /** 探测方案：linux 直读 proc；darwin（无 /proc 的 macOS/FreeBSD）用 ps+lsof；null=先试 linux */
    private probeFlavor: CwdProbeFlavor|null = null
    /** 实际执行过的实时探测次数（用于“探测未命中”提示） */
    private probeTries = 0
    /** 最近一次探测发现多个交互 shell 且目录不一致（连接复用），无法确定本标签目录 */
    private probeAmbiguous = false

    /* 列表/目录树展示缓存：避免每秒 change detection 全量重算（大目录卡顿的主因） */
    private visibleCache: SFTPFileLike[]|null = null
    private sortedCache: SFTPFileLike[]|null = null
    private dispCache = new Map<string, FileDisp>()
    private treeRev = 0
    private visibleNodesCache: FlatNode[] = []
    private visibleNodesRev = -1
    /** 渐进渲染：先渲染首批行立即显示，再分片追加（大目录一次性建 DOM 会冻结界面） */
    private renderLimit = INITIAL_RENDER_ROWS
    private displayedCache: SFTPFileLike[]|null = null
    private renderPumpRunning = false

    constructor (
        injector: Injector,
        public platform: PlatformService,
        public config: ConfigService,
        private notifications: NotificationsService,
        private themes: ThemesService,
    ) {
        super(injector)
        this.setTitle('文件传输')
        this.icon = FOLDER_ICON_SVG
        const updateTheme = (): void => { this.isLight = isLightTheme(this.themes) }
        updateTheme()
        this.subscribeUntilDestroyed(this.themes.themeChanged$, updateTheme)
        // 与 SSH 终端保持同路径：每秒检测一次终端 cwd，仅在其变化时跳转（cd 后自动切换）
        this.subscribeUntilDestroyed(interval(1000), () => void this.syncTerminalCwd())
        // SFTP 未就绪（连接中 / 断开重连）时每 2 秒静默重试，就绪后自动加载目录
        this.subscribeUntilDestroyed(interval(2000), () => {
            if (this._tab && !this.sftp && !this.connecting && !this.busy) {
                void this.ensureSftp(true)
            }
        })
    }

    get hostLabel (): string {
        const o = this._tab?.profile?.options
        if (!o?.host) {
            return ''
        }
        return `${o.user ? o.user + '@' : ''}${o.host}:${o.port ?? 22}`
    }

    get emptyText (): string {
        if (!this._tab) {
            return '未绑定 SSH 会话'
        }
        if (!this.sftp) {
            return this.statusText || '等待 SSH 会话就绪…'
        }
        return '空目录'
    }

    /* ---------- SFTP 就绪与初始路径 ---------- */

    /** 打开 SFTP 会话并加载初始目录（幂等；quiet 用于定时重试不弹错误通知） */
    private async ensureSftp (quiet: boolean): Promise<void> {
        if (this.connecting || this.sftp) {
            return
        }
        const session = this._tab?.sshSession
        if (!session?.open || !session.openSFTP) {
            this.statusText = '等待 SSH 会话就绪…'
            return
        }
        this.connecting = true
        try {
            const sftp = await session.openSFTP()
            this.sftp = sftp
            this.subscribeUntilDestroyed(sftp.closed$, () => {
                if (this.sftp === sftp) {
                    this.sftp = null
                    this.statusText = '连接已断开，正在重连…'
                }
            })
            this.statusText = ''
            this.error = ''
            if (!this.pathLoaded) {
                const initial = await this.detectInitialPath()
                const ok = await this.navigate(initial)
                this.pathLoaded = ok
            } else {
                // 断开重连：回到原路径重新拉取
                await this.navigate(this.path)
            }
            if (this.root.children === null) {
                void this.loadChildren(this.root)
            }
            this.root.expanded = true
        } catch (err) {
            if (quiet) {
                this.statusText = '等待 SSH 会话就绪…'
            } else {
                this.fail('打开 SFTP 失败', err)
            }
        } finally {
            this.connecting = false
        }
    }

    /** 初始路径：shell 集成上报的 cwd → 交互 shell cwd 探测 → exec pwd → '/' */
    private async detectInitialPath (): Promise<string> {
        const detected = await this.detectCwd(this._tab, true)
        if (detected) {
            return detected
        }
        const session = this._tab?.sshSession
        if (session?.open) {
            try {
                const out = await execRemoteCommand(session, 'pwd -P', 6000)
                const line = out.trim().split('\n').pop() ?? ''
                if (line.startsWith('/')) {
                    return line
                }
            } catch { /* exec 不可用时回退根目录 */ }
        }
        return '/'
    }

    /**
     * 终端当前工作目录。实时 /proc 探测优先（读到的是此刻的真实目录）；shell 集成上报仅作后备——
     * PS1 在赋值时展开 $(pwd) 之类的配置会让上报值停在初始目录，若置于优先会永远不跟随。
     * 探测成功过一次即为权威：节流/失败期间不回退到可能过期的上报值。
     * 连接复用（reuseSession）下同样探测：多个交互 shell 时先比对 cwd 一致性，
     * 一致才采用（单标签/同目录场景正常跟随），不一致才放弃并提示，避免跟错到其他标签页。
     */
    private async detectCwd (tab: SSHTabLike|null, allowProbe: boolean, force = false): Promise<string|null> {
        if (!tab) {
            return null
        }
        if (allowProbe && tab.sshSession?.open) {
            const probed = await this.runCwdProbe(tab, force)
            if (probed) {
                this.probeAuthoritative = true
                return probed
            }
            if (this.probeAuthoritative) {
                return null // 探测为权威：节流/失败期间不回退到可能过期的上报值
            }
        }
        try {
            const reported = await tab.session?.getWorkingDirectory?.()
            if (reported?.startsWith('/')) {
                return reported
            }
        } catch { /* 无 shell 集成时返回 null */ }
        return null
    }

    /** 实时探测：800ms 节流（跟随提速）+ 防重入；force 用于手动触发按钮；节流/重入返回 undefined */
    private async runCwdProbe (tab: SSHTabLike, force = false): Promise<string|null|undefined> {
        if (!tab.sshSession?.open) {
            return undefined
        }
        const now = Date.now()
        if (!force && (this.cwdProbing || now - this.cwdProbeAt < 800)) {
            return undefined
        }
        this.cwdProbing = true
        this.cwdProbeAt = now
        this.probeTries++
        const flavor = this.probeFlavor ?? 'linux'
        try {
            let result = await probeInteractiveCwd(tab.sshSession, flavor)
            if (result.noProc) {
                // 无 /proc（macOS/FreeBSD 等）：切换到 ps+lsof 方案并当场重试一次
                this.probeFlavor = 'darwin'
                result = await probeInteractiveCwd(tab.sshSession, 'darwin')
            } else {
                this.probeFlavor = flavor
            }
            this.probeAmbiguous = result.ambiguous
            return result.cwd
        } catch {
            return null
        } finally {
            this.cwdProbing = false
        }
    }

    /** 跟随终端当前工作目录：终端 cd 后自动切换；cwd 未变时不动作（面板内手动浏览不受影响） */
    private async syncTerminalCwd (): Promise<void> {
        const tab = this._tab
        if (!tab?.sshSession?.open || !this.sftp || this.busy || this.connecting || this.loading || !this.pathLoaded) {
            return
        }
        const cwd = await this.detectCwd(tab, true)
        if (!cwd) {
            if (++this.cwdProbeMisses >= 10) {
                // 连续探测不到：给出提示（不打断操作、不弹通知）
                this.cwdHint = this.buildCwdHint()
            }
            return
        }
        this.cwdProbeMisses = 0
        // 跟随状态提示：多候选目录不一致 > 实时探测长期未命中（仅靠 shell 上报）
        if (this.probeAmbiguous) {
            this.cwdHint = '多个交互 shell 目录不一致（连接复用），跟随暂停：关闭“复用会话”可恢复'
        } else {
            this.cwdHint = (this.probeTries >= 15 && !this.probeAuthoritative)
                ? '实时探测未命中，cd 跟随依赖 shell 上报（不更新时见 Tabby Wiki 工作目录上报）'
                : ''
        }
        if (cwd === this.lastCwd) {
            return
        }
        this.lastCwd = cwd
        if (cwd !== this.path) {
            await this.navigate(cwd)
        }
    }

    /** 目录跟随失效时的提示文案（附带最可能的原因） */
    private buildCwdHint (): string {
        if (this.probeAmbiguous) {
            return '无法确定本标签的终端目录（连接复用下有多个交互 shell）：关闭“复用会话”可启用 cd 跟随'
        }
        return '未检测到终端目录，cd 自动跟随未生效（可配置 shell 工作目录上报，Tabby Wiki）'
    }

    /* ---------- 目录浏览 ---------- */

    /** 跳转到指定目录；返回是否成功 */
    async navigate (input: string): Promise<boolean> {
        const raw = (input ?? '').trim()
        if (!raw) {
            this.pathInput = this.path
            return false
        }
        if (!this.sftp) {
            await this.ensureSftp(false)
            if (!this.sftp) {
                return false
            }
        }
        const target = normalizePath(raw)
        const seq = ++this.navSeq
        this.loading = true
        this.error = ''
        try {
            const sftp = this.sftp
            // 只补读“尚未加载”的层级：已加载的祖先直接复用，常规进入/返回上级只需 1 次 readdir
            // （SFTP 服务端逐个处理请求，若每次重读全部祖先，深路径反而更慢）
            const parts = target.split('/').filter(Boolean)
            const chain: string[] = ['/']
            let cur = ''
            for (let i = 0; i < parts.length - 1; i++) {
                cur += '/' + parts[i]
                chain.push(cur)
            }
            const missing = target === '/' ? [] : chain.filter(p => {
                const node = p === '/' ? this.root : this.findNode(p)
                return !node || node.children === null
            })
            const results = new Map<string, SFTPFileLike[]|null>()
            const targetRead = sftp.readdir(target)
            const [entries] = await Promise.all([
                targetRead,
                Promise.all(missing.map(async p => {
                    try {
                        results.set(p, await sftp.readdir(p))
                    } catch {
                        results.set(p, null) // 某层无权限等：链条到此为止，不影响目标目录
                    }
                })),
            ])
            if (seq !== this.navSeq) {
                return false // 已有更新的跳转在途，放弃本次结果
            }
            this.path = target
            this.pathInput = target
            this.files = entries
            this.invalidateList()
            this.clearSelection()
            this.applyTreeChain(chain, results, target, entries)
            return true
        } catch (err) {
            if (seq === this.navSeq) {
                this.fail(`无法访问 ${target}`, err, false)
            }
            return false
        } finally {
            if (seq === this.navSeq) {
                this.loading = false
            }
        }
    }

    goUp (): void {
        if (this.path === '/') {
            return
        }
        const parent = this.path.split('/').slice(0, -1).join('/') || '/'
        void this.navigate(parent)
    }

    /** 手动跳转到终端（SSH 会话）当前使用的目录：绕过探测节流，供自动跟随不好使时手动触发 */
    async followTerminalCwd (): Promise<void> {
        if (this.busy || !this.sftp) {
            return
        }
        const tab = this._tab
        if (!tab?.sshSession?.open) {
            this.notifications.error('无法获取终端目录', 'SSH 会话尚未就绪')
            return
        }
        this.statusText = '正在获取终端目录…'
        try {
            const cwd = await this.detectCwd(tab, true, true)
            if (!cwd) {
                const reason = this.probeAmbiguous
                    ? '连接复用下有多个交互 shell 且目录不一致，可关闭“复用会话”'
                    : '实时探测未命中；可为远程 shell 配置 Tabby 工作目录上报（详见 Tabby Wiki）'
                this.notifications.error('无法获取终端当前目录', reason)
                return
            }
            const ambiguous = this.probeAmbiguous
            if (await this.navigate(cwd)) {
                // 同步自动跟随的状态，避免下一拍重复跳转
                this.lastCwd = cwd
                this.cwdProbeMisses = 0
                this.cwdHint = ''
                if (ambiguous) {
                    this.notifications.notice('存在多个交互 shell，已使用 shell 上报的目录')
                }
            }
        } finally {
            this.statusText = ''
        }
    }

    /** 刷新当前目录：重新并行拉取目标与祖先层级（同时刷新文件列表与目录树） */
    async refresh (): Promise<void> {
        if (!this.sftp) {
            await this.ensureSftp(false)
            if (!this.sftp) {
                return
            }
        }
        await this.navigate(this.path)
    }

    openItem (item: SFTPFileLike): void {
        if (!item.isDirectory && !item.isSymlink) {
            void this.downloadItem(item)
            return
        }
        void (async () => {
            const ok = await this.navigate(item.fullPath)
            if (!ok && item.isSymlink) {
                // 符号链接指向文件时 readdir 会失败，退化为下载
                this.error = ''
                await this.downloadItem(item)
            }
        })()
    }

    /* ---------- 目录树 ---------- */

    private findNode (path: string): TreeNode|null {
        const walk = (node: TreeNode): TreeNode|null => {
            if (!node) {
                return null
            }
            if (node.path === path) {
                return node
            }
            for (const child of node.children ?? []) {
                if (!child) {
                    continue
                }
                const hit = walk(child)
                if (hit) {
                    return hit
                }
            }
            return null
        }
        return walk(this.root)
    }

    /** 懒加载某节点的子目录 */
    private async loadChildren (node: TreeNode): Promise<void> {
        if (!this.sftp || node.loading) {
            return
        }
        node.loading = true
        try {
            const entries = await this.sftp.readdir(node.path)
            node.children = entries
                .filter(e => e && e.isDirectory)
                .map(e => ({ path: e.fullPath, name: e.name, expanded: false, loading: false, children: null }))
                .sort((a, b) => NAME_COLLATOR.compare(a.name, b.name))
        } catch {
            node.children = []
        } finally {
            node.loading = false
            this.treeRev++ // 目录树结构变化，扁平视图缓存失效
        }
    }

    /** 用并行读取的结果装配目录树：祖先层级链 + 目标节点（含其子级，便于树上折叠/展开） */
    private applyTreeChain (chain: string[], results: Map<string, SFTPFileLike[]|null>, target: string, targetEntries: SFTPFileLike[]): void {
        const dirsOf = (entries: SFTPFileLike[]|null): TreeNode[] =>
            (entries ?? [])
                .filter(e => e && e.isDirectory)
                .map(e => ({ path: e.fullPath, name: e.name, expanded: false, loading: false, children: null }))
                .sort((a, b) => NAME_COLLATOR.compare(a.name, b.name))
        this.root.expanded = true
        if (target === '/') {
            this.root.children = dirsOf(targetEntries)
            this.treeRev++
            return
        }
        if (this.root.children === null) {
            this.root.children = dirsOf(results.get('/') ?? null)
        }
        let parent = this.root
        for (let i = 1; i < chain.length; i++) {
            const node = (parent.children ?? []).find(c => c && c.path === chain[i])
            if (!node) {
                break // 某层读取失败（权限等），链条到此为止
            }
            node.expanded = true
            if (node.children === null) {
                node.children = dirsOf(results.get(chain[i]) ?? null)
            }
            parent = node
        }
        const targetNode = (parent.children ?? []).find(c => c && c.path === target)
        if (targetNode) {
            targetNode.expanded = true
            targetNode.children = dirsOf(targetEntries)
        }
        this.treeRev++
    }

    onNodeClick (node: TreeNode): void {
        if (!node || this.busy) {
            return
        }
        const willExpand = !node.expanded
        node.expanded = willExpand
        this.treeRev++ // 展开状态变化，扁平视图缓存失效
        if (node.path !== this.path) {
            // 跳转时由 navigate 装入目标子级，避免与 loadChildren 重复读同一目录
            void this.navigate(node.path)
            return
        }
        if (willExpand && node.children === null) {
            void this.loadChildren(node)
        }
    }

    /** 是否显示隐藏文件（设置 → 服务器监控 → 文件传输；面板内可快捷切换） */
    get showHidden (): boolean {
        return this.config.store.serverMonitor?.showHiddenFiles !== false
    }

    set showHidden (value: boolean) {
        const s = this.config.store.serverMonitor
        if (s) {
            s.showHiddenFiles = value
            this.config.save()
        }
        this.invalidateList()
        this.treeRev++
    }

    /** 文件集合/排序/隐藏文件开关变化时失效列表缓存，并重新分片渲染 */
    private invalidateList (): void {
        this.visibleCache = null
        this.sortedCache = null
        this.dispCache.clear()
        this.renderLimit = INITIAL_RENDER_ROWS
        this.displayedCache = null
        this.scheduleRenderPump()
    }

    /** 实际交给模板渲染的行（按 renderLimit 渐进加载） */
    get displayedFiles (): SFTPFileLike[] {
        if (!this.displayedCache) {
            this.displayedCache = this.sortedFiles.slice(0, this.renderLimit)
        }
        return this.displayedCache
    }

    /** 分片追加渲染直到覆盖整个列表（每片之间让出主线程，界面保持可响应） */
    private scheduleRenderPump (): void {
        if (this.renderPumpRunning) {
            return
        }
        this.renderPumpRunning = true
        const step = (): void => {
            if (this.renderLimit >= this.sortedFiles.length) {
                this.renderPumpRunning = false
                return
            }
            this.renderLimit += RENDER_CHUNK_ROWS
            this.displayedCache = null
            setTimeout(step, 10) // 片间让出主线程，分片加载期间保持界面流畅
        }
        setTimeout(step, 10)
    }

    /** 当前勾选的文件（按“显示隐藏文件”设置过滤，列表与计数共用；变更时由 invalidateList 失效） */
    get visibleFiles (): SFTPFileLike[] {
        if (!this.visibleCache) {
            this.visibleCache = this.showHidden
                ? this.files
                : this.files.filter(f => !f?.name?.startsWith('.'))
        }
        return this.visibleCache
    }

    /** 展示的目录树扁平视图（按 treeRev 缓存；结构/展开/隐藏文件开关变更时重算） */
    get visibleNodes (): FlatNode[] {
        if (this.visibleNodesRev !== this.treeRev) {
            const out: FlatNode[] = []
            const walk = (node: TreeNode|null|undefined, level: number): void => {
                if (!node) {
                    return
                }
                out.push({ node, level })
                if (node.expanded && node.children) {
                    for (const child of node.children) {
                        if (!this.showHidden && child?.name?.startsWith('.')) {
                            continue // 隐藏目录不进树（当前目录仍可通过路径输入框进入）
                        }
                        walk(child, level + 1)
                    }
                }
            }
            walk(this.root, 0)
            this.visibleNodesCache = out
            this.visibleNodesRev = this.treeRev
        }
        return this.visibleNodesCache
    }

    trackFlat (index: number, item: FlatNode): string {
        return item?.node?.path ?? `idx:${index}`
    }

    /* ---------- 多选 ---------- */

    isSelected (file: SFTPFileLike): boolean {
        return this.selectedPaths.has(file.fullPath)
    }

    /** 是否为当前高亮行 */
    isCurrent (file: SFTPFileLike): boolean {
        return this.highlighted?.fullPath === file.fullPath
    }

    /** 批量操作的目标：有勾选时用勾选集合，否则用高亮行 */
    private actionItems (): SFTPFileLike[] {
        if (this.selected.length) {
            return [...this.selected]
        }
        return this.highlighted ? [this.highlighted] : []
    }

    /** 表头全选状态：当前目录可见文件是否全部选中 */
    get allSelected (): boolean {
        const files = this.visibleFiles
        return files.length > 0 && files.every(f => this.selectedPaths.has(f.fullPath))
    }

    /** 选中项名称列表（悬浮提示用） */
    get selectedTitle (): string {
        return this.selected.map(f => f.name).join('、')
    }

    private applySelection (items: SFTPFileLike[]): void {
        this.selected = items
        this.selectedPaths = new Set(items.map(f => f.fullPath))
    }

    private clearSelection (): void {
        this.applySelection([])
        this.selectionAnchor = null
        this.highlighted = null
    }

    /** 单击：仅移动高亮行，不改变勾选集合（多选用复选框 / Ctrl·⌘ / Shift） */
    onRowClick (file: SFTPFileLike, event: MouseEvent): void {
        const files = this.sortedFiles
        const modifier = event.ctrlKey || event.metaKey
        if (!(event.shiftKey || modifier)) {
            this.highlighted = file
            this.selectionAnchor = file.fullPath
            return
        }
        // 多选语义：维护勾选集合，同时同步高亮行
        this.highlighted = file
        if (event.shiftKey && this.selectionAnchor) {
            const a = files.findIndex(x => x.fullPath === this.selectionAnchor)
            const b = files.findIndex(x => x.fullPath === file.fullPath)
            if (a >= 0 && b >= 0) {
                const range = files.slice(Math.min(a, b), Math.max(a, b) + 1)
                this.applySelection(modifier ? this.mergeSelection(range) : range)
                return
            }
        }
        if (modifier) {
            if (this.isSelected(file)) {
                this.applySelection(this.selected.filter(x => x.fullPath !== file.fullPath))
            } else {
                this.applySelection([...this.selected, file])
            }
            this.selectionAnchor = file.fullPath
        }
    }

    /** 复选框点击：切换该项选中状态 */
    onRowCheck (file: SFTPFileLike, event: Event): void {
        const checked = (event.target as HTMLInputElement)?.checked ?? false
        if (checked) {
            if (!this.isSelected(file)) {
                this.applySelection([...this.selected, file])
            }
        } else {
            this.applySelection(this.selected.filter(x => x.fullPath !== file.fullPath))
        }
        this.selectionAnchor = file.fullPath
    }

    /** 表头复选框：全选/清空当前目录可见文件（不影响高亮行） */
    toggleAll (event: Event): void {
        const checked = (event.target as HTMLInputElement)?.checked ?? false
        if (checked) {
            this.applySelection([...this.visibleFiles])
            this.selectionAnchor = this.visibleFiles[0]?.fullPath ?? null
        } else {
            this.applySelection([])
            this.selectionAnchor = null
        }
    }

    /** 把区间选择并入已有选中项（Ctrl+Shift） */
    private mergeSelection (range: SFTPFileLike[]): SFTPFileLike[] {
        const seen = new Set(this.selected.map(f => f.fullPath))
        const out = [...this.selected]
        for (const f of range) {
            if (!seen.has(f.fullPath)) {
                seen.add(f.fullPath)
                out.push(f)
            }
        }
        return out
    }

    /* ---------- 传输 ---------- */

    async upload (): Promise<void> {
        if (this.busy || !this.sftp) {
            return
        }
        let transfers: FileUpload[] = []
        try {
            transfers = await this.platform.startUpload({ multiple: true })
        } catch (err) {
            this.fail('选择上传文件失败', err)
            return
        }
        await this.uploadEntries(transfers as unknown as UploadEntryLike[])
    }

    async uploadFolder (): Promise<void> {
        if (this.busy || !this.sftp) {
            return
        }
        try {
            const root = await this.platform.startUploadDirectory()
            await this.uploadEntries(root.getChildrens() as unknown as UploadEntryLike[])
        } catch (err) {
            this.fail('选择上传文件夹失败', err)
        }
    }

    /** 拖放上传（放入列表/树区域即上传到当前目录） */
    async onDrop (event: DragEvent): Promise<void> {
        event.preventDefault()
        if (this.busy || !this.sftp) {
            return
        }
        try {
            const root = await this.platform.startUploadFromDragEvent(event, true)
            await this.uploadEntries(root.getChildrens() as unknown as UploadEntryLike[])
        } catch (err) {
            this.fail('上传失败', err)
        }
    }

    private async uploadEntries (entries: UploadEntryLike[]): Promise<void> {
        if (!this.sftp || !entries.length) {
            return
        }
        const destDir = this.path // 传输期间固定目标目录，避免中途跳转导致写入位置漂移
        this.busy = true
        this.error = ''
        try {
            // 文件量大时整体打包传输（本地打包 → 单文件上传 → 远端解压），不可用时回退逐项上传
            const packed = await this.tryPackUpload(entries, destDir)
            if (packed !== 'done') {
                for (const entry of entries) {
                    await this.uploadEntry(entry, destDir)
                }
                this.notifications.notice(`上传完成：${entries.length} 项`)
            }
            await this.refresh()
        } catch (err) {
            this.fail('上传失败', err)
        } finally {
            this.busy = false
            this.statusText = ''
        }
    }

    /**
     * 打包上传：本地把集合打成单个 tar.gz → 单文件上传 → 远端解压。
     * 大量小文件（如前端构建产物）一次传输即可，速度快且内容整体一致。
     * 本地不具备打包条件（无 tar / 无法定位本机路径 / 数量少）时返回 'failed' 逐项上传；
     * 上传与远端解压阶段的失败向上抛（网络类错误不回退）。
     */
    private async tryPackUpload (entries: UploadEntryLike[], destDir: string): Promise<'done'|'failed'> {
        const total = countFiles(entries)
        if (!entries.length || total < PACK_MIN_FILES) {
            return 'failed' // 数量少时逐项上传开销更低
        }
        const targets = resolvePackTargets(entries)
        if (!targets?.length) {
            console.debug('[server-monitor] 无法定位本机路径，回退逐项上传')
            return 'failed'
        }
        const startUpload = (this.platform as any).startUpload
        if (typeof startUpload !== 'function' || startUpload.length < 2) {
            console.debug('[server-monitor] 当前 Tabby 不支持按路径取上传流，回退逐项上传')
            return 'failed' // 旧版 Tabby 的 startUpload 无 paths 参数（调用会弹文件选择框）
        }
        // —— 本地打包（任何问题都回退逐项）——
        const localArchive = nodePath.join(
            os.tmpdir(),
            `tabby-upload-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tar.gz`,
        )
        const args = ['-czf', localArchive]
        for (const t of targets) {
            args.push('-C', t.parent, './' + t.name)
        }
        this.statusText = `正在本地打包 ${total} 个文件…`
        try {
            await execFileAsync('tar', args)
        } catch (err) {
            console.debug('[server-monitor] 本地打包失败，回退逐项上传', err)
            return 'failed'
        }
        // —— 上传与远端解压（网络类失败向上抛，由统一入口提示）——
        const remoteArchive = joinPath(destDir, `${TEMP_ARCHIVE_PREFIX}${Date.now().toString(36)}.tar.gz`)
        try {
            this.statusText = '正在上传打包文件…'
            // startUpload 的第二参数可直接按路径取上传流（免对话框）
            const ups = await startUpload.call(this.platform, { multiple: false }, [localArchive]) as FileUpload[]
            if (!ups?.length) {
                throw new Error('无法读取本地打包文件')
            }
            try {
                await this.sftp.upload(remoteArchive, ups[0])
            } finally {
                try { ups[0].close() } catch { /* SFTP 内部已关闭时忽略 */ }
            }
            const session = this._tab?.sshSession
            if (!session?.open) {
                throw new Error('SSH 连接已断开')
            }
            this.statusText = `正在远程解压 ${total} 个文件…`
            const out = await execRemoteCommand(session, buildUnpackCommand(remoteArchive, destDir), 600000)
            if (out.includes(M_UNPACK_FAIL)) {
                const detail = sectionBetween(out, M_UNPACK_FAIL, M_END).trim()
                this.notifications.error('远程解压失败，改为逐个上传', detail || '远端 tar 解压返回错误')
                return 'failed'
            }
            if (!out.includes(M_UNPACK_OK)) {
                throw new Error('远程解压未确认完成')
            }
            this.notifications.notice(`已打包上传 ${total} 个文件`)
            this.closeEntries(entries) // 打包路径未读取本机文件，主动释放句柄
            return 'done'
        } finally {
            try { await fsPromises.unlink(localArchive) } catch { /* 已删除 */ }
            try { await this.sftp?.unlink(remoteArchive) } catch { /* 远端已由解压命令删除 */ }
        }
    }

    /** 递归关闭上传条目打开的本机文件句柄（失败忽略） */
    private closeEntries (entries: UploadEntryLike[]): void {
        for (const entry of entries) {
            if (typeof entry.getChildrens === 'function') {
                this.closeEntries(entry.getChildrens())
            } else {
                try { (entry as any).close?.() } catch { /* 已关闭或无需关闭 */ }
            }
        }
    }

    private async uploadEntry (entry: UploadEntryLike, dirPath: string): Promise<void> {
        const sftp = this.sftp
        if (!sftp) {
            throw new Error('SFTP 连接已断开')
        }
        const target = joinPath(dirPath, entry.getName())
        if (typeof entry.getChildrens === 'function') {
            try {
                await sftp.mkdir(target)
            } catch {
                // 目标已存在时忽略，继续向内上传
            }
            for (const child of entry.getChildrens()) {
                await this.uploadEntry(child, target)
            }
        } else {
            this.statusText = `正在上传 ${entry.getName()}…`
            try {
                await sftp.upload(target, entry as unknown as FileUpload)
            } finally {
                // 及时释放本机文件句柄（SFTP 内部已关闭时会抛错，忽略即可）
                try { (entry as any).close?.() } catch { /* ignore */ }
            }
        }
    }

    async downloadSelected (): Promise<void> {
        const items = this.actionItems()
        if (!items.length || this.busy || !this.sftp) {
            return
        }
        if (items.length === 1 && !items[0].isDirectory) {
            await this.downloadItem(items[0])
            return
        }
        // 多选与文件夹：远端打包后一次下载，本地自动解压；不可用时逐项回退
        const result = await this.downloadPacked(items)
        if (result !== 'failed') {
            return
        }
        this.error = ''
        this.notifications.notice('远程打包不可用，改为逐项下载')
        for (const item of items) {
            if (this.busy || !this.sftp) {
                return
            }
            if (item.isDirectory) {
                await this.downloadFolder(item)
            } else {
                await this.downloadItem(item)
            }
        }
    }

    /**
     * 打包下载：远端 tar 打包 → 目标文件夹内落单个归档 → 本地自动解压 → 删除归档。
     * @returns 'done' 已完成（含解压失败但已保留归档）；'cancelled' 用户取消了目标文件夹选择；'failed' 无法打包（回退逐项）
     */
    private async downloadPacked (items: SFTPFileLike[]): Promise<'done'|'cancelled'|'failed'> {
        const sftp = this.sftp
        const session = this._tab?.sshSession
        const platformAny = this.platform as any
        if (!sftp || !session?.open || typeof platformAny.startDownloadDirectory !== 'function') {
            return 'failed'
        }
        this.busy = true
        this.error = ''
        this.statusText = '正在远程打包…'
        let remoteArchive = ''
        const srcDir = this.path // 打包与目录标签均基于进入时的目录，避免中途跳转漂移
        try {
            if (new Set(items.map(i => i.name)).size !== items.length) {
                return 'failed' // 同名项无法打进同一个包
            }
            // 归档路径由本端生成：即使打包超时/失败，也能在 finally 中定位并清理远端临时文件
            remoteArchive = `/tmp/tabby-xfer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tar.gz`
            const out = await execRemoteCommand(
                session,
                buildPackCommand(srcDir, items.map(i => i.name), remoteArchive),
                600000,
            )
            if (out.includes(M_ARCHFAIL) || !out.includes(M_ARCHIVE)) {
                return 'failed'
            }
            const stat = await sftp.stat(remoteArchive)
            const base = srcDir.split('/').filter(Boolean).pop() ?? 'download'
            const label = items.length === 1 ? items[0].name : `${base}-${items.length}项`
            const transfer = await platformAny.startDownloadDirectory(label, stat.size)
            if (!transfer) {
                return 'cancelled' // 用户取消了目标文件夹选择
            }
            try {
                this.statusText = '正在下载打包文件…'
                const localName = '.tabby-bundle.tar.gz'
                const fileTransfer = await transfer.createFile(localName, 0o644, stat.size)
                this.registerTransfer(fileTransfer)
                await sftp.download(remoteArchive, fileTransfer)
                const basePath: string|undefined = transfer.basePath
                if (!basePath) {
                    transfer.setStatus('')
                    transfer.setCompleted(true)
                    this.notifications.notice('已下载打包文件（当前版本无法自动解压）')
                    return 'done'
                }
                const localArchive = nodePath.join(basePath, localName)
                this.statusText = '正在本地解压…'
                transfer.setStatus('正在本地解压…')
                try {
                    await execFileAsync('tar', ['-xzf', localArchive, '-C', basePath])
                    await fsPromises.unlink(localArchive)
                } catch (err) {
                    // 解压失败：把打包文件挪到目标文件夹旁边，便于手动处理
                    const keepName = label.endsWith('.tar.gz') ? label : `${label}.tar.gz`
                    const keepPath = nodePath.join(nodePath.dirname(basePath), keepName)
                    try { await fsPromises.rename(localArchive, keepPath) } catch { /* 保留原位置 */ }
                    this.notifications.error(
                        '下载完成但本地解压失败',
                        `${err?.message ?? err}；打包文件已保留在 ${keepPath}`,
                    )
                    transfer.setStatus('')
                    transfer.setCompleted(true)
                    return 'done'
                }
                transfer.setStatus('')
                transfer.setCompleted(true)
                this.notifications.notice(`已下载并解压 ${items.length} 项到 ${basePath}`)
                return 'done'
            } finally {
                try { transfer.close() } catch { /* 忽略重复关闭 */ }
            }
        } catch (err) {
            console.debug('[server-monitor] 打包下载失败，回退逐项下载', err)
            return 'failed'
        } finally {
            if (remoteArchive) {
                try { await sftp.unlink(remoteArchive) } catch { /* 已删除或不可访问 */ }
            }
            this.busy = false
            this.statusText = ''
        }
    }

    /** 把内部文件传输注册到 Tabby 传输菜单（显示真实速度与进度；版本不支持时静默跳过） */
    private registerTransfer (transfer: any): void {
        const register = (this.platform as any)._registerFileTransfer
        if (typeof register === 'function') {
            try { register.call(this.platform, transfer) } catch { /* 忽略 */ }
        }
    }

    private async downloadItem (item: SFTPFileLike): Promise<void> {
        if (this.busy || !this.sftp) {
            return
        }
        // 先占位：保存对话框期间不允许并发下载，避免多次点击交错写同一目标
        this.busy = true
        this.error = ''
        this.statusText = `正在下载 ${item.name}…`
        try {
            let transfer: FileDownload|null = null
            try {
                transfer = await this.platform.startDownload(item.name, item.mode, item.size)
            } catch (err) {
                this.fail('创建下载任务失败', err)
                return
            }
            if (!transfer) {
                return // 用户取消了保存对话框
            }
            // SFTPSession.download 成功后关闭 transfer，失败时自动 setStatus/cancel
            await this.sftp.download(item.fullPath, transfer)
        } catch (err) {
            this.fail('下载失败', err)
        } finally {
            this.busy = false
            this.statusText = ''
        }
    }

    private async downloadFolder (item: SFTPFileLike): Promise<void> {
        if (this.busy || !this.sftp) {
            return
        }
        const platformAny = this.platform as any
        if (typeof platformAny.startDownloadDirectory !== 'function') {
            this.notifications.error('当前 Tabby 版本不支持文件夹下载', '请升级 Tabby，或改为逐个下载文件')
            return
        }
        // 先占位：目录选择对话框期间不允许并发下载
        this.busy = true
        this.error = ''
        let transfer: any = null
        try {
            transfer = await platformAny.startDownloadDirectory(item.name, 0)
        } catch (err) {
            this.fail('创建下载任务失败', err)
            this.busy = false
            return
        }
        if (!transfer) {
            this.busy = false
            return // 用户取消了目录选择对话框
        }
        this.statusText = `正在下载文件夹 ${item.name}…`
        try {
            await this.downloadDirRecursive(item.fullPath, '', transfer)
            transfer.setStatus('')
            transfer.setCompleted(true)
            this.notifications.notice(`已下载文件夹 ${item.name}`)
        } catch (err) {
            transfer.cancel()
            this.fail('下载失败', err)
        } finally {
            transfer.close()
            this.busy = false
            this.statusText = ''
        }
    }

    private async downloadDirRecursive (dirPath: string, rel: string, transfer: any): Promise<void> {
        const sftp = this.sftp
        if (!sftp) {
            throw new Error('SFTP 连接已断开')
        }
        const entries = await sftp.readdir(dirPath)
        for (const e of entries) {
            if (transfer.isCancelled()) {
                throw new Error('下载已取消')
            }
            const childRel = rel ? `${rel}/${e.name}` : e.name
            transfer.setStatus(childRel)
            if (e.isDirectory) {
                await transfer.createDirectory(childRel)
                await this.downloadDirRecursive(e.fullPath, childRel, transfer)
            } else {
                const fileTransfer = await transfer.createFile(childRel, e.mode, e.size)
                await sftp.download(e.fullPath, fileTransfer)
            }
        }
    }

    /* ---------- 新建 / 删除 ---------- */

    startCreateFolder (): void {
        if (this.busy || !this.sftp) {
            return
        }
        this.creating = true
        this.newName = ''
        setTimeout(() => this.newFolderInput?.nativeElement.focus())
    }

    async confirmCreateFolder (): Promise<void> {
        const name = this.newName.trim()
        if (!name) {
            return
        }
        if (name.includes('/')) {
            this.notifications.error('文件夹名称不能包含 /')
            return
        }
        if (this.busy || !this.sftp) {
            return
        }
        this.busy = true
        try {
            await this.sftp.mkdir(joinPath(this.path, name))
            this.creating = false
            this.notifications.notice(`已创建文件夹 ${name}`)
            await this.refresh()
        } catch (err) {
            this.fail('新建文件夹失败', err)
        } finally {
            this.busy = false
        }
    }

    async deleteSelected (): Promise<void> {
        const items = this.actionItems()
        if (!items.length || this.busy || !this.sftp) {
            return
        }
        const names = items.map(i => i.name)
        const hasDir = items.some(i => i.isDirectory)
        const result = await this.platform.showMessageBox({
            type: 'warning',
            message: items.length === 1
                ? `确定删除「${names[0]}」吗？`
                : `确定删除选中的 ${items.length} 项吗？`,
            detail: items.length === 1
                ? (hasDir ? '文件夹及其内容将被递归删除，不可恢复' : '文件删除后不可恢复')
                : names.slice(0, 8).join('、')
                    + (names.length > 8 ? ` 等 ${names.length} 项` : '')
                    + (hasDir ? '（含文件夹，将被递归删除）' : ''),
            buttons: ['删除', '取消'],
            defaultId: 1,
            cancelId: 1,
        })
        if (result.response !== 0) {
            return
        }
        this.busy = true
        this.error = ''
        this.statusText = items.length === 1 ? `正在删除 ${names[0]}…` : `正在删除 ${items.length} 项…`
        try {
            for (const item of items) {
                if (item.isDirectory) {
                    await this.removeRecursive(item.fullPath)
                } else {
                    await this.sftp.unlink(item.fullPath)
                }
            }
            this.clearSelection()
            this.notifications.notice(items.length === 1 ? `已删除 ${names[0]}` : `已删除 ${items.length} 项`)
            await this.refresh()
        } catch (err) {
            this.fail('删除失败', err)
        } finally {
            this.busy = false
            this.statusText = ''
        }
    }

    /** SFTP 递归删除（先删子项再删目录，全程不经过 shell） */
    private async removeRecursive (path: string): Promise<void> {
        const sftp = this.sftp
        if (!sftp) {
            throw new Error('SFTP 连接已断开')
        }
        const entries = await sftp.readdir(path)
        for (const e of entries) {
            if (e.isDirectory) {
                await this.removeRecursive(e.fullPath)
            } else {
                await sftp.unlink(e.fullPath)
            }
        }
        await sftp.rmdir(path)
    }

    /* ---------- 展示辅助 ---------- */

    setSort (key: 'name'|'size'|'modified'): void {
        if (this.sortKey === key) {
            this.sortAsc = !this.sortAsc
        } else {
            this.sortKey = key
            this.sortAsc = true
        }
        this.invalidateList()
    }

    sortMark (key: 'name'|'size'|'modified'): string {
        if (this.sortKey !== key) {
            return ''
        }
        return this.sortAsc ? ' ↑' : ' ↓'
    }

    /** 目录恒在前，其余按当前排序键排列（已按“显示隐藏文件”过滤；按需计算并缓存） */
    get sortedFiles (): SFTPFileLike[] {
        if (!this.sortedCache) {
            const files = this.visibleFiles
            const cmp = (a: SFTPFileLike, b: SFTPFileLike): number => {
                let d = 0
                if (this.sortKey === 'size') {
                    d = a.size - b.size
                } else if (this.sortKey === 'modified') {
                    d = a.modified.getTime() - b.modified.getTime()
                } else {
                    d = NAME_COLLATOR.compare(a.name, b.name)
                }
                return this.sortAsc ? d : -d
            }
            const dirs = files.filter(f => f.isDirectory).sort(cmp)
            const rest = files.filter(f => !f.isDirectory).sort(cmp)
            this.sortedCache = [...dirs, ...rest]
        }
        return this.sortedCache
    }

    trackFile (index: number, file: SFTPFileLike): string {
        return file.fullPath
    }

    iconOf (file: SFTPFileLike): string {
        if (file.isDirectory) {
            return '📁'
        }
        if (file.isSymlink) {
            return '🔗'
        }
        return '📄'
    }

    typeOf (file: SFTPFileLike): string {
        if (file.isDirectory) {
            return '文件夹'
        }
        if (file.isSymlink) {
            return '符号链接'
        }
        const m = /\.([^.]+)$/.exec(file.name)
        return m ? m[1].toUpperCase() : '文件'
    }

    fmtBytes (bytes: number|null|undefined): string {
        if (bytes === null || bytes === undefined) {
            return '-'
        }
        const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
        let value = bytes
        let unit = 0
        while (value >= 1024 && unit < units.length - 1) {
            value /= 1024
            unit++
        }
        return `${value.toFixed(value >= 100 || unit === 0 ? 0 : 1)}${units[unit]}`
    }

    fmtTime (value: Date): string {
        const d = value instanceof Date ? value : new Date(value)
        if (isNaN(d.getTime())) {
            return '-'
        }
        const p = (n: number): string => String(n).padStart(2, '0')
        return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    }

    /** 行展示字段（缓存命中则直接返回，大目录下消除每秒全量格式化的卡顿） */
    private disp (f: SFTPFileLike): FileDisp {
        let d = this.dispCache.get(f.fullPath)
        if (!d) {
            d = {
                icon: this.iconOf(f),
                type: this.typeOf(f),
                size: f.isDirectory ? '' : this.fmtBytes(f.size),
                sizeTitle: f.isDirectory ? '' : `${f.size} bytes`,
                time: this.fmtTime(f.modified),
                mode: this.modeString(f.mode),
            }
            this.dispCache.set(f.fullPath, d)
        }
        return d
    }

    /** POSIX 权限位 → rwx 串（含 setuid/setgid/sticky 与类型位） */
    modeString (mode: number): string {
        const bits = ['---', '--x', '-w-', '-wx', 'r--', 'r-x', 'rw-', 'rwx']
        const type = mode & 0o170000
        let out = type === 0o040000 ? 'd' : type === 0o120000 ? 'l' : '-'
        for (let shift = 6; shift >= 0; shift -= 3) {
            out += bits[(mode >> shift) & 7]
        }
        const special = (index: number, ch: string, execBit: number): void => {
            out = out.slice(0, index) + (mode & execBit ? ch : ch.toUpperCase()) + out.slice(index + 1)
        }
        if (mode & 0o4000) {
            special(3, 's', 0o100)
        }
        if (mode & 0o2000) {
            special(6, 's', 0o010)
        }
        if (mode & 0o1000) {
            special(9, 't', 0o001)
        }
        return out
    }

    private fail (what: string, err: any, notify = true): void {
        const message = err?.message ? String(err.message) : String(err)
        this.error = `${what}: ${message}`
        if (notify) {
            this.notifications.error(`${what}失败`, message)
        }
    }
}
