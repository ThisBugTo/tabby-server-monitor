import { Subscription } from 'rxjs'
import { ProbeExtra, ProcInfo, ServerStats, SSHTabSession } from '../interfaces'
import {
    cpuPercentBetween, parseCpuStatLine, parseDf, parseMeminfo, memFromMeminfo,
    swapFromMeminfo, parseMacTopCpuLine, parseMacMem, parseMacSwap, parseMacLoadavg, parseMacUptime,
    isValidIp, parsePsOutput, pickDisk, summarizeDisks, topProcs,
} from './parse'

const M_OS = '#SM#OS'
const M_HOST = '#SM#HOST'
const M_CPU = '#SM#CPU'
const M_STAT1 = '#SM#STAT1'
const M_STAT2 = '#SM#STAT2'
const M_MEM = '#SM#MEM'
const M_LOAD = '#SM#LOAD'
const M_CORES = '#SM#CORES'
const M_UPTIME = '#SM#UPTIME'
const M_SWAP = '#SM#SWAP'
const M_DISK = '#SM#DISK'
const M_IP = '#SM#IP'
const M_PS = '#SM#PS'
const M_END = '#SM#END'
/** 远端无 /proc（非 Linux）标记：进程探测不可用，只能依赖 shell 工作目录上报 */
const M_NOPROC = '#SM#NOPROC'
/** 多个交互 shell 候选标记（连接复用）：后跟逗号分隔的 pid 列表 */
const M_MULTI = '#SM#MULTI:'

/**
 * 采集分三个阶段，先查到的先回填（不互相等待）：
 * 1. 快数据：无 sleep、无外网请求——磁盘/内存/负载等连接后立即展示；
 * 2. CPU 补采：本地等待采样窗口（Linux 读第二次 /proc/stat；macOS 远端 top -l 2 自带采样）；
 * 3. 低频数据：公网 IP（IPv4 优先）与进程 Top5，仅 TTL 到期时独立执行，不阻塞前两阶段。
 * 所有命令均为普通用户可执行的只读操作，无需 sudo。
 */

/** 阶段1：快速核心采集命令（跨平台，uname 分支） */
export function buildRemoteQuickCommand (): string {
    return [
        `echo '${M_OS}'`,
        'uname -s 2>/dev/null',
        `echo '${M_HOST}'`,
        'hostname 2>/dev/null',
        'case "`uname -s 2>/dev/null`" in',
        'Linux)',
        `  echo '${M_STAT1}'`,
        '  head -n 1 /proc/stat 2>/dev/null',
        `  echo '${M_MEM}'`,
        '  cat /proc/meminfo 2>/dev/null',
        `  echo '${M_LOAD}'`,
        '  cat /proc/loadavg 2>/dev/null',
        `  echo '${M_CORES}'`,
        '  nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null || true',
        `  echo '${M_UPTIME}'`,
        '  cat /proc/uptime 2>/dev/null',
        '  ;;',
        'Darwin)',
        `  echo '${M_MEM}'`,
        '  sysctl -n hw.memsize 2>/dev/null',
        '  vm_stat 2>/dev/null',
        `  echo '${M_LOAD}'`,
        '  sysctl -n vm.loadavg 2>/dev/null',
        `  echo '${M_CORES}'`,
        '  sysctl -n hw.ncpu 2>/dev/null',
        `  echo '${M_UPTIME}'`,
        '  sysctl -n kern.boottime 2>/dev/null',
        `  echo '${M_SWAP}'`,
        '  sysctl -n vm.swapusage 2>/dev/null',
        '  ;;',
        '*)',
        `  echo '${M_END}'`,
        '  exit 0',
        '  ;;',
        'esac',
        `echo '${M_DISK}'`,
        `df -kP 2>/dev/null | head -n 100`,
        // 空的 IP/PS 段标记：保持解析分段完整（实际采集在独立的低频阶段执行）
        `echo '${M_IP}'`,
        `true`,
        `echo '${M_PS}'`,
        `true`,
        `echo '${M_END}'`,
    ].join('\n')
}

/** 阶段2：CPU 补采命令（按快阶段识别的 OS 分支） */
export function buildRemoteCpuCommand (os: string, sampleSeconds: number): string {
    const sample = Math.max(1, Math.min(10, Math.round(sampleSeconds)))
    if (/darwin/i.test(os)) {
        return [
            `echo '${M_CPU}'`,
            `top -l 2 -n 0 -s ${sample} 2>/dev/null | grep '^CPU usage' | tail -n 1`,
            `echo '${M_END}'`,
        ].join('\n')
    }
    return [
        `echo '${M_STAT2}'`,
        'head -n 1 /proc/stat 2>/dev/null',
        `echo '${M_END}'`,
    ].join('\n')
}

