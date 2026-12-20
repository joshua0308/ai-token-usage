const $ = id => document.getElementById(id)
function choose(group, value) {
  for (const button of group.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.value === value))
  }
}
const valueOf = id => $(id).querySelector('[aria-pressed="true"]').dataset.value
for (const group of document.querySelectorAll('.segments')) {
  group.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button || button.getAttribute('aria-pressed') === 'true') return
    choose(group, button.dataset.value)
    group.dispatchEvent(new Event('change'))
  })
}
const divider = $('session-divider')
const sessionSplit = divider.parentElement
const sessionSidebar = sessionSplit.querySelector('aside')
const widthSetting = 'session-panel-width'
const savedWidth = Number(localStorage.getItem(widthSetting))
if (savedWidth > 0 && savedWidth < 100) sessionSplit.style.setProperty('--session-width', savedWidth + '%')
function updateDivider() {
  if (!divider.offsetWidth) return
  const width = sessionSplit.clientWidth
  divider.setAttribute('aria-valuemin', Math.round(300 / width * 100))
  divider.setAttribute('aria-valuemax', Math.round((width - 380) / width * 100))
  divider.setAttribute('aria-valuenow', Math.round(sessionSidebar.offsetWidth / width * 100))
}
function resizeSessionPanels(pixels) {
  const width = sessionSplit.clientWidth
  const clamped = Math.max(300, Math.min(width - 380, pixels))
  const percentage = clamped / width * 100
  sessionSplit.style.setProperty('--session-width', percentage + '%')
  updateDivider()
  return percentage
}
new ResizeObserver(updateDivider).observe(sessionSplit)
let dividerOffset = 0
divider.onpointerdown = event => {
  if (event.button !== 0) return
  divider.focus({preventScroll:true})
  dividerOffset = event.clientX - sessionSplit.getBoundingClientRect().left - sessionSidebar.offsetWidth
  divider.setPointerCapture(event.pointerId)
  divider.classList.add('dragging')
  sessionSplit.classList.add('resizing')
}
divider.onpointermove = event => {
  if (!divider.hasPointerCapture(event.pointerId)) return
  resizeSessionPanels(event.clientX - sessionSplit.getBoundingClientRect().left - dividerOffset)
}
divider.onlostpointercapture = () => {
  divider.classList.remove('dragging')
  sessionSplit.classList.remove('resizing')
  localStorage.setItem(widthSetting, sessionSidebar.offsetWidth / sessionSplit.clientWidth * 100)
}
divider.onkeydown = event => {
  const widths = {ArrowLeft:sessionSidebar.offsetWidth - 24, ArrowRight:sessionSidebar.offsetWidth + 24,
    Home:0, End:sessionSplit.clientWidth}
  if (!Object.hasOwn(widths, event.key)) return
  event.preventDefault()
  localStorage.setItem(widthSetting, resizeSessionPanels(widths[event.key]))
}
const palette = ['#246c9b', '#4b8f84', '#7d5fa4', '#bb774a', '#687a95', '#917238', '#4777bd', '#b25c76']
const compactionColor = '#624781'
const costColor = '#a34721'
const number = new Intl.NumberFormat()
const compact = new Intl.NumberFormat(undefined, {notation:'compact', maximumFractionDigits:1})
const usd = new Intl.NumberFormat('en-US', {style:'currency', currency:'USD', maximumFractionDigits:4})
const shortDate = new Intl.DateTimeFormat(undefined, {month:'short', day:'numeric'})
const sum = values => (values || []).reduce((a,b) => a+b, 0)
const element = (tag, text, className) => {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className) node.className = className
  return node
}
let data = {sessions:[], daily:[], buckets:[], loading:true}
let selected = null
let detail = null
let detailError = ''
let overviewError = ''
let renderedList = ''
let sessionSort = 'end'
let sessionSortDirection = -1
for (const button of $('session-list').querySelectorAll('[data-sort]')) {
  button.onclick = () => {
    const key = button.dataset.sort
    sessionSortDirection = key === sessionSort ? -sessionSortDirection : -1
    sessionSort = key
    drawList()
  }
}
let chartRefreshSeconds = 2
let cumulativeCost = false
const zooms = new Map()
const observers = new Map()

