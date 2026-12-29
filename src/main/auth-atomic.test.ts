import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { atomicWriteAuthJson, backupLiveAuthIfExists } from './auth-atomic'

describe('auth-atomic', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs) {
      try {
        fs.rmSync(d, { recursive: true, force: true })
      } catch {
        /* */
      }
    }
  })

  it('原子写入后内容正确', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-test-'))
    dirs.push(dir)
    const live = path.join(dir, 'auth.json')
    atomicWriteAuthJson(live, '{"a":1}')
    expect(fs.readFileSync(live, 'utf8')).toBe('{"a":1}')
  })

  it('备份存在文件并只保留最新 N 份', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-test-'))
    dirs.push(dir)
    const live = path.join(dir, 'auth.json')
    for (let i = 1; i <= 8; i++) {
      fs.writeFileSync(path.join(dir, `auth.json.bak.${1000 + i}`), `old-${i}`, 'utf8')
    }
    fs.writeFileSync(live, 'latest', 'utf8')
    const bak = backupLiveAuthIfExists(live, 5)
    expect(bak).toBeTruthy()
    expect(fs.existsSync(bak!)).toBe(true)
    expect(fs.readFileSync(bak!, 'utf8')).toBe('latest')
    const left = fs.readdirSync(dir).filter((name) => name.startsWith('auth.json.bak.'))
    expect(left).toHaveLength(5)
    expect(left.includes('auth.json.bak.1001')).toBe(false)
    expect(left.includes('auth.json.bak.1004')).toBe(false)
    expect(left.includes('auth.json.bak.1008')).toBe(true)
  })
})