/** 阶段3：低频数据命令（公网 IP IPv4 优先 + 进程 Top5；仅 TTL 到期时携带对应开关） */
export function buildRemoteAuxCommand (opts: ProbeExtra = {}): string {
    const ipCmd = opts.wantIp
        ? `(curl -s --max-time 2 https://api4.ipify.org 2>/dev/null || curl -s --max-time 2 https://ipv4.icanhazip.com 2>/dev/null || curl -s --max-time 2 https://api.ipify.org 2>/dev/null || true)`
        : `true`
    const psCmd = opts.wantProcs
        ? `ps -Ao pid,pcpu,pmem,comm 2>/dev/null | head -n 1000 || true`
        : `true`
    return [
        `echo '${M_IP}'`,
        ipCmd,
        `echo '${M_PS}'`,
        psCmd,
        `echo '${M_END}'`,
    ].join('\n')
}

/** 交互 shell cwd 探测所用的平台方案 */
export type CwdProbeFlavor = 'linux' | 'darwin'

/** 交互 shell cwd 探测结果 */
export interface CwdProbeResult {
    /** 读到的实时工作目录；未读到为 null */
    cwd: string|null
    /** linux 方案探测到远端无 /proc：调用方应切换到 darwin（ps+lsof）方案 */
    noProc: boolean
    /** 检测到多个交互 shell 且目录不一致（连接复用），无法确定本标签的目录 */
    ambiguous: boolean
}

/**
 * 无 shell 集成（或上报值过期）时的 cwd 实时探测命令（仅 Linux）：
 * 直接读 proc 文件系统的进程 stat（不依赖 ps，兼容 busybox/Alpine），awk 内完成：
 * 1. 以 /proc/self/stat 的 ppid 定位执行命令的 shell（避免依赖 $$，fish 也能跑）；
 * 2. 向上最多 8 层定位承载本连接的 sshd 会话进程（直接父级不一定是 sshd）；
 * 3. 收集其下带 tty 的交互 shell（兼容登录 shell 的前导 "-" 命名；找不到时取祖先链
 *    经过该 sshd 的带 tty shell）。唯一候选直接 readlink（单次扫描，常规路径）；
 *    多个候选（连接复用下多标签共享同一连接）输出 MULTI 标记，由调用方读取各候选
 *    的 cwd 一致性判定：目录一致则采用，不一致才放弃，避免跟错到其他标签页。
 * 只读、不碰交互终端。
 */
