import { ArrowLeft, X } from 'lucide-react'
import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'

export function UsageDialog({ title, subtitle, children, onClose, onBack, busy = false, wide = false, headerActions }: {
  title: ReactNode; subtitle?: ReactNode; children: ReactNode; onClose: () => void
  /** When set, Escape and the header back button step up one level instead of closing everything. */
  onBack?: () => void
  busy?: boolean; wide?: boolean; headerActions?: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useLayoutEffect(() => {
    const node = dialog.current
    node?.showModal()
    return () => { node?.close() }
  }, [])
  return (
    <dialog ref={dialog} className={`usage-dialog${wide ? ' wide-dialog' : ''}`}
      aria-labelledby={titleId} onCancel={(event) => {
        event.preventDefault()
        if (!busy) (onBack ?? onClose)()
      }}>
      <div className="dialog-frame">
        <header className="dialog-header">
          <div className="dialog-header-actions">
            {headerActions}
            <button className="icon-button dialog-close" type="button" aria-label="关闭弹窗"
              title={onBack ? '关闭' : '关闭 (Esc)'}
              disabled={busy} onClick={onClose}><X size={16} aria-hidden="true" /></button>
          </div>
          <div className="dialog-title-row">
            {onBack && (
              <button type="button" className="icon-button dialog-back" aria-label="返回上一层" title="返回 (Esc)"
                disabled={busy} onClick={onBack}><ArrowLeft size={16} aria-hidden="true" /></button>
            )}
            <h2 id={titleId}>{title}</h2>
          </div>
          {subtitle && <p>{subtitle}</p>}
        </header>
        {children}
      </div>
    </dialog>
  )
}
