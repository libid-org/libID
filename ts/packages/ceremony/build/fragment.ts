import { MAX_NAVIGATION_FRAGMENT_CHARS } from '../src/ccdp/limits.ts'
import { messages } from '../src/ccdp/uiMessages.ts'

// A document hands its launch fragment to the bundled entry through one window property: an
// inline classic script captures it before any module runs, and the entry consumes it once.
const property = '__libidCeremonyFragment'

/** Say on the pre-rendered page that it cannot continue, with no bundled code to rely on. */
const unableToContinue = `const root=document.getElementById('libid-root');if(root){(root.querySelector?.('p')??root).textContent=${JSON.stringify(messages.returnToApplication(messages.unableToContinue))};root.querySelector?.('progress')?.remove()}`

/**
 * Clear the document URL, refuse any query, other path or oversized caller fragment, keep the
 * captured fragment. A single `@libid/popup` continuity envelope (`#!libid-popup-claim=<64hex>`)
 * is excluded from the caller fragment bound and unwrapped by `currentWindow` before CCDP parsing
 * (pinned to `ts/packages/popup/src/keeper.ts` in `fragment.test.ts`).
 */
export const captureFragment = (path: string) =>
  `(()=>{const query=location.search,fragment=location.hash,path=location.pathname;history.replaceState(null,'',path);const payload=fragment.replace(/^#!libid-popup-claim=[0-9a-f]{64}(?:&|$)/,'#');if(query||path!==${JSON.stringify(path)}||payload.length>${MAX_NAVIGATION_FRAGMENT_CHARS}){${unableToContinue}return}Object.defineProperty(window,'${property}',{value:fragment,configurable:true})})()`

/**
 * Load the entry's chunk. If that fails, nothing bundled is left to run: drop the fragment, then
 * fail and close the page as `failView` does. The Application sees the window close, except while
 * the port keeper holds its port, after an isolation hop.
 */
export const importEntry = (chunk: string) =>
  `import(${JSON.stringify(chunk)}).catch(()=>{delete window.${property};${unableToContinue}root?.append(Object.assign(document.createElement('button'),{type:'button',className:'libid-close',textContent:${JSON.stringify(messages.closeTab)},onclick:()=>window.close()}));window.close()})`

/** Pass the captured fragment to `invoke` once; a Worker realm has no window and no fragment. */
export const consumeFragment = (invoke: string) =>
  `if(typeof window!=='undefined'&&Object.hasOwn(window,'${property}')){const fragment=window.${property};delete window.${property};void ${invoke}(fragment)}`
