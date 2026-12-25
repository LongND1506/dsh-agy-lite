/**
 * dsh-agy-lite — composer allowance pill.
 *
 * Reads `/agy-lite/quota` (host-side `agy usage --json`) and shows the weekly
 * remainder for the Gemini and Claude groups; hover lists both the weekly and
 * five-hour buckets, with reset times. Hidden when the route is unavailable.
 */
window.__ModuleLoader__.load({
  id: 'dsh-agy-lite',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useRef, useState } = React
    const h = React.createElement

    function resetText(value) {
      if (typeof value !== 'string' || value.length === 0) return 'unknown reset'
      const at = Date.parse(value)
      if (!Number.isFinite(at)) return value
      return new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
    }

    function weeklyOf(group) {
      const buckets = Array.isArray(group.buckets) ? group.buckets : []
      return buckets.find(bucket => bucket.window === 'weekly') ?? buckets[0]
    }

    function titleOf(groups) {
      const lines = []
      for (const group of groups) {
        for (const bucket of group.buckets ?? []) {
          lines.push(`${group.label} ${bucket.name}: ${Number(bucket.remainingPercent).toFixed(1)}% left · resets ${resetText(bucket.resetAt)}`)
        }
      }
      return `${lines.join('\n')}\nClick to refresh`
    }

    function toneOf(percent) {
      if (!Number.isFinite(percent)) return 'secondary'
      if (percent <= 5) return 'error'
      if (percent <= 20) return 'warn'
      return 'success'
    }

    function pillStyle(tone) {
      return {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '2px 8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 999,
        background: 'var(--dsw-alias-bg-layer-1)',
        color: tone === 'secondary' ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: 11,
        lineHeight: '16px',
        whiteSpace: 'nowrap',
      }
    }

    function dotStyle(tone) {
      const color = tone === 'secondary'
        ? 'var(--dsw-alias-state-idle-primary)'
        : `var(--dsw-alias-state-${tone}-primary)`
      return { width: 6, height: 6, borderRadius: 3, background: color, flex: '0 0 auto' }
    }

    function QuotaPill() {
      const [state, setState] = useState({ kind: 'loading' })
      const [refreshing, setRefreshing] = useState(false)
      const alive = useRef(true)

      const load = useCallback(async (force = false) => {
        try {
          const response = await fetch(`/agy-lite/quota${force ? '?refresh=1' : ''}`, {
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
          })
          if (!response.ok) {
            if (alive.current) {
              setState(response.status === 401 || response.status === 403
                ? { kind: 'error', message: 'The AGY quota route rejected this browser session.' }
                : { kind: 'hidden' })
            }
            return
          }
          const type = response.headers.get('content-type') ?? ''
          if (!type.includes('application/json')) {
            if (alive.current) setState({ kind: 'hidden' })
            return
          }
          const data = await response.json()
          if (alive.current) setState({ kind: 'data', data })
        } catch {
          if (alive.current) setState({ kind: 'hidden' })
        } finally {
          if (alive.current) setRefreshing(false)
        }
      }, [])

      useEffect(() => {
        alive.current = true
        load(false)
        const timer = setInterval(() => load(false), 60 * 1000)
        const onVisible = () => { if (document.visibilityState === 'visible') load(false) }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          alive.current = false
          clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [load])

      if (state.kind === 'error') {
        return h('span', {
          role: 'status',
          title: state.message,
          style: pillStyle('secondary'),
        }, h('span', { style: dotStyle('secondary') }), 'AGY ?')
      }
      if (state.kind !== 'data') return null
      const data = state.data
      if (data.ok !== true || !Array.isArray(data.groups) || data.groups.length === 0) {
        return h('span', {
          role: 'status',
          title: data.error?.message ?? 'Antigravity allowance unavailable',
          style: pillStyle('secondary'),
        }, h('span', { style: dotStyle('secondary') }), 'AGY —')
      }
      const groups = [...data.groups].sort((a, b) => (a.id === 'gemini' ? -1 : b.id === 'gemini' ? 1 : 0))
      const weekly = groups.map(group => ({ group, bucket: weeklyOf(group) })).filter(item => item.bucket !== undefined)
      if (weekly.length === 0) return null
      const lowest = Math.min(...weekly.map(item => Number(item.bucket.remainingPercent)))
      const tone = toneOf(lowest)
      const label = weekly.map(item => `${item.group.label} ${Math.round(Number(item.bucket.remainingPercent))}%`).join(' · ')
      const title = titleOf(groups)
      return h('button', {
        type: 'button',
        role: 'status',
        title,
        'aria-label': title,
        'aria-busy': refreshing ? 'true' : 'false',
        onClick: () => { setRefreshing(true); load(true) },
        style: { ...pillStyle(tone), cursor: 'pointer', opacity: refreshing ? 0.65 : 1 },
      }, h('span', { style: dotStyle(tone) }), h('span', null, label))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'agy-quota',
          order: 3,
          label: 'Antigravity allowance',
        }, QuotaPill))
      },
    }
  },
})