function localDate(key) { return new Date(key + 'T12:00:00') }
function dateKey(date) {
  return [date.getFullYear(), String(date.getMonth()+1).padStart(2,'0'), String(date.getDate()).padStart(2,'0')].join('-')
}
function periodStart(date, period) {
  const result = new Date(date)
  if (period === 'Weekly') result.setDate(result.getDate() - (result.getDay()+6)%7)
  if (period === 'Monthly') result.setDate(1)
  return result
}

function calendarGroups(rows, period, range, end = new Date()) {
  const dates = rows.map(row => row.at).sort()
  if (!dates.length) return []
  if (dates.at(-1) > dateKey(end)) end.setTime(+localDate(dates.at(-1)))
  const start = range ? new Date(end) : localDate(dates[0])
  if (range) start.setDate(start.getDate() - range + 1)
  const groups = new Map()
  for (const date = periodStart(start, period); dateKey(date) <= dateKey(end);) {
    const key = dateKey(date)
    groups.set(key, {label:key, tick:period === 'Monthly' ? date.toLocaleDateString(undefined,{month:'short',year:'2-digit'}) : shortDate.format(date), rows:[]})
    if (period === 'Monthly') date.setMonth(date.getMonth()+1)
    else date.setDate(date.getDate() + (period === 'Weekly' ? 7 : 1))
  }
  for (const row of rows) {
    if (row.at < dateKey(start)) continue
    groups.get(dateKey(periodStart(localDate(row.at), period)))?.rows.push(row)
  }
  return [...groups.values()]
}

function withinRange(timestamp, days) {
  const start = periodStart(new Date(), 'Daily')
  start.setHours(0,0,0,0)
  start.setDate(start.getDate()-days+1)
  return new Date(timestamp) >= start
}

function detailGroups() {
  const period = valueOf('session-period')
  const range = Number(valueOf('session-range'))
  const events = (detail?.events || []).filter(row => !range || withinRange(row.at, range))
  const compactions = (detail?.compactions || []).filter(at => !range || withinRange(at, range))
  if (['Daily','Weekly','Monthly'].includes(period)) {
    const rows = [
      ...events.map(row => ({...row, at:dateKey(new Date(row.at))})),
      ...compactions.map(at => ({at:dateKey(new Date(at)), compaction:at}))
    ]
    return calendarGroups(rows, period, 0,
      rows.length ? localDate(rows.map(row => row.at).sort().at(-1)) : new Date())
      .map(group => ({
        ...group,
        rows:group.rows.filter(row => !row.compaction),
        compactions:group.rows.filter(row => row.compaction).map(row => row.compaction)
      }))
  }
  const groups = events.map((row,index) => ({
    label:'Event ' + (index+1),
    tick:new Date(row.at).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}),
    rows:[row],
    compactions:[],
    compactionEdges:new Set()
  }))
  if (!groups.length && compactions.length) {
    return [{label:'Session compactions', tick:'', rows:[], compactions}]
  }
  for (const at of compactions) {
    const next = events.findIndex(row => row.at >= at)
    const group = groups[next < 0 ? groups.length - 1 : next]
    group.compactions.push(at)
    group.compactionEdges.add(next < 0 ? 1 : 0)
  }
  return groups
}