export function buildInteractiveCwdCommand (): string {
    const shells = 'bash|zsh|sh|dash|ash|ksh|ksh93|mksh|busybox|fish|tcsh|csh|nu|xonsh|oil|oil-osh|pwsh|elvish'
    const body = [
        '{',
        '  s = index($0, "(")',
        '  if (s == 0) next',
        '  pid = $1 + 0',
        '  rest = substr($0, s + 1)',
        '  last = 0',
        '  for (i = length(rest); i > 0; i--) if (substr(rest, i, 1) == ")") { last = i; break }',
        '  if (last == 0) next',
        '  comm = substr(rest, 1, last - 1)',
        '  if (split(substr(rest, last + 1), f, " ") < 5) next',
        '  n++',
        '  P[n] = pid; PP[n] = f[2] + 0; TY[n] = f[5] + 0; CO[n] = comm',
        '  if (FILENAME == "/proc/self/stat") me = f[2] + 0',
        '}',
        'END {',
        '  if (me == 0 || n == 0) exit',
        '  node = 0',
        '  for (i = 1; i <= n; i++) if (P[i] == me) { node = PP[i]; break }',
        '  sshd = 0',
        '  for (h = 0; h < 8 && node > 0; h++) {',
        '    found = 0',
        '    for (i = 1; i <= n; i++) if (P[i] == node) {',
        '      found = 1',
        '      if (CO[i] ~ /^sshd/) { sshd = node } else { node = PP[i] }',
        '      break',
        '    }',
        '    if (!found || sshd > 0) break',
        '  }',
        '  if (sshd == 0) exit',
        `  shells = "^(-?)(${shells})$"`,
        '  cnt = 0; cand = ""',
        '  for (i = 1; i <= n; i++) if (PP[i] == sshd && P[i] != me && TY[i] != 0 && CO[i] ~ shells) { cnt++; cand = cand (cnt > 1 ? "," : "") P[i] }',
        '  if (cnt == 0) {',
        '    for (i = 1; i <= n; i++) {',
        '      if (P[i] == me || TY[i] == 0 || CO[i] !~ shells) continue',
        '      anc = PP[i]; ok = 0',
        '      for (h = 0; h < 4 && anc > 0; h++) {',
        '        if (anc == sshd) { ok = 1; break }',
        '        step = 0',
        '        for (j = 1; j <= n; j++) if (P[j] == anc) { anc = PP[j]; step = 1; break }',
        '        if (!step) break',
        '      }',
        '      if (ok) { cnt++; cand = cand (cnt > 1 ? "," : "") P[i] }',
        '    }',
        '  }',
    ]
    // A：唯一候选输出 pid（常规路径，单次扫描）；B：A 失败且多候选时输出 MULTI 标记（复用多标签）
    const progA = [...body, '  if (cnt == 1) print cand', '}'].join('\n')
    const progB = [...body, `  if (cnt > 1) print "${M_MULTI}" cand`, '}'].join('\n')
    const scan = '/proc/self/stat /proc/[0-9]*/stat'
    // && / || / ; / $( ) / 单引号：POSIX sh 与 fish(3.4+) 通用；/proc 缺失时只输出 NOPROC 标记
    return [
        `test -d /proc/self || echo '${M_NOPROC}'`,
        `readlink /proc/$(awk '${progA}' ${scan} 2>/dev/null)/cwd 2>/dev/null || awk '${progB}' ${scan} 2>/dev/null`,
        `echo '${M_END}'`,
    ].join(';\n')
}

/**
 * 无 /proc 环境（macOS/FreeBSD 等）的 cwd 实时探测命令：
 * 1. `ps -ww -axo pid=,ppid=,tty=,comm=,args=`（BSD 语法，ww 不截断）；
 * 2. awk 用随机标记定位执行本命令的 shell（不依赖 $$，fish 也能跑），comm 兼容全路径
 *    与登录 shell 前导 "-"（如 /bin/zsh、-zsh）；
 * 3. 同样向上定位 sshd（兼容 /usr/sbin/sshd 全路径）、收集带 tty 的交互 shell；
 * 4. 唯一候选经 xargs+lsof 读 cwd（单次命令完成）；多候选输出 MULTI 标记由调用方比对。
 * 只读；需要本机 lsof（macOS/FreeBSD 自带）。
 */
export function buildDarwinCwdCommand (mark: string): string {
    const shells = '(^|/)(-?)(bash|zsh|sh|dash|ash|ksh|ksh93|mksh|busybox|fish|tcsh|csh|nu|xonsh|oil|oil-osh|pwsh|elvish)$'
    const body = [
        '{',
        '  pid = $1 + 0; ppid = $2 + 0; tty = $3; comm = $4',
        '  n++; P[n] = pid; PP[n] = ppid; TY[n] = tty; CO[n] = comm',
        '  if (index($0, mark) > 0 && comm ~ shells) me = pid',
        '}',
        'END {',
        '  if (me == 0 || n == 0) exit',
        '  node = 0',
        '  for (i = 1; i <= n; i++) if (P[i] == me) { node = PP[i]; break }',
        '  sshd = 0',
        '  for (h = 0; h < 8 && node > 0; h++) {',
        '    found = 0',
        '    for (i = 1; i <= n; i++) if (P[i] == node) {',
        '      found = 1',
        '      if (CO[i] ~ /(^|\\/)sshd/) { sshd = node } else { node = PP[i] }',
        '      break',
        '    }',
        '    if (!found || sshd > 0) break',
        '  }',
        '  if (sshd == 0) exit',
        '  cnt = 0; cand = ""',
        '  for (i = 1; i <= n; i++) if (PP[i] == sshd && P[i] != me && TY[i] != "??" && TY[i] != "?" && TY[i] != "" && CO[i] ~ shells) { cnt++; cand = cand (cnt > 1 ? "," : "") P[i] }',
        '  if (cnt == 0) {',
        '    for (i = 1; i <= n; i++) {',
        '      if (P[i] == me || TY[i] == "??" || TY[i] == "?" || TY[i] == "" || CO[i] !~ shells) continue',
        '      anc = PP[i]; ok = 0',
        '      for (h = 0; h < 4 && anc > 0; h++) {',
        '        if (anc == sshd) { ok = 1; break }',
        '        step = 0',
        '        for (j = 1; j <= n; j++) if (P[j] == anc) { anc = PP[j]; step = 1; break }',
        '        if (!step) break',
        '      }',
        '      if (ok) { cnt++; cand = cand (cnt > 1 ? "," : "") P[i] }',
        '    }',
        '  }',
    ]
    const progA = [...body, '  if (cnt == 1) print cand', '}'].join('\n')
    const progB = [...body, `  if (cnt > 1) print "${M_MULTI}" cand`, '}'].join('\n')
    const psScan = `ps -ww -axo pid=,ppid=,tty=,comm=,args= 2>/dev/null`
    // 单次命令完成“找 shell → 上溯 sshd → 唯一候选读 cwd”；无 $( )/赋值/循环，fish 也能执行
    return [
        `${psScan} | awk -v mark='${mark}' -v shells='${shells}' '${progA}' | xargs -I@ lsof -a -d cwd -p @ -Fn 2>/dev/null | sed -n 's/^n//p'`,
        `echo '${M_END}'`,
    ].join(';\n')
}

