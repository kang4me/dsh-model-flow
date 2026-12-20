import { useEffect, useRef, useState } from 'react'
import {
  defaultSteps, pauseLabels, ruleTemplates, stepsFor, validSteps,
  type EventRow, type FlowConfig, type Group, type GroupCooldown, type Rule, type SettingsConfig, type Snapshot
} from './shared.js'
import { simulateRule } from './cooldown.js'
import './settings.css'

function stepLabel(seconds: number) {
  if (seconds <= 60) return seconds + ' 秒'
  return Math.floor(seconds / 60) + ' 分钟' + (seconds % 60 ? ' ' + seconds % 60 + ' 秒' : '')
}

function RuleTest({ providers, rules, seconds, validate }: {
  providers: Map<string, string>; rules: Rule[]; seconds: number; validate: (form: HTMLFormElement) => boolean
}) {
  const [provider, setProvider] = useState('')
  const [message, setMessage] = useState('')
  const [result, setResult] = useState('')
  const current = providers.has(provider) ? provider : providers.keys().next().value ?? ''
  useEffect(() => { setResult('') }, [current, rules, seconds, message])

  function test() {
    const now = Date.now()
    const draft = rules.map(r => ({ ...r, keyword: r.keyword.trim() }))
    const { rule, kind, policy, skipOnce } = simulateRule(draft, current, message.trim(), now, seconds)
    const match = rule ? '命中规则「' + rule.keyword + '」' : '未命中自定义规则，使用内置规则'
    const scope = rule?.scope === 'provider' ? '当前厂商' : '当前模型'
    const until = typeof policy === 'number' ? policy : now + seconds * 1000
    const action = skipOnce ? '仅本次跳过，下次调用仍可参与调度' : typeof policy === 'string'
      ? '暂停调度（' + pauseLabels[policy] + '），需手动恢复'
      : '冷却 ' + stepLabel(Math.ceil((until - now) / 1000)) + '，' + new Date(until).toLocaleString('zh-CN', { hour12: false }) + ' 恢复'
    setResult([kind === 'limit' ? '限流' : '错误', match, scope, action].join(' · '))
  }

  return <details className="mf-rule-test">
    <summary>规则测试 <small>按草稿模拟首次失败，不调用模型</small></summary>
    <textarea aria-label="错误信息" rows={2} spellCheck={false} placeholder="粘贴厂商返回的错误信息"
      value={message} onChange={e => setMessage(e.target.value)} />
    <div className="mf-bar">
      <select aria-label="测试厂商" value={current} onChange={e => setProvider(e.target.value)}>
        {!providers.size && <option value="">未指定厂商</option>}
        {Array.from(providers, ([id, name]) => <option value={id} key={id}>{name}{name !== id && ' · ' + id}</option>)}
      </select>
      <button type="button" disabled={!message.trim()} onClick={e => {
        if (e.currentTarget.form && validate(e.currentTarget.form)) test()
      }}>测试规则</button>
    </div>
    {result && <output>{result}</output>}
  </details>
}

function templateRule({ name: _name, ...rule }: typeof ruleTemplates[number]): Rule {
  return rule
}

function fromError(event: EventRow): Rule {
  // Never copy arbitrary gateway messages into an exportable rule.
  const text = event.detail ?? ''
  const match = ruleTemplates.find(t => text.toLowerCase().includes(t.keyword.toLowerCase()))
  if (match) return { ...templateRule(match), provider: event.provider }
  const keyword = text.match(/余额不足|额度耗尽|无账号可转发|服务维护中|今日调用次数已达上限|insufficient_quota|model_not_found|rate_limit_exceeded/i)?.[0] ?? ''
  return { provider: event.provider, keyword, action: 'pause' }
}

