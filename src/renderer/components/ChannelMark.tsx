/**
 * SPEC 030 §2.4 — a channel mark is whatever the signed rule shipped: a base64 PNG or SVG
 * that the main process has already verified. The host keeps no per-brand drawing and never
 * parses a definition as markup, so an icon can only ever arrive here as an image source.
 */
const channelIconDataUrl = /^data:image\/(?:png|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/

export function ChannelMark({ src, color = '#8b93a7', size = 18 }: {
  /** `data:image/png;base64,…` or `data:image/svg+xml;base64,…`, already verified upstream. */
  src?: string
  /** The channel's own accent, used by the placeholder ring only. */
  color?: string
  size?: number
}) {
  if (src && channelIconDataUrl.test(src)) {
    return (
      <img className="channel-mark shrink-0" src={src} width={size} height={size} alt=""
        aria-hidden="true" draggable={false} style={{ flex: 'none', objectFit: 'contain' }} />
    )
  }
  // One neutral placeholder: two arcs that read as a ring at 14px, tinted by the channel color.
  return (
    <svg className="channel-mark shrink-0" data-icon-fallback="true" aria-hidden="true" focusable="false"
      width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={1.7}
      strokeLinecap="round" style={{ flex: 'none' }}>
      <path d="M18.6 15.7a8.2 8.2 0 0 1-13.2 0" />
      <path d="M5.4 8.3a8.2 8.2 0 0 1 13.2 0" />
    </svg>
  )
}
