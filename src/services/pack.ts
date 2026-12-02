import * as nodePath from 'path'

/** 上传项（tabby-core FileUpload / DirectoryUpload 的结构化描述，duck-typing） */
export interface UploadEntryLike {
    getName (): string
    /** DirectoryUpload 才有；用于识别文件夹条目 */
    getChildrens? (): UploadEntryLike[]
}

/** 打包传输的最小文件数：数量更少时逐项传输（免去本地打包与远端解压开销） */
export const PACK_MIN_FILES = 3

/** 远端打包结果标记 */
export const M_ARCHIVE = '#SM#ARCHIVE'
export const M_ARCHFAIL = '#SM#ARCHFAIL'
/** 远端解压结果标记 */
export const M_UNPACK_OK = '#SM#UNPACK#OK'
export const M_UNPACK_FAIL = '#SM#UNPACK#FAIL'
/** 命令结束标记（与 remoteProbe.execRemoteCommand 的完成判定约定一致） */
export const M_END = '#SM#END'

/** 打包传输在目标目录使用的临时归档前缀（以 . 开头，正常浏览不可见） */
export const TEMP_ARCHIVE_PREFIX = '.tabby-upload-'

/** shell 单引号引用（含内部单引号转义） */
export function shellQuote (input: string): string {
    return `'${String(input ?? '').replace(/'/g, `'\\''`)}'`
}

/** 提取输出中 start 标记之后、end 标记之前的文本 */
export function sectionBetween (out: string, start: string, end: string): string {
    const i = out.indexOf(start)
    if (i < 0) {
        return ''
    }
    const from = i + start.length
    const j = out.indexOf(end, from)
    return out.slice(from, j < 0 ? undefined : j)
}

/**
 * 远端打包命令：把 dir 下的 names 打到指定归档路径（由调用方生成，便于超时/失败后也能定位清理）。
 * 成功输出 `#SM#ARCHIVE`；失败输出 `#SM#ARCHFAIL` + tar 错误输出。
 * 名字统一以 ./ 前缀传入，避免以 - 开头的名字被当成选项。
 */
export function buildPackCommand (dir: string, names: string[], archivePath: string): string {
    const operands = names.map(n => shellQuote('./' + n)).join(' ')
    return [
        `out=${shellQuote(archivePath)}`,
        'rm -f "$out"',
        `err=$(tar -czf "$out" -C ${shellQuote(dir)} ${operands} 2>&1)`,
        'if [ $? -eq 0 ]; then',
        `  echo '${M_ARCHIVE}'`,
        '  echo "$out"',
        'else',
        '  rm -f "$out"',
        `  echo '${M_ARCHFAIL}'`,
        '  echo "$err"',
        'fi',
        `echo '${M_END}'`,
    ].join('\n')
}

/**
 * 远端解压命令：把归档解压到 destDir 并删除归档。
 * 成功输出 `#SM#UNPACK#OK`；失败保留归档并输出 `#SM#UNPACK#FAIL` + 错误输出。
 * （失败时归档保留，便于排查；调用方随后回退逐项上传时会再清理。）
 */
export function buildUnpackCommand (archivePath: string, destDir: string): string {
    return [
        `t=${shellQuote(archivePath)}`,
        `d=${shellQuote(destDir)}`,
        'out=$(tar -xzf "$t" -C "$d" 2>&1)',
        'rc=$?',
        'if [ "$rc" -eq 0 ]; then',
        '  rm -f "$t"',
        `  echo '${M_UNPACK_OK}'`,
        'else',
        `  echo '${M_UNPACK_FAIL}'`,
        '  echo "$out"',
        'fi',
        `echo '${M_END}'`,
    ].join('\n')
}

/** 统计条目集合包含的文件总数（递归 DirectoryUpload） */
export function countFiles (entries: UploadEntryLike[]): number {
    let total = 0
    for (const entry of entries) {
        if (typeof entry.getChildrens === 'function') {
            total += countFiles(entry.getChildrens())
        } else {
            total++
        }
    }
    return total
}

/** 单个顶层条目在本机的打包参数（父目录 + 归档内名称） */
export interface PackTarget {
    parent: string
    name: string
}

/**
 * 解析每个顶层条目在本机的父目录与名称（用于 `tar -C parent ./name`）。
 * 无法定位本机路径（如拖放且 Electron 未暴露路径）时返回 null，由调用方逐项上传。
 * 个别顶层项（如空目录）定位不到、而其余项同属一个父目录时，按同目录推定
 * （覆盖“选择文件夹上传”的场景：其内容与所选文件夹同目录）。
 */
export function resolvePackTargets (entries: UploadEntryLike[]): PackTarget[]|null {
    const resolved: (PackTarget|null)[] = entries.map(e => resolveEntry(e))
    if (resolved.every(t => !!t)) {
        return resolved as PackTarget[]
    }
    const parents = new Set((resolved.filter(Boolean) as PackTarget[]).map(t => t.parent))
    if (parents.size !== 1) {
        return null
    }
    const parent = [...parents][0]
    return entries.map((e, i) => resolved[i] ?? { parent, name: e.getName() })
}

/** 单个顶层条目 → 打包参数 */
function resolveEntry (entry: UploadEntryLike): PackTarget|null {
    if (typeof entry.getChildrens !== 'function') {
        const file = localFilePath(entry)
        if (!file) {
            return null
        }
        return { parent: nodePath.dirname(file), name: entry.getName() }
    }
    const own = deriveOwnDir(entry)
    if (!own) {
        return null
    }
    return { parent: nodePath.dirname(own), name: nodePath.basename(own) }
}

/** 推导目录条目在本机的绝对路径（DirectoryUpload 不带路径，由首个文件后代反推） */
function deriveOwnDir (node: UploadEntryLike): string|null {
    const hit = firstFileRel(node)
    if (!hit) {
        return null
    }
    const file = localFilePath(hit.file)
    if (!file) {
        return null
    }
    const suffix = '/' + hit.rel.join('/')
    const fileSlash = file.replace(/\\/g, '/')
    if (!fileSlash.endsWith(suffix)) {
        return null
    }
    let own = file.slice(0, file.length - suffix.length)
    if (/^[A-Za-z]:$/.test(own)) {
        own += nodePath.sep // Windows 盘符根：'C:' 需补分隔符
    }
    return own || nodePath.sep
}

/** 找到 node 子树里的第一个文件及其相对 node 的路径 */
function firstFileRel (node: UploadEntryLike): { file: UploadEntryLike, rel: string[] }|null {
    if (typeof node.getChildrens !== 'function') {
        return { file: node, rel: [] }
    }
    for (const child of node.getChildrens()) {
        const hit = firstFileRel(child)
        if (hit) {
            return { file: hit.file, rel: [child.getName(), ...hit.rel] }
        }
    }
    return null
}

/** 读取条目对应的本机文件路径（ElectronFileUpload.filePath / 旧版 File.path / webUtils） */
function localFilePath (entry: any): string|null {
    const direct = entry?.filePath
    if (typeof direct === 'string' && direct) {
        return direct
    }
    const file = entry?.file
    if (file) {
        if (typeof file.path === 'string' && file.path) {
            return file.path
        }
        try {
            const electron = require('electron')
            const webPath = electron?.webUtils?.getPathForFile?.(file)
            if (typeof webPath === 'string' && webPath) {
                return webPath
            }
        } catch { /* Electron 未提供 webUtils 时由调用方回退逐项上传 */ }
    }
    return null
}
