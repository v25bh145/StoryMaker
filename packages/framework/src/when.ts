/**
 * `when` 子句求值器：菜单、命令、快捷键共用的可见性条件。
 *
 * 语法：`&&`、`||`、`!`、括号、`==`/`!=`/`>`/`>=`/`<`/`<=`、标识符、字符串、数字、true/false。
 * 未定义的键求值为 undefined，不抛错。
 */

export type WhenValue = string | number | boolean | undefined

export type WhenNode =
  | { kind: 'literal'; value: string | number | boolean }
  | { kind: 'identifier'; name: string }
  | { kind: 'not'; operand: WhenNode }
  | { kind: 'and'; left: WhenNode; right: WhenNode }
  | { kind: 'or'; left: WhenNode; right: WhenNode }
  | { kind: 'compare'; op: CompareOp; left: WhenNode; right: WhenNode }

export type CompareOp = '==' | '!=' | '>' | '>=' | '<' | '<='

export class WhenParseError extends Error {
  readonly position: number

  constructor(message: string, position: number) {
    super(message)
    this.name = 'WhenParseError'
    this.position = position
  }
}

interface Token {
  type: 'ident' | 'string' | 'number' | 'op' | 'punct'
  value: string
  position: number
}

const OPERATORS = ['==', '!=', '>=', '<=', '>', '<', '&&', '||', '!'] as const

function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < source.length) {
    const ch = source[i]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1
      continue
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: 'punct', value: ch, position: i })
      i += 1
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      let value = ''
      let j = i + 1
      while (j < source.length && source[j] !== quote) {
        if (source[j] === '\\' && j + 1 < source.length) {
          const next = source[j + 1]!
          if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(source.slice(j + 2, j + 6))) {
            value += String.fromCharCode(Number.parseInt(source.slice(j + 2, j + 6), 16))
            j += 6
            continue
          }
          value += next === 'n' ? '\n' : next === 't' ? '\t' : next
          j += 2
          continue
        }
        value += source[j]
        j += 1
      }
      if (j >= source.length) throw new WhenParseError('字符串没有闭合', i)
      tokens.push({ type: 'string', value, position: i })
      i = j + 1
      continue
    }
    const two = source.slice(i, i + 2)
    const op = OPERATORS.find((candidate) => candidate === two || candidate === ch)
    if (op) {
      // `!` 后面紧跟 `=` 时已经由两字符运算符处理。
      tokens.push({ type: 'op', value: op, position: i })
      i += op.length
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(source[i + 1] ?? ''))) {
      let j = i + 1
      while (j < source.length && /[0-9.]/.test(source[j]!)) j += 1
      const raw = source.slice(i, j)
      const value = Number(raw)
      if (!Number.isFinite(value)) throw new WhenParseError(`非法数字: ${raw}`, i)
      tokens.push({ type: 'number', value: String(value), position: i })
      i = j
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1
      while (j < source.length && /[A-Za-z0-9_.-]/.test(source[j]!)) j += 1
      tokens.push({ type: 'ident', value: source.slice(i, j), position: i })
      i = j
      continue
    }
    throw new WhenParseError(`无法识别的字符: ${ch}`, i)
  }
  return tokens
}

class Parser {
  readonly #tokens: Token[]
  #index = 0

  constructor(tokens: Token[]) {
    this.#tokens = tokens
  }

  parse(): WhenNode {
    const node = this.#parseOr()
    if (this.#index < this.#tokens.length) {
      const token = this.#tokens[this.#index]!
      throw new WhenParseError(`多余的内容: ${token.value}`, token.position)
    }
    return node
  }

