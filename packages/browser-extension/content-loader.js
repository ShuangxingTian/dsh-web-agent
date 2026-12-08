(async () => {
  const src = chrome.runtime.getURL('dist/content/index.js')
  await import(src)
})()
