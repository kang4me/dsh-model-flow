import { useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes } from 'react'

// Find the gap before the first row whose midpoint is below the pointer.
// Rows can have different heights, including when an error wraps onto two lines.
function gapAt(list: HTMLOListElement, x: number, y: number) {
  const box = list.getBoundingClientRect()
  if (x < box.left || x >= box.right || y < box.top || y >= box.bottom) return null
  // Hit test the untransformed layout, not the neighbours sliding under the pointer.
  const localY = y - box.top + list.scrollTop
  let low = 0, high = list.children.length
  while (low < high) {
    const mid = (low + high) >>> 1
    const row = list.children[mid] as HTMLElement
    if (localY < row.offsetTop + row.offsetHeight / 2) high = mid
    else low = mid + 1
  }
  return low
}

export function useRouteDrag(move: (from: number, to: number) => void) {
  const listRef = useRef<HTMLOListElement>(null)
  const cancel = useRef<() => void>(undefined)
  const [drag, setDrag] = useState<{ source: number; insert: number | null }>()
  const landing = useRef<{ row: HTMLElement; top: number; shadow?: string }[]>([])
  useEffect(() => () => cancel.current?.(), [])

  // React places keyed rows in their final order. Animate from their exact
  // on-screen positions at release, including any unfinished gap transition.
  useLayoutEffect(() => {
    if (drag || !landing.current.length) return
    const rows = landing.current
    landing.current = []
    for (const { row, top, shadow } of rows) {
      const delta = top - row.getBoundingClientRect().top
      if (!row.isConnected || (!shadow && Math.abs(delta) < 0.5)) continue
      row.animate([
        { transform: 'translateY(' + delta + 'px)', ...(shadow && { boxShadow: shadow, borderRadius: '8px' }) },
        { transform: 'none', ...(shadow && { boxShadow: 'none', borderRadius: '0px' }) },
      ], { id: 'mf-land', duration: shadow ? 210 : 150, easing: 'cubic-bezier(.2,.8,.25,1)' })
    }
  }, [drag])

  function rowClass(i: number) {
    if (!drag) return
    if (i === drag.source) return 'mf-source'
    if (drag.insert === null) return
    if (i > drag.source && i < drag.insert) return 'mf-shift-up'
    if (i < drag.source && i >= drag.insert) return 'mf-shift-down'
  }

  function handleProps(source: number): HTMLAttributes<HTMLSpanElement> {
    return {
      onPointerDown(e) {
        const list = listRef.current
        const handle = e.currentTarget
        if (!list || !e.isPrimary || e.button !== 0 || handle.closest('fieldset:disabled')) return
        e.preventDefault()
        cancel.current?.()
        const row = handle.parentElement!
        const offset = e.clientY - row.getBoundingClientRect().top
        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
        const { pointerId, clientX: startX, clientY: startY } = e
        handle.setPointerCapture(pointerId)
        const listeners = new AbortController()
        const opts = { signal: listeners.signal, capture: true }
        const preview = document.createElement('div')
        preview.className = 'mf-drag-preview'
        preview.setAttribute('aria-hidden', 'true')
        preview.style.cssText = 'position:absolute;pointer-events:none;z-index:5;white-space:nowrap'
        list.closest('main')?.append(preview)
        preview.style.visibility = 'hidden'
        let frame = 0, x = startX, y = startY
        let started = false
        let last: number | null | undefined

        function finish() {
          listeners.abort()
          cancelAnimationFrame(frame)
          if (started && list?.isConnected && !reduced) {
            const box = list.getBoundingClientRect()
            landing.current = []
            for (const item of list.querySelectorAll<HTMLElement>('li')) {
              const rect = item.getBoundingClientRect()
              if (item !== row && (rect.bottom < box.top || rect.top > box.bottom)) continue
              landing.current.push({ row: item, top: rect.top,
                shadow: item === row ? getComputedStyle(item).boxShadow : undefined })
            }
          }
          row.style.removeProperty('--mf-y')
          list?.style.removeProperty('--mf-gap')
          if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
          preview.remove()
          cancel.current = undefined
          setDrag(undefined)
        }
        cancel.current = finish

        function draw() {
          frame = 0
          if (!list || !handle.isConnected) return finish()
          const slot = gapAt(list, x, y)
          const insert = slot === source || slot === source + 1 ? null : slot
          if (insert !== last) {
            last = insert
            setDrag({ source, insert })
            preview.style.visibility = insert === null ? 'hidden' : 'visible'
            if (insert !== null) preview.textContent = '移至第 ' + (insert > source ? insert : insert + 1) + ' 位'
          }
          const box = list.getBoundingClientRect()
          const height = row.offsetHeight
          const top = Math.max(0, Math.min(y - offset - box.top, box.height - height))
          const parent = preview.offsetParent as HTMLElement | null
          if (parent && insert !== null) {
            const bounds = parent.getBoundingClientRect()
            preview.style.left = Math.min(x + 12, box.right - preview.offsetWidth) - bounds.left + parent.scrollLeft + 'px'
            const tipY = top > preview.offsetHeight + 6 ? top - preview.offsetHeight - 5 : top + height + 5
            preview.style.top = box.top + tipY - bounds.top + parent.scrollTop + 'px'
          }
          const edge = Math.min(40, box.height / 4)
          const speed = Math.min(0, y - box.top - edge) + Math.max(0, y - box.bottom + edge)
          const previous = list.scrollTop
          if (speed && slot !== null) list.scrollTop += speed / 3
          const scroll = list.scrollTop
          list.style.setProperty('--mf-gap', height + 'px')
          row.style.setProperty('--mf-y', top + scroll - row.offsetTop + 'px')
          if (scroll !== previous) frame = requestAnimationFrame(draw)
        }

        document.addEventListener('pointermove', event => {
          if (event.pointerId !== pointerId) return
          x = event.clientX
          y = event.clientY
          if (!started && Math.hypot(x - startX, y - startY) < 4) return
          if (!started) {
            for (const animation of list.getAnimations({ subtree: true })) {
              if (animation.id === 'mf-land') animation.cancel()
            }
          }
          started = true
          if (!frame) frame = requestAnimationFrame(draw)
        }, opts)
        document.addEventListener('pointerup', event => {
          if (event.pointerId !== pointerId) return
          const slot = started ? gapAt(list, event.clientX, event.clientY) : null
          finish()
          if (slot !== null && slot !== source && slot !== source + 1)
            move(source, slot > source ? slot - 1 : slot)
        }, opts)
        handle.addEventListener('lostpointercapture', finish, opts)
        handle.addEventListener('pointercancel', finish, opts)
        window.addEventListener('blur', finish, { signal: listeners.signal })
        document.addEventListener('keydown', event => {
          if (event.key === 'Escape') { event.stopPropagation(); finish() }
        }, opts)
      },
    }
  }

  return { listRef, handleProps, rowClass, source: drag?.source ?? null }
}