  #peek(): Token | undefined {
    return this.#tokens[this.#index]
  }

  #matchOp(...values: string[]): string | null {
    const token = this.#peek()
    if (!token || token.type !== 'op' || !values.includes(token.value)) return null
    this.#index += 1
    return token.value
  }

  #parseOr(): WhenNode {
    let left = this.#parseAnd()
    while (this.#matchOp('||')) {
      left = { kind: 'or', left, right: this.#parseAnd() }
    }
    return left
  }

  #parseAnd(): WhenNode {
    let left = this.#parseUnary()
    while (this.#matchOp('&&')) {
      left = { kind: 'and', left, right: this.#parseUnary() }
    }
    return left
  }

  #parseUnary(): WhenNode {
    if (this.#matchOp('!')) return { kind: 'not', operand: this.#parseUnary() }
    return this.#parseComparison()
  }

  #parseComparison(): WhenNode {
    const left = this.#parsePrimary()
    const op = this.#matchOp('==', '!=', '>', '>=', '<', '<=')
    if (!op) return left
    const right = this.#parsePrimary()
    return { kind: 'compare', op: op as CompareOp, left, right }
  }

  #parsePrimary(): WhenNode {
    const token = this.#peek()
    if (!token) throw new WhenParseError('表达式不完整', 0)
    if (token.type === 'punct' && token.value === '(') {
      this.#index += 1
      const node = this.#parseOr()
      const close = this.#peek()
      if (!close || close.type !== 'punct' || close.value !== ')') {
        throw new WhenParseError('缺少右括号', token.position)
      }
      this.#index += 1
      return node
    }
    if (token.type === 'string') {
      this.#index += 1
      return { kind: 'literal', value: token.value }
    }
    if (token.type === 'number') {
      this.#index += 1
      return { kind: 'literal', value: Number(token.value) }
    }
    if (token.type === 'ident') {
      this.#index += 1
      if (token.value === 'true') return { kind: 'literal', value: true }
      if (token.value === 'false') return { kind: 'literal', value: false }
      return { kind: 'identifier', name: token.value }
    }
    throw new WhenParseError(`意外的内容: ${token.value}`, token.position)
  }
}

export function parseWhen(source: string): WhenNode {
  return new Parser(tokenize(source)).parse()
}

const resolve = (node: WhenNode, facts: Record<string, unknown>): WhenValue => {
  switch (node.kind) {
    case 'literal':
      return node.value
    case 'identifier':
      return facts[node.name] as WhenValue
    case 'not':
      return !truthy(resolve(node.operand, facts))
    case 'and':
      return truthy(resolve(node.left, facts)) && truthy(resolve(node.right, facts))
    case 'or':
      return truthy(resolve(node.left, facts)) || truthy(resolve(node.right, facts))
    case 'compare': {
      const left = resolve(node.left, facts)
      const right = resolve(node.right, facts)
      switch (node.op) {
        case '==':
          return eq(left, right)
        case '!=':
          return !eq(left, right)
        case '>':
          return order(left, right, (a, b) => a > b)
        case '>=':
          return order(left, right, (a, b) => a >= b)
        case '<':
          return order(left, right, (a, b) => a < b)
        case '<=':
          return order(left, right, (a, b) => a <= b)
      }
    }
  }
}

const truthy = (value: WhenValue): boolean => {
  if (value === undefined) return false
  if (typeof value === 'string') return value.length > 0
  return Boolean(value)
}

const eq = (left: WhenValue, right: WhenValue): boolean => {
  if (left === undefined || right === undefined) return left === right
  return left === right
}

const order = (
  left: WhenValue,
  right: WhenValue,
  compare: (a: number | string, b: number | string) => boolean,
): boolean => {
  if (left === undefined || right === undefined) return false
  if (typeof left === 'number' && typeof right === 'number') return compare(left, right)
  if (typeof left === 'string' && typeof right === 'string') return compare(left, right)
  return false
}

/** 求值；解析失败返回 false（并把原因交给调用方）。 */
export function evaluateWhen(source: string | undefined, facts: Record<string, unknown>): boolean {
  if (source === undefined || source === '') return true
  return evaluateWhenNode(parseWhen(source), facts)
}

export function evaluateWhenNode(node: WhenNode, facts: Record<string, unknown>): boolean {
  return truthy(resolve(node, facts))
}

export interface WhenCheck {
  ok: boolean
  error?: string
}

/** 校验语法，供注册表在启动时检查 manifest 里的 when 子句。 */
export function checkWhen(source: string | undefined): WhenCheck {
  if (source === undefined || source === '') return { ok: true }
  try {
    parseWhen(source)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
