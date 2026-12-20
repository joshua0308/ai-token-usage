const form = document.getElementById('settings-form')
const fields = document.getElementById('refresh-settings')
const status = document.getElementById('settings-status')

async function request(options) {
  const response = await fetch('/api/settings', options)
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || 'Settings request failed.')
  return result
}

async function loadSettings() {
  try {
    const values = await request()
    for (const [name,value] of Object.entries(values)) form.elements[name].value = value
    fields.disabled = false
    status.textContent = ''
  } catch {
    status.textContent = 'Could not load settings. Reload the page to try again.'
  }
}
form.onsubmit = async event => {
  event.preventDefault()
  const values = Object.fromEntries([...new FormData(form)].map(([name,value]) => [name,Number(value)]))
  fields.disabled = true
  status.textContent = 'Saving…'
  try {
    await request({
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify(values)
    })
    status.textContent = 'Settings saved.'
  } catch (error) {
    status.textContent = error.message
  } finally {
    fields.disabled = false
  }
}
loadSettings()