/** 多候选比对阶段的命令（由调用方按 flavor 构建）：逐个读候选进程的 cwd */
export function buildCwdReadCommand (ids: string[], flavor: CwdProbeFlavor): string {
    const reads = flavor === 'darwin'
        ? ids.map(id => `lsof -a -d cwd -p ${id} -Fn 2>/dev/null | sed -n 's/^n//p'`)
        : ids.map(id => `readlink /proc/${id}/cwd 2>/dev/null || true`)
    return `${reads.join('; ')}; echo '${M_END}'`
}

/**
 * 实时探测本连接交互 shell 的工作目录（无 shell 集成时的主通道）。
 * linux：直读 proc 文件系统（单次扫描）；darwin：ps+lsof（无 /proc 的 macOS/FreeBSD）。
 * 连接复用下若发现多个交互 shell：先读全部候选的 cwd，目录一致则采用（安全），
 * 不一致则返回 ambiguous:true（避免跟错到其他标签页的目录）。
 */
export async function probeInteractiveCwd (sshSession: SSHTabSession, flavor: CwdProbeFlavor): Promise<CwdProbeResult> {
    const mark = `#SM#m${Math.random().toString(36).slice(2, 10)}`
    const cmd = flavor === 'darwin' ? buildDarwinCwdCommand(mark) : buildInteractiveCwdCommand()
    const out = await execRemoteCommand(sshSession, cmd, 8000)
    if (flavor === 'linux' && out.includes(M_NOPROC)) {
        return { cwd: null, noProc: true, ambiguous: false }
    }
    const lines = out.split('\n').map(s => s.trim()).filter(Boolean)
    const direct = lines.find(s => s.startsWith('/'))
    if (direct) {
        return { cwd: direct, noProc: false, ambiguous: false }
    }
    const multi = lines.find(s => s.startsWith(M_MULTI))
    if (!multi) {
        return { cwd: null, noProc: false, ambiguous: false }
    }
    // 多个候选：逐个读 cwd，全部一致才采用（显式列出 pid，不用 shell 循环，fish 也能执行）
    const ids = multi.slice(M_MULTI.length).split(',').map(s => s.trim()).filter(s => /^\d+$/.test(s))
    if (!ids.length) {
        return { cwd: null, noProc: false, ambiguous: false }
    }
    const out2 = await execRemoteCommand(sshSession, buildCwdReadCommand(ids, flavor), 6000)
    const paths = [...new Set(out2.split('\n').map(s => s.trim()).filter(s => s.startsWith('/')))]
    if (paths.length === 1) {
        return { cwd: paths[0], noProc: false, ambiguous: false }
    }
    return { cwd: null, noProc: false, ambiguous: paths.length > 1 }
}

function withTimeout<T> (promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(message)), timeoutMs)
        promise.then(
            value => { clearTimeout(timer); resolve(value) },
            err => { clearTimeout(timer); reject(err) },
        )
    })
}