function chart(id, groups, grouping, empty) {
  const root = $(id)
  observers.get(id)?.disconnect()
  root.replaceChildren()
  if (!groups.length) {
    root.append(element('p', empty))
    return
  }
  const cumulative = cumulativeCost
  const tokenBreakdown = grouping === 'Token type'
  const eventBreakdown = grouping === 'Event type'
  const category = row => eventBreakdown ? row.event_type || 'Unclassified event' : row.model
  const rows = groups.flatMap(group => group.rows)
  const names = !tokenBreakdown ? [...new Set(rows.map(category))].sort() :
    data.buckets.filter((_, i) => rows.some(row => row.tokens[i]))
  const colors = names.map((_, i) => palette[i % palette.length])
  let total = 0, cost = 0, missing = 0
  const allPoints = groups.map(group => {
    const values = names.map(() => 0)
    let tokens = 0, dollars = 0, unpriced = 0
    for (const row of group.rows) {
      tokens += sum(row.tokens)
      dollars += sum(row.costs)
      unpriced += row.unpriced ?? (row.costs === null ? sum(row.tokens) : 0)
      const amounts = row.tokens
      if (!tokenBreakdown) {
        const index = names.indexOf(category(row))
        values[index] += sum(amounts)
      } else {
        names.forEach((name,i) => {
          const index = data.buckets.indexOf(name)
          values[i] += amounts?.[index] || 0
        })
      }
    }
    total += tokens
    cost += dollars
    missing += unpriced
    return {...group, values,
      tokens, dollars, unpriced, plottedCost: cumulative ? cost : dollars}
  })
  const zoom = zooms.get(id)
  const first = zoom ? allPoints.findIndex(point => point.label === zoom.first) : -1
  const last = zoom ? allPoints.findIndex(point => point.label === zoom.last) : -1
  const isZoomed = first >= 0 && last >= first
  const points = isZoomed ? allPoints.slice(first,last+1) : allPoints
  if (zoom && !isZoomed) zooms.delete(id)
  const totals = element('div', undefined, 'totals')
  for (const [value, label] of [[number.format(total), 'Tokens'],
    [missing && missing === total ? 'Unavailable' : usd.format(cost), 'Estimated API cost']]) {
    const item = element('span', label)
    item.prepend(element('strong', value))
    totals.append(item)
  }
  const header = element('div', undefined, 'chart-header')
  header.append(totals)
  if (isZoomed) {
    const reset = element('button', 'Reset zoom', 'reset-zoom')
    reset.type = 'button'
    reset.onclick = () => {
      zooms.delete(id)
      redraw()
    }
    header.append(reset)
  }
  root.append(header)
  if (missing) root.append(element('p', number.format(missing) + ' tokens without a price. Cost includes priced usage.', 'notice'))
  const plot = element('div', undefined, 'plot')
  const canvas = element('canvas')
  canvas.tabIndex = 0
  canvas.setAttribute('aria-label', 'Usage and cost chart. Drag to zoom, use arrow keys to inspect periods, or Escape to reset zoom.')
  const tip = element('div', undefined, 'tip')
  tip.hidden = true
  tip.setAttribute('role','status')
  plot.append(canvas, tip)
  root.append(plot)
  const legend = element('div', undefined, 'legend')
  const legendNames = [...names, cumulative ? 'Cumulative API cost' : 'Estimated API cost']
  for (const [i,name] of legendNames.entries()) {
    const item = element('span', name)
    const swatch = element('i', undefined, 'swatch')
    swatch.style.background = colors[i] || costColor
    item.prepend(swatch)
    legend.append(item)
  }
  if (points.some(point => point.compactions?.length)) {
    const item = element('span', 'Compaction')
    const swatch = element('i', undefined, 'swatch')
    swatch.style.cssText = 'border-top: 2px dashed ' + compactionColor + '; border-radius: 0; height: 0'
    item.prepend(swatch)
    legend.append(item)
  }
  const footer = element('div', undefined, 'chart-footer')
  footer.append(legend)
  const control = element('label', undefined, 'cumulative')
  const checkbox = element('input')
  checkbox.type = 'checkbox'
  checkbox.id = id + '-cumulative'
  checkbox.checked = cumulativeCost
  checkbox.onchange = () => {
    cumulativeCost = checkbox.checked
    drawUsage()
    drawDetail()
    $(checkbox.id)?.focus({preventScroll:true})
  }
  control.append(checkbox, document.createTextNode('Cumulative cost'))
  footer.append(control)
  root.append(footer)

  let selectedPoint = -1, left = 0, step = 0
  let drag = null
  function redraw() {
    if (id === 'usage-chart') drawUsage()
    else drawDetail()
    $(id).querySelector('canvas')?.focus({preventScroll:true})
  }
  function pointAt(x) {
    return Math.max(0, Math.min(points.length-1, Math.floor((x-left)/step)))
  }
  function draw() {
    const width = canvas.clientWidth, height = canvas.clientHeight
    if (!width) return
    const dpr = window.devicePixelRatio || 1
    canvas.width = width*dpr
    canvas.height = height*dpr
    const ctx = canvas.getContext('2d')
    ctx.scale(dpr,dpr)
    left = 61
    const right = width - 64
    const top = 27, bottom = height-29
    step = (right-left)/points.length
    const upper = Math.max(1, ...points.map(p => sum(p.values)))
    const upperCost = Math.max(.0001, ...points.map(p => p.plottedCost))
    const y = (value,max) => bottom - (bottom-top)*value/max
    ctx.font = '11px system-ui'
    ctx.fillStyle = '#526575'
    ctx.fillText('Tokens', 4, 12)
    ctx.fillText('USD', right+7, 12)
    for (let i=0;i<=4;i++) {
      const py = y(i,4)
      ctx.strokeStyle = '#e0e8ee'
      ctx.beginPath(); ctx.moveTo(left,py); ctx.lineTo(right,py); ctx.stroke()
      ctx.fillStyle = '#526575'
      ctx.fillText(compact.format(upper*i/4), 4, py+4)
      ctx.fillText(usd.format(upperCost*i/4),right+7,py+4)
    }
    const stride = Math.max(1, Math.ceil(83/step))
    points.forEach((point,i) => {
      const x = left + step*(i+.5)
      const bar = Math.min(step*.76, 68)
      if (i === selectedPoint) {
        ctx.fillStyle = '#eaf1f5'
        ctx.fillRect(x-step/2,top,step,bottom-top)
      }
      let base = 0
      point.values.forEach((v,j) => {
        ctx.fillStyle = colors[j]
        ctx.fillRect(x-bar/2, y(base+v,upper), Math.max(.7,bar), y(base,upper)-y(base+v,upper))
        base += v
      })
      if (i%stride === 0) {
        ctx.fillStyle = '#526575'
        ctx.fillText(point.tick, Math.max(left, Math.min(x-ctx.measureText(point.tick).width/2,right-ctx.measureText(point.tick).width)), height-8)
      }
    })
    ctx.lineWidth = 2
    ctx.strokeStyle = costColor
    ctx.beginPath()
    let previous = null
    points.forEach((p,i) => {
      if (!cumulative && p.unpriced && p.unpriced === p.tokens) {
        previous = null
        return
      }
      const x = left+step*(i+.5), py = y(p.plottedCost,upperCost)
      if (previous) {
        const midpoint = (previous.x+x)/2
        ctx.bezierCurveTo(midpoint,previous.y,midpoint,py,x,py)
      } else {
        ctx.moveTo(x,py)
      }
      previous = {x,y:py}
    })
    ctx.stroke()
    ctx.save()
    ctx.strokeStyle = compactionColor
    ctx.lineWidth = 2
    ctx.setLineDash([5, 4])
    points.forEach((point, i) => {
      if (!point.compactions?.length) return
      for (const offset of point.compactionEdges || [.5]) {
        const x = left + step * (i + offset)
        ctx.beginPath()
        ctx.moveTo(x, top)
        ctx.lineTo(x, bottom)
        ctx.stroke()
        ctx.save()
        ctx.translate(x, top + 8)
        ctx.rotate(Math.PI / 2)
        ctx.setLineDash([])
        ctx.font = '600 11px system-ui'
        ctx.textBaseline = 'middle'
        ctx.lineWidth = 3
        ctx.strokeStyle = '#fff'
        ctx.fillStyle = compactionColor
        ctx.strokeText('Compaction', 0, 0)
        ctx.fillText('Compaction', 0, 0)
        ctx.restore()
      }
    })
    ctx.restore()
    if (drag) {
      const from = Math.min(pointAt(drag.start), pointAt(drag.end))
      const to = Math.max(pointAt(drag.start), pointAt(drag.end))
      const x = left + from * step
      const width = (to - from + 1) * step
      ctx.fillStyle = 'rgba(36,108,155,.22)'
      ctx.fillRect(x, top, width, bottom-top)
      ctx.strokeStyle = '#246c9b'
      ctx.lineWidth = 1
      ctx.strokeRect(x, top, width, bottom-top)
    }
  }
  function inspect(i) {
    selectedPoint = i
    tip.hidden = i < 0
    if (i >= 0) {
      const p = points[i]
      const lines = [p.label, number.format(p.tokens) + ' tokens',
        ...p.values.flatMap((v,j) => v ? [names[j] + ': ' + number.format(v)] : [])]
      if (id === 'session-chart') {
        const estimate = p.unpriced && p.unpriced === p.tokens ? 'Unavailable' : usd.format(p.dollars)
        lines.splice(2, 0, 'Estimated cost: ' + estimate)
        const events = new Map()
        const tools = new Set()
        for (const row of p.rows) {
          const kind = row.event_type || 'Unclassified event'
          events.set(kind, (events.get(kind) || 0) + 1)
          for (const tool of row.follow_up_tools || []) tools.add(tool)
        }
        for (const [kind,count] of events) {
          lines.push(p.rows.length > 1 ? kind + ' × ' + number.format(count) : kind)
        }
        const prompts = [...new Set(p.rows.map(row => row.prompt_preview).filter(Boolean))]
        for (const prompt of prompts.slice(0,2)) lines.push('Prompt: ' + prompt)
        if (prompts.length > 2) lines.push('+' + number.format(prompts.length - 2) + ' more prompt previews')
        for (const at of p.compactions || []) {
          lines.push('Compaction: ' + new Date(at).toLocaleString())
        }
        if (tools.size) lines.push('Tools: ' + [...tools].join(', '))
      }
      if (p.unpriced) lines.push(number.format(p.unpriced) + ' unpriced tokens')
      tip.textContent = lines.join('\n')
      tip.style.top = '22px'
      tip.style.left = Math.max(0,Math.min(left+step*(i+1),canvas.clientWidth-tip.offsetWidth))+'px'
    }
    draw()
  }
  canvas.onpointerdown = event => {
    if (event.button !== 0 || points.length < 2 || event.offsetX < left ||
        event.offsetX > left+step*points.length) return
    drag = {start:event.offsetX, end:event.offsetX}
    canvas.setPointerCapture(event.pointerId)
    inspect(-1)
  }
  canvas.onpointermove = event => {
    if (drag) {
      drag.end = event.offsetX
      draw()
      return
    }
    const i = Math.floor((event.offsetX-left)/step)
    const next = i >= 0 && i < points.length ? i : -1
    if (next !== selectedPoint) inspect(next)
  }
  canvas.onpointerup = event => {
    if (!drag) return
    const start = drag.start
    drag = null
    if (Math.abs(event.offsetX-start) < 5) {
      inspect(pointAt(event.offsetX))
      return
    }
    const from = Math.min(pointAt(start),pointAt(event.offsetX))
    const to = Math.max(pointAt(start),pointAt(event.offsetX))
    zooms.set(id, {first:points[from].label, last:points[to].label})
    redraw()
  }
  canvas.onlostpointercapture = () => {
    if (!drag) return
    drag = null
    draw()
  }
  canvas.onpointerleave = () => { if (!drag) inspect(-1) }
  canvas.onblur = () => inspect(-1)
  canvas.onkeydown = event => {
    if (event.key === 'Escape' && zooms.delete(id)) {
      event.preventDefault()
      redraw()
      return
    }
    if (!['ArrowLeft','ArrowRight'].includes(event.key)) return
    event.preventDefault()
    inspect(Math.min(points.length-1,Math.max(0, selectedPoint+(event.key === 'ArrowRight' ? 1 : -1))))
  }
  const observer = new ResizeObserver(draw)
  observer.observe(canvas)
  observers.set(id, observer)
  draw()
}

