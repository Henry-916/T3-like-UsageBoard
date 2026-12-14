import type { ReactNode } from 'react'
import type { ChannelDefinition } from '../../shared/channelTypes'

/**
 * Host-owned marks, one per `iconKey`. Channel definitions only name a key, so
 * nothing from a definition is ever parsed as markup. Shells stay self
 * contained: the tint and the tile travel with the component so it can sit in
 * the settings page, the limits view or the tray without a stylesheet.
 */
const marks: Record<string, ReactNode> = {
  deepseek: (
    <>
      <path d="M3.9 10.3c1.9-2.5 4.5-3.8 7.6-3.8 4 0 6.9 2.2 6.9 5.1 0 1.6-.9 3-2.4 4" />
      <path d="M6.3 15.7c1.5 1 3.4 1.5 5.5 1.5 2.3 0 4.5-.6 6.1-1.8" />
      <circle cx="9.2" cy="11" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  aliyun: (
    <>
      <path d="M8.9 5.3H6.4a1.9 1.9 0 0 0-1.9 1.9v9.6a1.9 1.9 0 0 0 1.9 1.9h2.5" />
      <path d="M15.1 5.3h2.5a1.9 1.9 0 0 1 1.9 1.9v9.6a1.9 1.9 0 0 1-1.9 1.9h-2.5" />
      <path d="M9.7 12h4.6" />
    </>
  ),
  generic: (
    <>
      <circle cx="12" cy="12" r="7.3" />
      <path d="M12 8.3a3.7 3.7 0 0 1 0 7.4" />
    </>
  )
}

export function ChannelMark({ definition, size = 18 }: { definition: ChannelDefinition; size?: number }) {
  const color = definition.color
  return (
    <span
      className="channel-mark"
      data-icon-key={definition.iconKey}
      aria-hidden="true"
      style={{
        display: 'grid',
        flex: 'none',
        placeItems: 'center',
        width: size,
        height: size,
        borderRadius: Math.max(4, Math.round(size * 0.3)),
        color,
        backgroundColor: `color-mix(in oklab, ${color} 16%, transparent)`,
        boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${color} 30%, transparent)`
      }}
    >
      <svg viewBox="0 0 24 24" width={size * 0.62} height={size * 0.62} fill="none" stroke="currentColor"
        strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" focusable="false">
        {marks[definition.iconKey] ?? marks.generic}
      </svg>
    </span>
  )
}