/** 通过 russh 通道执行命令并收集输出（不经过用户终端，不影响交互会话）；整条链路（含通道打开/激活）受超时约束 */
export async function execRemoteCommand (sshSession: SSHTabSession, command: string, timeoutMs = 25000): Promise<string> {
    const ssh = sshSession.ssh
    if (!ssh) {
        throw new Error('SSH 连接尚未就绪')
    }
    const openPromise = ssh.openSessionChannel()
    let ch: any = null
    try {
        const opened = await withTimeout(openPromise, timeoutMs, 'SSH 通道打开超时')
        ch = await withTimeout(ssh.activateChannel(opened), timeoutMs, 'SSH 通道激活超时')
    } catch (err) {
        // 超时后迟到的通道直接关闭，避免泄漏
        openPromise.then((c: any) => c.close().catch(() => undefined)).catch(() => undefined)
        throw err
    }
    try {
        return await new Promise<string>((resolve, reject) => {
            const chunks: Uint8Array[] = []
            const subs: Subscription[] = []
            let settled = false
            const textSoFar = (): string => Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8')
            const finish = (err?: Error): void => {
                if (settled) {
                    return
                }
                settled = true
                clearTimeout(timer)
                subs.forEach(s => s.unsubscribe())
                if (err) {
                    reject(err)
                } else {
                    resolve(textSoFar())
                }
            }
            const timer = setTimeout(() => finish(new Error('远程采集命令超时')), timeoutMs)
            subs.push(ch.data$.subscribe(d => {
                chunks.push(d)
                // 收到结束标记即完成，不依赖 eof（某些服务器不发送 eof）
                if (textSoFar().includes(M_END)) {
                    finish()
                }
            }))
            subs.push(ch.eof$.subscribe(() => finish()))
            subs.push(ch.closed$.subscribe(() => finish()))
            // 关键：把命令真正发送到远端执行
            ch.requestExec(command).catch(err => finish(err instanceof Error ? err : new Error(String(err))))
        })
    } finally {
        ch.close().catch(() => undefined)
    }
}

function section (out: string, startMark: string, endMark: string): string {
    const i = out.indexOf(startMark)
    if (i < 0) {
        return ''
    }
    const start = i + startMark.length
    const j = out.indexOf(endMark, start)
    return out.slice(start, j < 0 ? undefined : j).trim()
}

function firstLine (text: string): string {
    return (text.split('\n')[0] ?? '').trim()
}

/** 解析 Linux（/proc）采集输出 */
function parseLinuxOutput (out: string): ServerStats|null {
    const stat1 = parseCpuStatLine(section(out, M_STAT1, M_STAT2))
    const stat2 = parseCpuStatLine(section(out, M_STAT2, M_MEM))
    if (!stat1 && !section(out, M_MEM, M_LOAD)) {
        return null
    }
    const meminfo = parseMeminfo(section(out, M_MEM, M_LOAD))
    const loadParts = firstLine(section(out, M_LOAD, M_CORES)).split(/\s+/).map(Number)
    const cores = parseInt(firstLine(section(out, M_CORES, M_UPTIME)), 10)
    const uptime = parseFloat(firstLine(section(out, M_UPTIME, M_DISK)))
    const cpuPercent = cpuPercentBetween(stat1, stat2)
    return {
        hostname: firstLine(section(out, M_HOST, M_CPU)) || firstLine(section(out, M_HOST, M_STAT1)) || null,
        cpuCores: isNaN(cores) ? null : cores,
        cpuPercent: cpuPercent === null ? null : +cpuPercent.toFixed(1),
        loadAvg: loadParts.length >= 3 && loadParts.slice(0, 3).every(x => !isNaN(x))
            ? [loadParts[0], loadParts[1], loadParts[2]]
            : null,
        mem: memFromMeminfo(meminfo),
        swap: swapFromMeminfo(meminfo),
        disk: null,
        disks: parseDf(section(out, M_DISK, M_IP)),
        uptimeSeconds: isNaN(uptime) ? null : Math.floor(uptime),
    }
}

/** 解析 macOS（Darwin）采集输出 */
function parseDarwinOutput (out: string): ServerStats|null {
    const cpuSection = section(out, M_CPU, M_MEM)
    const memSection = section(out, M_MEM, M_LOAD)
    if (!cpuSection && !memSection) {
        return null
    }
    const loadParts = (section(out, M_LOAD, M_CORES).match(/[\d.]+/g) ?? []).map(Number).slice(0, 3)
    const cores = parseInt(firstLine(section(out, M_CORES, M_UPTIME)), 10)
    const uptime = parseMacUptime(section(out, M_UPTIME, M_SWAP))
    return {
        hostname: firstLine(section(out, M_HOST, M_CPU)) || null,
        cpuCores: isNaN(cores) ? null : cores,
        cpuPercent: parseMacTopCpuLine(cpuSection),
        loadAvg: loadParts.length >= 3 && loadParts.every(x => !isNaN(x))
            ? [loadParts[0], loadParts[1], loadParts[2]]
            : null,
        mem: parseMacMem(memSection),
        swap: parseMacSwap(section(out, M_SWAP, M_DISK)),
        disk: null,
        disks: parseDf(section(out, M_DISK, M_IP)),
        uptimeSeconds: uptime,
    }
}

