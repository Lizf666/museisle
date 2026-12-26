import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const RENDERER_DIR = resolve('src/renderer/src')
const HOOK_NAME = /^use[A-Z]/

function isHookCall(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false
  const callee = node.expression
  const name = ts.isIdentifier(callee)
    ? callee.text
    : ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : ''
  return HOOK_NAME.test(name)
}

/** Visit a component body without entering nested functions, which have their own hook rules. */
function some(node: ts.Node, test: (n: ts.Node) => boolean): boolean {
  if (test(node)) return true
  if (ts.isFunctionLike(node)) return false
  return ts.forEachChild(node, (child) => some(child, test)) ?? false
}

/** Hooks that run after a possible early return: React crashes once that return stops being taken. */
function findHooksAfterReturn(source: string, fileName = 'file.tsx'): string[] {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  )
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isFunctionLike(node) &&
      'body' in node &&
      node.body &&
      ts.isBlock(node.body as ts.Node)
    ) {
      let mayHaveReturned = false
      for (const statement of (node.body as ts.Block).statements) {
        if (mayHaveReturned && some(statement, isHookCall)) {
          const { line } = file.getLineAndCharacterOfPosition(statement.getStart())
          found.push(`${fileName}:${line + 1}`)
        }
        if (some(statement, ts.isReturnStatement)) mayHaveReturned = true
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

describe('React hook order', () => {
  it('detects a hook placed after an early return', () => {
    const broken = `function Dialog() {
      const open = useOpen()
      if (!open) return null
      const label = useMemo(() => 'x', [])
      return label
    }`
    expect(findHooksAfterReturn(broken)).toEqual(['file.tsx:4'])
    expect(findHooksAfterReturn(broken.replace('if (!open) return null', ''))).toEqual([])
  })

  it('has no component that calls a hook after an early return', () => {
    const files = readdirSync(RENDERER_DIR, { recursive: true, encoding: 'utf8' }).filter((f) =>
      /\.tsx?$/.test(f)
    )
    expect(files.length).toBeGreaterThan(10)
    const found = files.flatMap((f) =>
      findHooksAfterReturn(readFileSync(join(RENDERER_DIR, f), 'utf8'), f)
    )
    expect(found).toEqual([])
  })
})
