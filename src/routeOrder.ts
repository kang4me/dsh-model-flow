type Row = { offsetTop: number; offsetHeight: number }

// Use layout coordinates, not the transforms applied to neighbours during preview.
export function insertionGap(rows: ArrayLike<Row>, pointer: number, drag?: { source: number; top: number }) {
  const up = drag && drag.top < rows[drag.source].offsetTop
  const edge = drag ? drag.top + (up ? 0 : rows[drag.source].offsetHeight) : pointer
  // The leading edge crosses 60% of the target row. Group sorting still uses the pointer.
  const fraction = drag ? (up ? 0.4 : 0.6) : 0.5
  let low = 0, high = rows.length
  while (low < high) {
    const mid = (low + high) >>> 1
    const row = rows[mid]
    const threshold = row.offsetTop + row.offsetHeight * fraction
    if (up ? edge <= threshold : edge < threshold) high = mid
    else low = mid + 1
  }
  return low
}
