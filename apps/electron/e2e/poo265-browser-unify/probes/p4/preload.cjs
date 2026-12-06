'use strict'
const { ipcRenderer } = require('electron')
const findAnchor = (n) => (n && n.closest ? n.closest('a[href]') : null)
const report = (kind, e, a) => ipcRenderer.send('p4-click', { kind, href: a.href, trusted: e.isTrusted, isMainFrame: process.isMainFrame, frameUrl: location.href })
window.addEventListener('DOMContentLoaded', () => ipcRenderer.send('p4-hello', { isMainFrame: process.isMainFrame, frameUrl: location.href }))
window.addEventListener('click', (e) => { const a = findAnchor(e.target); if (!a) return; if (e.isTrusted) e.preventDefault(); report('click', e, a) }, true)
window.addEventListener('auxclick', (e) => { const a = findAnchor(e.target); if (!a) return; if (e.isTrusted) e.preventDefault(); report('auxclick', e, a) }, true)
