import { describe, expect, it } from 'vitest'
import { isUiLocale, localize, toTraditional } from './i18n'
import { quotaSummaryText } from './quota-summary'
import type { QuotaSnapshot } from './types'

describe('i18n', () => {
  it('isUiLocale 只接受支援的語言', () => {
    expect(isUiLocale('zh-CN')).toBe(true)
    expect(isUiLocale('zh-TW')).toBe(true)
    expect(isUiLocale('zh-Hant')).toBe(false)
    expect(isUiLocale(null)).toBe(false)
  })

  it('zh-CN 原樣輸出', () => {
    expect(localize('刷新全部', 'zh-CN')).toBe('刷新全部')
  })

  it('zh-TW 轉換字形與台灣用語', () => {
    expect(toTraditional('刷新全部')).toBe('重新整理全部')
    expect(toTraditional('无额度数据')).toBe('無額度資料')
    expect(toTraditional('添加账号')).toBe('新增帳號')
    expect(toTraditional('从 JSON 导入')).toBe('從 JSON 匯入')
    expect(toTraditional('已授权/过期')).toBe('已授權/過期')
    expect(toTraditional('选择 auth.json 或账号备份 JSON')).toBe('選擇 auth.json 或帳號備份 JSON')
    expect(toTraditional('复制提示词')).toBe('複製提示詞')
    expect(toTraditional('工作区凭证同步失败，请重登')).toBe('工作區憑證同步失敗，請重登')
    expect(toTraditional('已缩小到系统托盘')).toBe('已縮小到系統列')
    expect(toTraditional('已自动切换')).toBe('已自動切換')
    expect(toTraditional('纳入 Free')).toBe('納入 Free')
    expect(toTraditional('备份与还原')).toBe('備份與還原')
    expect(toTraditional('实际显示')).toBe('實際顯示')
    expect(toTraditional('自动侦测')).toBe('自動偵測')
    expect(toTraditional('已存储 Proxy')).toBe('已儲存 Proxy')
    expect(toTraditional('找不到 codex 执行档')).toBe('找不到 codex 執行檔')
    expect(toTraditional('关闭失败，残留 1')).toBe('關閉失敗，殘留 1')
    expect(toTraditional('请在验证页面输入已复制的验证码。')).toBe('請在驗證頁面輸入已複製的驗證碼。')
    expect(toTraditional('选中的是文件夹，不是文件')).toBe('選中的是資料夾，不是檔案')
    expect(toTraditional('图标')).toBe('圖示')
    expect(toTraditional('总剩余')).toBe('總剩餘')
    expect(toTraditional('5h 自动预热')).toBe('5h 自動預熱')
    expect(toTraditional('5h 预热')).toBe('5h 預熱')
    expect(toTraditional('模型预设')).toBe('模型預設')
    expect(toTraditional('切换时套用')).toBe('切換時套用')
    expect(toTraditional('付费')).toBe('付費')
    expect(toTraditional('免费')).toBe('免費')
  })

  it('重複轉換不會二次替換', () => {
    const once = toTraditional('未找到账号')
    expect(toTraditional(once)).toBe(once)
    expect(toTraditional('本地快照损坏，无法解密')).toBe('本機快照損壞，無法解密')
  })

  it('非中文內容保持不變', () => {
    expect(toTraditional('app-server 失败')).toBe('app-server 失敗')
    expect(toTraditional('PLUS')).toBe('PLUS')
    expect(toTraditional('user@example.com')).toBe('user@example.com')
    expect(toTraditional('')).toBe('')
  })

  it('quotaSummaryText 依語言輸出', () => {
    const q: QuotaSnapshot = {
      limitId: 'codex',
      limitName: null,
      primary: { usedPercent: 30, resetsAt: null },
      secondary: { usedPercent: 50, resetsAt: null },
      credits: null,
      planType: 'plus',
      refreshedAt: '2026-01-01T00:00:00.000Z'
    }
    expect(quotaSummaryText(q, 'zh-CN')).toBe('5h 剩70% · 7d 剩50%')
    expect(quotaSummaryText(q, 'zh-TW')).toBe('5h 剩70% · 7d 剩50%')
  })
})