function drawUsage() {
  chart('usage-chart',calendarGroups(data.daily,valueOf('period'),Number(valueOf('range'))),valueOf('usage-group'),
    data.loading ? 'Reading Codex logs…' : overviewError || 'No recorded usage.')
}
function drawList() {
  const query = $('search').value.trim().toLowerCase()
  const list = $('session-rows')
  const matches = data.sessions.filter(s => [s.title,s.project,s.id].some(value => value.toLowerCase().includes(query)))
  const signature = JSON.stringify([query, sessionSort, sessionSortDirection, matches])
  if (signature === renderedList) return
  renderedList = signature
  for (const button of $('session-list').querySelectorAll('[data-sort]')) {
    const header = button.closest('th')
    const active = button.dataset.sort === sessionSort
    if (active) header.setAttribute('aria-sort', sessionSortDirection === 1 ? 'ascending' : 'descending')
    else header.removeAttribute('aria-sort')
    button.lastElementChild.textContent = active ? (sessionSortDirection === 1 ? '↑' : '↓') : ''
  }
  matches.sort((a,b) => {
    const left = sessionSort === 'end' ? Date.parse(a.end) : a[sessionSort]
    const right = sessionSort === 'end' ? Date.parse(b.end) : b[sessionSort]
    if (!Number.isFinite(left)) return Number.isFinite(right) ? 1 : 0
    if (!Number.isFinite(right)) return -1
    return sessionSortDirection * (left - right)
  })
  list.replaceChildren()
  for (const session of matches) {
    const button = element('button', undefined, 'session')
    const row = element('tr', undefined, 'session-row')
    row.dataset.sessionId = session.id
    button.setAttribute('aria-current', String(session.id === selected))
    button.title = session.title
    const date = session.end ? shortDate.format(new Date(session.end)) : ''
    const metadata = element('small', undefined, 'session-row-meta')
    if (session.project) {
      const temporary = session.workspace_kind === 'temporary'
      const badge = element('span', session.project,
        'workspace-badge ' + (temporary ? 'temporary' : 'directory'))
      badge.title = temporary ? 'Temporary workspace' : 'Working directory'
      metadata.append(badge)
    }
    button.append(element('strong',session.title))
    if (metadata.childElementCount) button.append(metadata)
    const title = element('td')
    title.append(button)
    const used = element('td', date)
    if (date) used.title = new Date(session.end).toLocaleString()
    const tokens = element('td', compact.format(session.tokens))
    tokens.title = number.format(session.tokens) + ' tokens'
    const cost = element('td', session.estimated_cost == null ? '—' : usd.format(session.estimated_cost))
    if (session.unpriced_tokens) {
      cost.title = number.format(session.unpriced_tokens) + ' tokens without a price'
      if (session.estimated_cost != null) cost.append('*')
    }
    row.append(title, used, tokens, cost, element('td', number.format(session.event_count ?? 0)))
    button.onclick = () => {
      if (selected === session.id && detail?.id === session.id) return
      selected = session.id
      zooms.delete('session-chart')
      for (const row of list.querySelectorAll('.session')) {
        row.setAttribute('aria-current', String(row === button))
      }
      loadDetail()
    }
    row.onclick = event => {
      if (!event.target.closest('button')) button.click()
    }
    list.append(row)
  }
  if (!matches.length) {
    const row = element('tr')
    const cell = element('td', data.loading ? 'Reading Codex logs…' : 'No matching sessions.', 'notice')
    cell.colSpan = 5
    row.append(cell)
    list.append(row)
  }
}
function counts(label, items) {
  const section = element('section')
  section.append(element('h3',label))
  const sorted = Object.entries(items).sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0]))
  if (!sorted.length) section.append(element('p','None recorded','notice'))
  for (const [name,value] of sorted) {
    const row = element('div',undefined,'break-row')
    const meter = element('meter')
    meter.setAttribute('aria-label',name)
    meter.max = sorted[0][1]
    meter.value = value
    row.append(element('span',name),element('strong',number.format(value)),meter)
    section.append(row)
  }
  return section
}
function drawDetail() {
  $('session-title').textContent = detail?.title || 'Select a session'
  $('session-meta').textContent = detail ? [detail.agent,detail.project,detail.start && new Date(detail.start).toLocaleString()].filter(Boolean).join(' / ') : ''
  chart('session-chart',detailGroups(),valueOf('session-group'),
    detailError || (detail ? 'No recorded usage in this range.' : selected ? 'Loading session…' : 'Choose a session to see its usage.'))
  const root = $('breakdown')
  root.replaceChildren()
  if (detail) {
    const grid = element('div',undefined,'break-grid')
    grid.append(counts('Conversation items',detail.messages), counts('Tool calls by name',detail.tools))
    root.append(element('h3','Message breakdown'),grid)
  }
}
async function get(path) {
  const response = await fetch(path)
  if (!response.ok) throw new Error('Request failed')
  return response.json()
}
async function loadDetail() {
  const id = selected
  try {
    const latest = await get('/api/session/'+encodeURIComponent(id))
    if (selected !== id) return
    if (JSON.stringify(latest) !== JSON.stringify(detail)) { detail = latest; detailError = ''; drawDetail() }
  } catch {
    if (selected === id && detail?.id !== id) {
      detail = null
      detailError = 'Could not load this session.'
      drawDetail()
    }
  }
}
async function refresh() {
  try {
    const update = await get('/api/overview')
    chartRefreshSeconds = update.chart_refresh_seconds
    const usageChanged = update.loading !== data.loading ||
      JSON.stringify(update.daily) !== JSON.stringify(data.daily)
    data = update
    overviewError = ''
    $('status').textContent = data.loading ? 'Reading Codex logs…' :
      'Codex / ' + number.format(data.sessions.length) + ' sessions' + (data.issues ? ' / '+data.issues+' unreadable logs' : '')
    if (usageChanged) drawUsage()
    if (!selected && data.sessions.length) selected = data.sessions[0].id
    drawList()
    if (selected) await loadDetail()
  } catch {
    overviewError = 'Could not connect to the local server.'
    $('status').textContent = overviewError
    if (!data.daily.length) drawUsage()
  } finally {
    setTimeout(refresh, chartRefreshSeconds * 1000)
  }
}
for (const id of ['period','range']) $(id).onchange = () => {
  zooms.delete('usage-chart')
  drawUsage()
}
for (const id of ['session-period','session-range']) $(id).onchange = () => {
  zooms.delete('session-chart')
  drawDetail()
}
for (const view of ['usage','session']) {
  $(view+'-group').onchange = event => {
    const other = view === 'usage' ? 'session' : 'usage'
    const value = valueOf(event.target.id)
    if (value !== 'Event type' && valueOf(other+'-group') !== 'Event type') {
      choose($(other+'-group'), value)
      drawUsage()
      drawDetail()
    } else if (view === 'usage') drawUsage()
    else drawDetail()
  }
}
drawUsage()
drawDetail()
refresh()
