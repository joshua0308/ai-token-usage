const table = document.querySelector('.prices')
const body = table.tBodies[0]
const columns = [...table.tHead.rows[0].cells]
const collator = new Intl.Collator(undefined, {numeric:true})

function cellValue(row, column) {
  if (column === 0) return row.cells[0].firstChild.textContent.trim()
  const cell = row.cells[column]
  if (!cell || cell.colSpan > 1) return null
  return Number(cell.textContent.replace(/[^0-9.]/g, ''))
}

for (const [column, header] of columns.entries()) {
  header.querySelector('button').onclick = () => {
    const ascending = header.getAttribute('aria-sort') !== 'ascending'
    const direction = ascending ? 1 : -1
    const rows = [...body.rows].sort((a,b) => {
      const left = cellValue(a, column)
      const right = cellValue(b, column)
      if (left === null || right === null) return (left === null) - (right === null)
      return direction * (column === 0 ? collator.compare(left,right) : left-right)
    })
    for (const other of columns) other.removeAttribute('aria-sort')
    header.setAttribute('aria-sort', ascending ? 'ascending' : 'descending')
    body.append(...rows)
  }
}