function download({ groups, settings }: Snapshot) {
  const config: FlowConfig = { version: 1, groups: groups.map(g => ({ ...g, id: '' })), settings }
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' }))
  link.download = 'modelflow.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

const tabs = ['调度设置', '异常规则', '配置管理']

export function Settings({ data, group, seed, onClose, onSave, onImport }: {
  data: Snapshot
  group?: Group
  seed?: EventRow
  onClose: () => void
  onSave: (settings: SettingsConfig, revision: number, cooldown?: GroupCooldown) => Promise<void>
  onImport: (config: FlowConfig, revision: number) => Promise<void>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const [tab, setTab] = useState(seed ? 1 : 0)
  const [revision] = useState(data.revision)
  const [adaptive, setAdaptive] = useState(data.settings.adaptive)
  const [repeatLast, setRepeatLast] = useState(!!group?.repeatLastCooldown)
  const [steps, setSteps] = useState(() => group ? stepsFor(group) : defaultSteps)
  const [fixed, setFixed] = useState(group?.fallbackSeconds ?? defaultSteps[0])
  const [seconds, setSeconds] = useState(data.settings.firstTokenSeconds)
  const [idleSeconds, setIdleSeconds] = useState(data.settings.idleSeconds ?? 0)
  const [rules, setRules] = useState(() => seed && data.settings.rules.length < 50
    ? [fromError(seed), ...data.settings.rules] : data.settings.rules)
  const [pending, setPending] = useState<FlowConfig>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(seed && data.settings.rules.length >= 50 ? '规则已满，请先删除一条规则。' : '')
  const conflict = data.revision !== revision
  const invalid = !!group && !pending && (adaptive ? !validSteps(steps) : !Number.isInteger(fixed) || fixed < 1 || fixed > 86400)
  const providers = new Map(data.models.map(m => [m.provider, m.providerName || m.provider]))
  for (const r of [...data.groups.flatMap(g => g.routes), ...rules]) {
    if (r.provider && !providers.has(r.provider)) providers.set(r.provider, r.provider)
  }

  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    if (seed) el.querySelector<HTMLInputElement>('.mf-keyword')?.focus()
    return () => el.close()
  }, [])

  function add(rule: Rule) {
    setRules([...rules, rule])
    requestAnimationFrame(() => dialog.current?.querySelectorAll<HTMLInputElement>('.mf-keyword')[rules.length]?.focus())
  }

  function replace(i: number, rule: Rule) {
    setRules(rules.map((r, j) => j === i ? rule : r))
  }

  function move(i: number, j: number) {
    const next = rules.slice()
    next.splice(j, 0, ...next.splice(i, 1))
    setRules(next)
  }

  async function load(input: File) {
    setBusy(true)
    setError('')
    try {
      if (input.size > 1024 * 1024) throw new Error('配置文件不能超过 1 MB。')
      const config = JSON.parse(await input.text())
      if (config?.version !== 1 || !Array.isArray(config.groups) || !Array.isArray(config.settings?.rules))
        throw new Error('请选择 ModelFlow 导出的配置文件。')
      setPending(config)
    } catch (err) {
      setError(err instanceof SyntaxError ? '无法读取 JSON 配置。' : String(err))
    } finally {
      setBusy(false)
    }
  }

  // An invalid field may be in a hidden panel. Reveal it before native validation focuses it.
  function validate(form: HTMLFormElement) {
    const field = form.querySelector<HTMLInputElement>('input:invalid, select:invalid, input[aria-invalid="true"]')
    if (!field) return true
    setTab(field.closest('.mf-rules-panel') ? 1 : 0)
    requestAnimationFrame(() => {
      field.focus()
      field.reportValidity()
    })
    return false
  }

  async function submit() {
    if (busy || conflict || invalid) return
    setBusy(true)
    setError('')
    try {
      if (pending) await onImport(pending, revision)
      else {
        let cooldown: GroupCooldown | undefined
        if (group && adaptive) {
          const changed = stepsFor(group).some((s, i) => s !== steps[i])
          if (changed || repeatLast !== !!group.repeatLastCooldown)
            cooldown = { id: group.id, fallbackSeconds: group.fallbackSeconds,
              cooldownSteps: changed ? steps : group.cooldownSteps, repeatLastCooldown: repeatLast }
        }
        if (group && !adaptive && group.fallbackSeconds !== fixed)
          cooldown = { id: group.id, fallbackSeconds: fixed, cooldownSteps: stepsFor(group) }
        await onSave({ adaptive, firstTokenSeconds: seconds, idleSeconds, rules }, revision, cooldown)
      }
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  function cancel() {
    if (busy) return
    if (pending) { setPending(undefined); setError('') }
    else onClose()
  }

  return <dialog ref={dialog} className="mf-settings" aria-label="调度设置"
    onCancel={e => { e.preventDefault(); cancel() }}>
    <form noValidate onSubmit={e => {
      e.preventDefault()
      if (pending || validate(e.currentTarget)) void submit()
    }}>
      {pending ? <div className="mf-settings-body mf-import">
        <h2>确认导入配置</h2>
        <p>将追加 {pending.groups.length} 个调度组，并用文件中的设置和 {pending.settings.rules.length} 条规则覆盖全局设置。</p>
        <p>已有调度组不会被覆盖，遇到重名将取消整个导入。确认后将丢弃未保存的修改。</p>
      </div> : <>
        <div className="mf-settings-tabs" role="tablist" aria-label="设置分类">
          {tabs.map((name, i) => <button type="button" role="tab" key={name} aria-label={name}
            id={'mf-tab-' + i} aria-controls={'mf-page-' + i} aria-selected={tab === i} tabIndex={tab === i ? 0 : -1}
            disabled={busy} onClick={() => setTab(i)} onKeyDown={e => {
              const next = e.key === 'ArrowLeft' ? (i + tabs.length - 1) % tabs.length
                : e.key === 'ArrowRight' ? (i + 1) % tabs.length
                : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : undefined
              if (next === undefined) return
              e.preventDefault()
              setTab(next)
              dialog.current?.querySelector<HTMLButtonElement>('#mf-tab-' + next)?.focus()
            }}>
            {name}{i === 1 && <small>{rules.length}</small>}
          </button>)}
        </div>
        <div id="mf-page-0" role="tabpanel" aria-labelledby="mf-tab-0" className="mf-settings-body"
          hidden={tab !== 0} inert={busy}>
          <div className="mf-bar mf-section-title">
            <h2>请求设置</h2><small>全局 · 所有调度组</small>
          </div>
          <div className="mf-global-grid">
            <div>
              <label>自适应冷却 <input type="checkbox" role="switch" checked={adaptive}
                onChange={e => setAdaptive(e.target.checked)} /></label>
              <small>{adaptive ? '连续失败时逐档延长' : '使用各组的固定冷却时间'}</small>
            </div>
            <div>
              <label>首次响应超时 <input type="number" min={0} max={600} required aria-label="首次响应超时（秒）"
                value={Number.isNaN(seconds) ? '' : seconds} onChange={e => setSeconds(e.target.valueAsNumber)} />秒</label>
              <small>等待首次有效输出，0 关闭</small>
            </div>
            <div>
              <label>流式空闲超时 <input type="number" min={0} max={600} required aria-label="流式空闲超时（秒）"
                value={Number.isNaN(idleSeconds) ? '' : idleSeconds} onChange={e => setIdleSeconds(e.target.valueAsNumber)} />秒</label>
              <small>输出中断的最长等待，0 关闭</small>
            </div>
          </div>

          {group ? <div className="mf-group-cooldown" role="group" aria-label={adaptive ? '冷却阶梯' : '固定冷却'}>
            <div className="mf-bar mf-section-title">
              <h2>{adaptive ? '冷却阶梯' : '固定冷却'}</h2>
              <small title={group.name}>当前组 · {group.name}</small>
              <button type="button" className="mf-plain"
                onClick={() => {
                  if (adaptive) { setSteps(defaultSteps); setRepeatLast(false) }
                  else setFixed(defaultSteps[0])
                }}>恢复默认</button>
            </div>
            {adaptive ? <>
              <div className="mf-steps">
                {steps.map((seconds, i) => <label key={i}>
                  <span>第 {i + 1} 次</span>
                  <input type="number" min={1} max={86400} required aria-label={'第 ' + (i + 1) + ' 次冷却秒数'}
                    aria-invalid={!Number.isInteger(seconds) || seconds < 1 || seconds > 86400 || (i > 0 && seconds < steps[i - 1])}
                    value={Number.isNaN(seconds) ? '' : seconds}
                    onChange={e => setSteps(steps.map((s, j) => j === i ? e.currentTarget.valueAsNumber : s))} />
                  <span>秒</span>
                </label>)}
              </div>
              <div className="mf-bar mf-ladder-end">
                <label>第 6 次起
                  <select aria-label="阶梯用尽后" value={repeatLast ? 'repeat' : 'pause'}
                    onChange={e => setRepeatLast(e.target.value === 'repeat')}>
                    <option value="pause">自动暂停</option>
                    <option value="repeat">重复最后一档</option>
                  </select>
                </label>
                {!invalid && <small>{repeatLast ? '此后每次冷却 ' + stepLabel(steps[steps.length - 1]) + '，明确的暂停规则仍生效。' : '连续失败 6 次后需手动恢复。'}</small>}
              </div>
            </> : <label>每次失败后等待
              <input type="number" min={1} max={86400} required aria-label="固定冷却秒数" aria-invalid={invalid}
                value={Number.isNaN(fixed) ? '' : fixed} onChange={e => setFixed(e.target.valueAsNumber)} /> 秒
            </label>}
            {invalid && <p className="mf-error" role="alert">请输入 1 至 86400 的整数{adaptive && '，每档不能短于前一档'}。</p>}
          </div> : <p>保存调度组后，可在这里设置该组的冷却时间。</p>}
        </div>

        <div id="mf-page-1" role="tabpanel" aria-labelledby="mf-tab-1" className="mf-settings-body mf-rules-panel"
          hidden={tab !== 1} inert={busy}>
          <div className="mf-bar mf-rule-heading">
            <h2>全局规则 <small>{rules.length} / 50</small></h2>
            <select aria-label="从模板添加" value="" disabled={rules.length >= 50}
              onChange={e => add(templateRule(ruleTemplates[Number(e.target.value)]))}>
              <option value="" disabled>从模板添加</option>
              {ruleTemplates.map((t, i) => <option key={t.name} value={i}>{t.name}</option>)}
            </select>
            <button type="button" disabled={rules.length >= 50}
              onClick={() => add({ provider: '', keyword: '', action: 'pause' })}>＋ 添加规则</button>
          </div>
          <p>从上到下匹配第一条包含关键词的规则，不区分大小写。未命中时使用内置规则。</p>
          {rules.some(r => r.action === 'skip') && <p>「仅本次跳过」不新增冷却、暂停或连续失败次数。请勿用于需等待重置的限流。</p>}
          {rules.some(r => r.scope === 'provider' && r.action !== 'skip') && <p className="mf-warn">厂商级暂停和冷却会影响所有组中该厂商的候选。</p>}
          <RuleTest providers={providers} rules={rules} seconds={adaptive ? steps[0] : fixed} validate={validate} />
          {!rules.length ? <p className="mf-no-rules">当前使用内置规则。可从模板添加，或从失败记录创建规则。</p>
            : <div className="mf-columns" aria-hidden>
              <span>适用厂商</span><span>报错关键词</span><span>作用范围</span><span>处理方式</span><span>排序 / 删除</span>
            </div>}
          {rules.map((r, i) => <div className="mf-rule" key={i} role="group" aria-label={'规则 ' + (i + 1)}>
            <select aria-label="适用厂商" value={r.provider} onChange={e => replace(i, { ...r, provider: e.target.value })}>
              <option value="">全部厂商</option>
              {Array.from(providers, ([id, name]) => <option value={id} key={id}>{name}{name !== id && ' · ' + id}</option>)}
            </select>
            <input className="mf-keyword" aria-label="报错关键词" placeholder="报错关键词" value={r.keyword}
              maxLength={100} required pattern=".*\S.*" onChange={e => replace(i, { ...r, keyword: e.target.value })} />
            <select aria-label="作用范围" className="mf-rule-scope" value={r.scope ?? 'model'}
              onChange={e => replace(i, { ...r, scope: e.target.value as Rule['scope'] })}>
              <option value="model">当前模型</option>
              <option value="provider">当前厂商</option>
            </select>
            <div className="mf-rule-action">
              <select aria-label="处理方式" value={r.action} onChange={e => {
                const action = e.target.value as Rule['action']
                replace(i, { provider: r.provider, keyword: r.keyword, scope: r.scope, action,
                  ...(action === 'cooldown' ? { seconds: 60 } : action === 'tomorrow' ? { time: '00:00' } : {}) })
              }}>
                <option value="pause">暂停调度</option>
                <option value="cooldown">冷却</option>
                <option value="tomorrow">次日恢复</option>
                <option value="skip">仅本次跳过</option>
              </select>
              {r.action === 'cooldown' && <label>
                <input type="number" min={1} max={86400} required aria-label="冷却秒数" value={Number.isNaN(r.seconds) ? '' : r.seconds}
                  onChange={e => replace(i, { ...r, seconds: e.target.valueAsNumber })} />秒
              </label>}
              {r.action === 'tomorrow' && <input aria-label="次日恢复时间" type="time" required value={r.time}
                onChange={e => replace(i, { ...r, time: e.target.value })} />}
            </div>
            <div className="mf-actions">
              <button type="button" title="上移" aria-label="上移规则" disabled={!i} onClick={() => move(i, i - 1)}>↑</button>
              <button type="button" title="下移" aria-label="下移规则" disabled={i === rules.length - 1} onClick={() => move(i, i + 1)}>↓</button>
              <button type="button" title="删除" aria-label="删除规则" onClick={() => setRules(rules.filter((_, j) => i !== j))}>×</button>
            </div>
          </div>)}
        </div>

        <div id="mf-page-2" role="tabpanel" aria-labelledby="mf-tab-2" className="mf-settings-body"
          hidden={tab !== 2} inert={busy}>
          <input ref={file} type="file" hidden accept=".json,application/json" onChange={e => {
            const input = e.target.files?.[0]
            if (input) void load(input)
            e.target.value = ''
          }} />
          <div className="mf-transfer">
            <div><h2>备份当前配置</h2><p>下载已保存的调度组、冷却设置和异常规则，不含凭据、调用记录和统计。</p></div>
            <button type="button" onClick={() => download(data)}>导出配置</button>
          </div>
          <div className="mf-transfer">
            <div><h2>从文件导入</h2><p>选择可信的 JSON 文件。确认后追加调度组并替换全局设置，重名时取消整个导入。</p></div>
            <button type="button" disabled={conflict} onClick={() => file.current?.click()}>导入配置</button>
          </div>
        </div>
      </>}
      {(conflict || error) && <p className="mf-error" role="alert">{conflict ? '配置已在别处更新，请关闭后重新打开。' : error}</p>}
      <div className="mf-bar mf-settings-footer">
        {!pending && <small>调度设置与异常规则一起保存</small>}
        <button type="button" disabled={busy} onClick={cancel}>{pending ? '取消导入' : '取消'}</button>
        <button type="submit" className="mf-primary" disabled={busy || conflict || (invalid && tab === 0)}>{busy ? '处理中…' : pending ? '确认导入' : '保存设置'}</button>
      </div>
    </form>
  </dialog>
}
