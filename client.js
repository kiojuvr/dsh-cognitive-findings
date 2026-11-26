/**
 * Browser half of dsh-cognitive-findings.
 *
 * Registers one keyed `tool.call.toolview` card per finding tool. The card reads
 * the persisted `presentationMeta` projection (`block.meta`) rather than
 * parsing model-facing text, so it replays identically from the session log.
 *
 * This file is the built client artifact the `dsh.client` scan serves; it is
 * plain JS on purpose and needs no bundler. React comes from the browser module
 * table. All copy goes through the Client locale service.
 */
window.__ModuleLoader__.load({
  id: '@kioju/dsh-cognitive-findings',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'cognitive-findings'

    const en = {
      'title.add': 'Finding recorded',
      'title.addDuplicate': 'Finding already recorded',
      'title.update': 'Finding updated',
      'title.resolve': 'Finding resolved',
      'title.list': 'Findings',
      'title.running': 'Findings',
      'state.running': 'Working…',
      'state.failed': 'The finding tool failed',
      'label.stale': 'stale',
      'label.more': 'more',
      'label.none': 'No findings',
      'label.decision': 'decision',
      'label.days': 'd',
      'status.open': 'open',
      'status.triaged': 'triaged',
      'status.in_progress': 'in progress',
      'status.resolved': 'resolved',
      'status.wontfix': 'wontfix',
      'status.duplicate': 'duplicate',
    }

    const zh = {
      'title.add': '已记录 finding',
      'title.addDuplicate': '该 finding 已记录',
      'title.update': '已更新 finding',
      'title.resolve': '已解决 finding',
      'title.list': 'Findings',
      'title.running': 'Findings',
      'state.running': '处理中…',
      'state.failed': 'finding 工具执行失败',
      'label.stale': '滞留',
      'label.more': '条更多',
      'label.none': '没有 finding',
      'label.decision': '决定',
      'label.days': '天',
      'status.open': '待处理',
      'status.triaged': '已分类',
      'status.in_progress': '进行中',
      'status.resolved': '已解决',
      'status.wontfix': '不修复',
      'status.duplicate': '重复',
    }

    const ja = {
      'title.add': 'Finding を記録しました',
      'title.addDuplicate': 'Finding は記録済みです',
      'title.update': 'Finding を更新しました',
      'title.resolve': 'Finding を解決しました',
      'title.list': 'Findings',
      'title.running': 'Findings',
      'state.running': '処理中…',
      'state.failed': 'Finding ツールが失敗しました',
      'label.stale': '滞留',
      'label.more': '件',
      'label.none': 'Finding はありません',
      'label.decision': '決定',
      'label.days': '日',
      'status.open': '未対応',
      'status.triaged': 'トリアージ済み',
      'status.in_progress': '対応中',
      'status.resolved': '解決済み',
      'status.wontfix': '対応しない',
      'status.duplicate': '重複',
    }

    const PRIORITY_COLOR = {
      P0: 'var(--dsw-alias-state-error-primary)',
      P1: 'var(--dsw-alias-state-warn-primary)',
      P2: 'var(--dsw-alias-label-secondary)',
      P3: 'var(--dsw-alias-label-tertiary)',
    }

    const MAX_CARD_ROWS = 8

    const styles = {
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        padding: '8px 10px',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '10px',
        background: 'var(--dsw-alias-card-fill)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        lineHeight: 1.45,
      },
      header: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: '12px',
      },
      icon: { flex: 'none', opacity: 0.85 },
      stale: {
        marginLeft: 'auto',
        color: 'var(--dsw-alias-state-warn-primary)',
        fontSize: '11px',
      },
      row: {
        display: 'flex',
        alignItems: 'baseline',
        gap: '8px',
        minWidth: 0,
      },
      priority: {
        flex: 'none',
        fontWeight: 600,
        fontSize: '11px',
        fontVariantNumeric: 'tabular-nums',
      },
      title: {
        flex: 1,
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      meta: {
        flex: 'none',
        color: 'var(--dsw-alias-label-tertiary)',
        fontSize: '11px',
        fontVariantNumeric: 'tabular-nums',
      },
      summary: {
        color: 'var(--dsw-alias-label-secondary)',
        overflowWrap: 'anywhere',
      },
      error: { color: 'var(--dsw-alias-state-error-primary)' },
      body: { display: 'flex', flexDirection: 'column', gap: '4px' },
      more: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '11px' },
      empty: { color: 'var(--dsw-alias-label-tertiary)' },
    }

    function icon() {
      return h(
        'svg',
        {
          width: 14,
          height: 14,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': true,
          style: styles.icon,
        },
        h('rect', { x: 2.5, y: 2.5, width: 11, height: 11, rx: 2.5, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('path', { d: 'M5 6.5h6M5 9.5h4', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
        h('circle', { cx: 11.6, cy: 11.6, r: 1.8, fill: 'var(--dsw-alias-brand-primary)' }),
      )
    }

    function priorityChip(priority) {
      return h(
        'span',
        { style: { ...styles.priority, color: PRIORITY_COLOR[priority] ?? PRIORITY_COLOR.P2 } },
        priority,
      )
    }

    function ageText(finding, t) {
      const days = typeof finding.ageDays === 'number' ? finding.ageDays : undefined
      if (days === undefined) return ''
      return `${days}${t('label.days')}`
    }

    function findingRow(finding, t) {
      const statusKey = `status.${finding.status}`
      const status = t(statusKey)
      const statusLabel = status === statusKey ? finding.status : status
      const meta = [statusLabel, ageText(finding, t)].filter((part) => part !== '').join(' · ')
      return h(
        'div',
        { style: styles.row, key: finding.id },
        priorityChip(finding.priority),
        h('span', { style: styles.title, title: finding.title }, finding.title),
        h('span', { style: styles.meta }, meta),
        finding.stale ? h('span', { style: styles.stale }, t('label.stale')) : null,
      )
    }

    function card(title, children, extra) {
      return h(
        'div',
        { style: styles.card, 'data-tool': 'cognitive-findings' },
        h('div', { style: styles.header }, icon(), h('span', null, title), extra ?? null),
        ...children,
      )
    }

    function runningCard(t) {
      return card(t('title.running'), [h('span', { style: styles.empty }, t('state.running'))])
    }

    function resultText(block) {
      if (block === undefined || block === null || block.kind !== 'tool-result') return ''
      const parts = []
      for (const item of block.content ?? []) {
        if (item !== null && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') {
          parts.push(item.text)
        }
      }
      return parts.join('\n')
    }

    function argsOf(block) {
      if (block === undefined || block === null) return undefined
      const raw = typeof block.argsRaw === 'string'
        ? block.argsRaw
        : block.call !== null && block.call !== undefined && typeof block.call.argsRaw === 'string'
          ? block.call.argsRaw
          : ''
      if (raw === '') return undefined
      try {
        const parsed = JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object' ? parsed : undefined
      } catch {
        return undefined
      }
    }

    function metaOf(block) {
      if (block === undefined || block === null || block.kind !== 'tool-result') return undefined
      const meta = block.meta
      if (meta === null || typeof meta !== 'object') return undefined
      return meta.v === 1 ? meta : undefined
    }

    function titleFor(meta, t) {
      if (meta === undefined) return t('title.running')
      if (meta.ok === false) return t('state.failed')
      switch (meta.action) {
        case 'add': return meta.duplicate === true ? t('title.addDuplicate') : t('title.add')
        case 'update': return t('title.update')
        case 'resolve': return t('title.resolve')
        case 'list': return t('title.list')
        default: return t('title.running')
      }
    }

    function singleCard(meta, t) {
      if (meta.ok === false) {
        return card(titleFor(meta, t), [h('span', { style: styles.error }, String(meta.error ?? ''))])
      }
      const finding = meta.finding
      if (finding === undefined || finding === null) {
        return card(titleFor(meta, t), [])
      }
      const children = [findingRow(finding, t)]
      if (meta.decision !== undefined && meta.decision !== null) {
        children.push(
          h(
            'div',
            { style: styles.summary },
            `${t('label.decision')} ${meta.decision.id}: ${meta.decision.summary}`,
          ),
        )
      }
      return card(titleFor(meta, t), children)
    }

    function listCard(meta, t) {
      const findings = Array.isArray(meta.findings) ? meta.findings : []
      const staleCount = typeof meta.staleCount === 'number' ? meta.staleCount : 0
      const extra = staleCount > 0
        ? h('span', { style: styles.stale }, `${staleCount} ${t('label.stale')}`)
        : null
      const shown = findings.slice(0, MAX_CARD_ROWS)
      const children = shown.map((finding) => findingRow(finding, t))
      if (children.length === 0) {
        children.push(h('span', { style: styles.empty }, t('label.none')))
      }
      const more = (typeof meta.more === 'number' ? meta.more : 0) + (findings.length - shown.length)
      if (more > 0) {
        children.push(h('span', { style: styles.more }, `+${more} ${t('label.more')}`))
      }
      return card(titleFor(meta, t), children, extra)
    }

    function fallbackCard(block, t) {
      const args = argsOf(block)
      const text = resultText(block).split('\n').filter((line) => line !== '').slice(0, 4)
      const children = []
      if (args !== undefined && typeof args.title === 'string') {
        children.push(h('span', { style: styles.title, title: args.title }, args.title))
      }
      if (text.length > 0) {
        children.push(h('div', { style: styles.summary, key: 'text' }, text.join('\n')))
      }
      return card(t('title.list'), children)
    }

    function FindingCard(props) {
      const t = props.t
      if (props.phase === 'preparing') return runningCard(t)
      const meta = metaOf(props.block)
      if (meta === undefined) {
        if (props.phase === 'start') return runningCard(t)
        return fallbackCard(props.block, t)
      }
      if (meta.action === 'list') return listCard(meta, t)
      return singleCard(meta, t)
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en, ja }), 'cognitive-findings: dictionaries')
        for (const key of ['finding_add', 'finding_list', 'finding_update', 'finding_resolve']) {
          ctx.slots.inject('tool.call.toolview', () => ctx.slots.register(
            { name: 'tool.call.toolview', key, locale: NS },
            FindingCard,
          ))
        }
      },
    }
  },
})