/** 解析远程采集输出（自动按 OS 分支） */
export function parseRemoteOutput (out: string): ServerStats|null {
    const os = firstLine(section(out, M_OS, M_HOST))
    if (/darwin/i.test(os)) {
        return parseDarwinOutput(out)
    }
    if (/linux/i.test(os)) {
        return parseLinuxOutput(out)
    }
    return null
}

/** 快阶段结果：核心数据 + CPU 补采所需状态 */
export interface SSHQuickResult {
    stats: ServerStats
    os: string
    stat1: { total: number, idle: number }|null
}

/** 低频阶段结果（公网 IP / 进程 Top5） */
export interface SSHAuxResult {
    publicIp?: string|null
    cpuTop5?: ProcInfo[]
    memTop5?: ProcInfo[]
}

/** 阶段1：快速核心采集——磁盘/内存/负载等立即可回填（无 sleep、无外网请求） */
export async function probeSSHQuick (sshSession: SSHTabSession, diskMount: string): Promise<SSHQuickResult> {
    if (!sshSession.open) {
        throw new Error('SSH 会话未连接')
    }
    const out = await execRemoteCommand(sshSession, buildRemoteQuickCommand(), 10000)
    const stats = parseRemoteOutput(out)
    if (!stats) {
        throw new Error('远程系统不受支持或采集失败（需 Linux 或 macOS，普通用户可读即可）')
    }
    // 全量挂载点已由 parse 得到；告警仍取配置挂载点所在磁盘（与原单点 df 语义一致）
    stats.disk = pickDisk(stats.disks, diskMount || '/')
    stats.diskSummary = summarizeDisks(stats.disks)
    return {
        stats,
        os: firstLine(section(out, M_OS, M_HOST)),
        stat1: parseCpuStatLine(section(out, M_STAT1, M_MEM)),
    }
}

/** 阶段2：CPU 补采（Linux 本地等待采样窗口后读第二次 /proc/stat；macOS 远端 top -l 2 自带采样） */
export async function probeSSHCpu (sshSession: SSHTabSession, sampleSeconds: number, quick: SSHQuickResult): Promise<number|null> {
    if (!sshSession.open) {
        return null
    }
    const sample = Math.max(1, Math.min(10, Math.round(sampleSeconds)))
    const isDarwin = /darwin/i.test(quick.os)
    if (!isDarwin) {
        // Linux：stat1 已在快阶段读取，本地等待采样窗口后再读 stat2
        await new Promise(resolve => setTimeout(resolve, sample * 1000))
    }
    const out = await execRemoteCommand(sshSession, buildRemoteCpuCommand(quick.os, sample), 15000)
    if (isDarwin) {
        const cpu = parseMacTopCpuLine(section(out, M_CPU, M_END))
        return cpu === null ? null : +cpu.toFixed(1)
    }
    const stat2 = parseCpuStatLine(section(out, M_STAT2, M_END))
    const cpu = cpuPercentBetween(quick.stat1, stat2)
    return cpu === null ? null : +cpu.toFixed(1)
}

/** 阶段3（按 TTL）：公网 IP（IPv4 优先）+ 进程 Top5，独立执行不阻塞快数据 */
export async function probeSSHAux (sshSession: SSHTabSession, opts: ProbeExtra): Promise<SSHAuxResult> {
    if (!sshSession.open) {
        throw new Error('SSH 会话未连接')
    }
    const out = await execRemoteCommand(sshSession, buildRemoteAuxCommand(opts), 20000)
    const result: SSHAuxResult = {}
    if (opts.wantIp) {
        const ip = firstLine(section(out, M_IP, M_PS))
        result.publicIp = isValidIp(ip) ? ip : null
    }
    if (opts.wantProcs) {
        const top = topProcs(parsePsOutput(section(out, M_PS, M_END)))
        result.cpuTop5 = top.cpu
        result.memTop5 = top.mem
    }
    return result
}
