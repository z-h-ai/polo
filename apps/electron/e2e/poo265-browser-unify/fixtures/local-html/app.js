window.__fixtureAppReady = true
document.addEventListener('DOMContentLoaded', () => {
  const marker = document.getElementById('js-marker')
  if (marker) marker.textContent = 'app.js 已执行'
})
