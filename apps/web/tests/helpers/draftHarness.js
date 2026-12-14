// Vite resolves the React imports here, unlike a bare import in page.evaluate.
// Run the actual hook through React without mutating private dispatcher state.
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { useDraftSave } from '../../src/hooks/useDraftSave'

export function draftHarness(ownerId) {
  const root = createRoot(document.createElement('div'))
  let actions
  function Harness() {
    actions = useDraftSave(ownerId)
    return null
  }
  flushSync(() => root.render(createElement(Harness)))
  root.unmount()
  return actions
}
