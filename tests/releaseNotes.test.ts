import { describe, expect, it } from 'vitest'
import pkg from '../package.json'
import { latestReleaseNote, releaseNote } from '../src/shared/releaseNotes'

describe('release notes', () => {
  it('keeps the packaged version and the single current note in sync', () => {
    expect(pkg.version).toBe('0.6.0')
    expect(releaseNote.version).toBe(pkg.version)
    const note = latestReleaseNote(pkg.version)
    expect(note).toBe(releaseNote)
  })

  it('matches the approved v0.6.0 Markdown exactly', () => {
    expect(releaseNote.markdown).toBe([
      '### 新增',
      '- **按小时和天查看明细：** 点击明细表时间行可查看该时段的费用、token、模型明细及当天逐小时趋势。下钻模型详情或打开价格设置时弹窗逐层叠放，保留底层状态；按 `×`、`Esc` 或「取消」逐层返回。',
      '- **模型详情原地切换：** 点击模型详情标题中的模型名，即可按当前指标浏览并切换同一时段或筛选范围内的其他模型。',
      '- **自定义价格模型联想：** 点击模型 ID 输入框即可联想近 92 天出现过的模型，随顶栏筛选动态排序（当前范围优先，未定价项置顶，其余按 token 用量降序）。新增条目须校验模型 ID，历史价格仍可直接编辑。',
      '',
      '### 优化',
      '- **启动、切换与图表更流畅：** 优化用量扫描、缓存读写与折线图悬浮交互，冷启动首屏、切换时间范围与悬停查看更顺滑。',
      '- **账号额度逐步显示 & 刷新联动：** 先探测完成的账号立即更新，不被慢账号阻塞；顶栏 `刷新 (R)` 优先刷新当前页并在后台同步另一侧数据。',
      '- **内置字体瘦身：** 对内置思源宋体做无损子集化，保留常用简体中文、界面符号与完整可变字重，大幅减小安装包体积。',
      '- **单价与账号列表细节统一：** 未声明的缓存单价显示为 `—` 或留空（不影响计费），单价表头统一使用 `US$/M`；账号管理与「账号」页统一按 Codex、Claude Code、OpenCode、Antigravity 排序。',
      '',
      '### 修复',
      '- **后台长驻也能检测到最新更新：** 即使已发现或下载旧版更新，后台仍会继续检测最新正式版；下载前若检查结果过旧会先重新核对。',
      '- **Antigravity 周额度耗尽显示修复：** 同家族 5 小时窗口不再显示空白条，改为显示 `0%` 并在可用时附带周重置倒计时。',
      '- **Antigravity 刷新失败降级修复：** 额度接口异常时不再展示难以理解的推算额度，而是保留上次有效读数并提示重试。'
    ].join('\n'))
  })

  it('never falls back to an older bundled history', () => {
    expect(latestReleaseNote('99.9.9')).toBeUndefined()
    expect(latestReleaseNote('0.5.4')).toBeUndefined()
  })
})
