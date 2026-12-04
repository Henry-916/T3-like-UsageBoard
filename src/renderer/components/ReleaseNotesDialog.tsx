import { Fragment, type ReactNode } from 'react'
import { releaseNotes, type ReleaseNote } from '../../shared/releaseNotes'
import { UsageDialog } from './UsageDialog'

type Block =
  | { kind: 'heading'; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'paragraph'; text: string }

/** A deliberately small Markdown subset: headings, bullet lists, bold and inline code. */
function parseBlocks(markdown: string): Block[] {
  const blocks: Block[] = []
  let list: string[] | null = null
  const flush = () => {
    if (list?.length) blocks.push({ kind: 'list', items: list })
    list = null
  }
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (line.startsWith('### ')) {
      flush()
      blocks.push({ kind: 'heading', text: line.slice(4).trim() })
    } else if (line.startsWith('- ')) {
      list ??= []
      list.push(line.slice(2).trim())
    } else if (!line.trim()) {
      flush()
    } else {
      flush()
      blocks.push({ kind: 'paragraph', text: line.trim() })
    }
  }
  flush()
  return blocks
}

function inline(text: string): ReactNode[] {
  const nodes: ReactNode[] = []
  for (const [index, part] of text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).entries()) {
    if (!part) continue
    if (part.startsWith('**') && part.endsWith('**')) {
      nodes.push(<strong key={index}>{part.slice(2, -2)}</strong>)
    } else if (part.startsWith('`') && part.endsWith('`')) {
      nodes.push(<code key={index}>{part.slice(1, -1)}</code>)
    } else {
      nodes.push(<Fragment key={index}>{part}</Fragment>)
    }
  }
  return nodes
}

function blocks(markdown: string, headingLevel: 3 | 4 = 3): ReactNode[] {
  const Heading = `h${headingLevel}` as 'h3' | 'h4'
  return parseBlocks(markdown).map((block, index) => {
    if (block.kind === 'heading') return <Heading key={index}>{inline(block.text)}</Heading>
    if (block.kind === 'list') {
      return <ul key={index}>{block.items.map((item, at) => <li key={at}>{inline(item)}</li>)}</ul>
    }
    return <p key={index}>{inline(block.text)}</p>
  })
}

export function ReleaseNotesDialog({ note, onClose, stacked }: { note: ReleaseNote; onClose: () => void; stacked?: boolean }) {
  const history = releaseNotes.filter((entry) => entry.version !== note.version)
  return (
    <UsageDialog title="更新公告" onClose={onClose} stacked={stacked}>
      <div className="dialog-body release-notes-body">
        <section className="release-notes-entry release-notes-current-entry">
          <header className="release-notes-entry-header">
            <h3 className="release-notes-version">v{note.version}</h3>
            <span className="release-notes-current">当前</span>
          </header>
          <div className="release-notes-markdown">{blocks(note.markdown, 4)}</div>
        </section>
        {history.length > 0 && (
          <div className="release-notes-history">
            {history.map((entry) => (
              <section key={entry.version} className="release-notes-entry">
                <header className="release-notes-entry-header">
                  <h3 className="release-notes-version">v{entry.version}</h3>
                  {entry.date && <time className="release-notes-date" dateTime={entry.date}>{entry.date}</time>}
                </header>
                <div className="release-notes-markdown">{blocks(entry.markdown, 4)}</div>
              </section>
            ))}
          </div>
        )}
      </div>
      <footer className="dialog-footer">
        <button type="button" className="action-button primary-action" onClick={onClose}>知道了</button>
      </footer>
    </UsageDialog>
  )
}
