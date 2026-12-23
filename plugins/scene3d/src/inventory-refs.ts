import { contribute } from '@notrecode/kernel/contribution'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { type Message, messagesList, messagesWatch } from '@notrecode/threads/contracts'
import { Effect } from 'effect'

// Old replies often use a #number in the ID column. Limit the shorthand to inventory tables
// and lists with an explicit inventory heading. Never interpret generic issue numbers as stock.
export function inventoryRefs(text: string): string {
  if (!/#\d/.test(text)) return text
  const lines = text.split('\n')
  let column = -1
  let list = false
  let fence = ''
  return lines.map((line, index) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = ''
      return line
    }
    if (marker) {
      fence = marker
      column = -1
      list = false
      return line
    }
    if (line.includes('|')) {
      const cells = line.split('|')
      if (/^\s*\|?\s*:?-+:?\s*\|[\s|:-]+$/.test(lines[index + 1] ?? '')) {
        const headers = cells.map(cell => cell.trim().toLowerCase().replaceAll('*', ''))
        column = headers.some(h => /^(matériel|objet|article|composant)s?$/.test(h)) &&
          headers.some(h => /^(emplacement|adresse|rangement|lieu)s?$/.test(h))
          ? headers.findIndex(h => /^(id|#|n°)$/.test(h)) : -1
      } else if (column >= 0) {
        const cell = cells[column]
        if (cell) cells[column] = cell.replace(/^(\s*)(?:\*\*|\x60)?#([1-9]\d{0,8})(?:\*\*|\x60)?(\s*)$/, '$1rangement:$2$3')
        return cells.join('|')
      }
      list = false
      return line
    }
    column = -1
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
      return list ? line.replace(/^(\s*(?:[-*+]|\d+[.)])\s+)#([1-9]\d{0,8})\b/, '$1rangement:$2') : line
    }
    if (line.trim()) list = /^(?:#{1,6}\s+|\*\*)?.*(?:inventaire|matériel à sortir|objets à ranger)/i.test(line) &&
      (/^(?:#{1,6}\s+|\*\*)/.test(line) || line.trimEnd().endsWith(':'))
    return line
  }).join('\n')
}

function decorate(message: Message): Message {
  if (message.author.kind !== 'agent') return message
  return { ...message, parts: message.parts.map(part => part._tag === 'Text' ? { ...part, text: inventoryRefs(part.text) } : part) }
}

// Only the timeline's page projection, never history, agent context, or tool results.
export const inventoryPages = [
  whenLoaded(contribute(messagesList).finalize({
    name: 'scene3d-inventory-page',
    map: (page, input) => Effect.succeed(input.view === 'page' ? { ...page, messages: page.messages.map(decorate) } : page),
  })),
  whenLoaded(contribute(messagesWatch).finalize({
    name: 'scene3d-inventory-watch',
    map: (event, input) => Effect.succeed(input.view !== 'page' ? event : event._tag === 'Snapshot'
      ? { ...event, messages: event.messages.map(decorate) }
      : { ...event, message: decorate(event.message) }),
  })),
]
