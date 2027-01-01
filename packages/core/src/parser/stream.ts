/**
 * @turnflare/core —— 流式行读取
 *
 * 会话 jsonl 单行可达数 MB（ARCHITECTURE.md §1.2），因此这里按固定块读入、
 * 跨块拼行，任何时刻只保留"当前行残片"，绝不一次性载入整个文件。
 */

import { accessSync, closeSync, constants, openSync, readSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

/** 单次读入的字节数：1MB 在系统调用次数与常驻内存之间取平衡 */
/** 一行文本连同它在文件里的真实行号（从 1 开始） */
export interface NumberedLine {
  readonly line: string
  readonly lineNumber: number
}

const CHUNK_BYTES = 1024 * 1024

/** 无法读取文件时对外的统一错误前缀（中文可读） */
const UNREADABLE_FILE_PREFIX = '无法读取会话文件'

/**
 * 逐行产出文件内容。
 *
 * - 单行数 MB 也可正常产出（跨块拼接，不做长度上限）；
 * - 末行没有换行符时同样产出；
 * - 空行与纯空白行不产出（它们不是合法 JSON，产出只会制造无意义的解析错误）；
 * - 跨块的多字节 UTF-8 字符由 `StringDecoder` 缓冲，不会被截成替换字符；
 * - 文件不存在 / 不是普通文件 / 读取失败时抛中文错误。
 *
 * 调用时预检路径、普通文件类型和读取权限，保留明显错误的即时反馈。
 * 真实打开动作延迟到首次 next()，未消费或直接 return() 不占用句柄；
 * 路径在预检后可能发生变化，实际打开/读取时仍重新检查并包装错误。
 * 开始读取后，正常结束、break 或 return/throw 都由 finally 关闭句柄。
 */
export function streamLines(filePath: string): Generator<string, void, void> {
  return projectLines(streamNumberedLines(filePath))
}

/** 只取文本、丢掉行号 */
function* projectLines(
  entries: Generator<NumberedLine, void, void>,
): Generator<string, void, void> {
  for (const entry of entries) {
    yield entry.line
  }
}

/**
 * 逐行读出文件，每行带它在文件里的**真实行号**（从 1 开始）。
 *
 * 为什么需要真实行号而不是"产出行序号"：文件里会出现空行（写入中断、
 * 手工编辑留下），只数产出的行会让后续所有记录的行号整体前移。行号被
 * 落库成 `turns.line_number` 之后还要用来排序和定位，错位就等于给错线索。
 */
export function streamNumberedLines(filePath: string): Generator<NumberedLine, void, void> {
  // 固定调用时的相对路径解析，即使首次迭代前 cwd 改变也不会指向另一文件。
  const absolutePath = resolve(filePath)
  preflightFile(filePath, absolutePath)
  return readLines(filePath, absolutePath)
}

function* readLines(filePath: string, absolutePath: string): Generator<NumberedLine, void, void> {
  // Generator body runs only on first next(), not on construction/early return.
  const handle = openForRead(filePath, absolutePath)
  try {
    const decoder = new StringDecoder('utf8')
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES)
    let carry = ''
    let lineNumber = 0
    for (;;) {
      const bytesRead = readChunk(handle, chunk, filePath)
      if (bytesRead === 0) {
        break
      }
      const decoded = carry + decoder.write(chunk.subarray(0, bytesRead))
      const segments = decoded.split('\n')
      // 最后一段可能是不完整行，留给下一个读块拼接
      carry = segments.pop() ?? ''
      for (const segment of segments) {
        lineNumber += 1
        const line = stripCarriageReturn(segment)
        if (line.trim().length > 0) {
          yield { line, lineNumber }
        }
      }
    }
    lineNumber += 1
    const tail = stripCarriageReturn(carry + decoder.end())
    if (tail.trim().length > 0) {
      yield { line: tail, lineNumber }
    }
  } finally {
    closeHandle(handle)
  }
}

function ensureRegularFile(absolutePath: string): void {
  const stats = statSync(absolutePath)
  if (!stats.isFile()) {
    throw new Error('目标不是普通文件')
  }
}

function preflightFile(filePath: string, absolutePath: string): void {
  try {
    ensureRegularFile(absolutePath)
    // Diagnostic preflight only; it does not establish that a later open succeeds.
    accessSync(absolutePath, constants.R_OK)
  } catch (error: unknown) {
    throw new Error(`${UNREADABLE_FILE_PREFIX}：${filePath}`, { cause: error })
  }
}

function openForRead(filePath: string, absolutePath: string): number {
  try {
    ensureRegularFile(absolutePath)
    return openSync(absolutePath, 'r')
  } catch (error: unknown) {
    throw new Error(`${UNREADABLE_FILE_PREFIX}：${filePath}`, { cause: error })
  }
}

function readChunk(handle: number, chunk: Buffer, filePath: string): number {
  try {
    return readSync(handle, chunk, 0, chunk.length, null)
  } catch (error: unknown) {
    throw new Error(`${UNREADABLE_FILE_PREFIX}：${filePath}`, { cause: error })
  }
}

function closeHandle(handle: number): void {
  try {
    closeSync(handle)
  } catch {
    // 关闭失败没有可恢复动作：真正的数据已读完或已抛出，这里不能掩盖原始错误
  }
}

/** Windows 风格 CRLF 行尾的 `\r` 由这里剥掉，避免进入 JSON.parse */
function stripCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}
