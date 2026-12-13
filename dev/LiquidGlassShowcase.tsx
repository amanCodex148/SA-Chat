import { useEffect, useState } from 'react'
import { ArrowDownRight, ArrowRight, Check, CircleHelp, ExternalLink, MousePointer2, Sparkles } from 'lucide-react'

import { GlassButton } from '../src/components/liquid-glass/glass-button'
import { GlassPopover, GlassPopoverClose, GlassPopoverContent, GlassPopoverDescription, GlassPopoverTitle, GlassPopoverTrigger } from '../src/components/liquid-glass/glass-popover'

type ActionRecord = { id: number; label: string; time: string }

function readWebGL2(): boolean {
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: false })
  if (!context) return false
  context.getExtension('WEBGL_lose_context')?.loseContext()
  return true
}

export function LiquidGlassShowcase() {
  const [clickCount, setClickCount] = useState(0)
  const [actions, setActions] = useState<ActionRecord[]>([])
  const [popoverState, setPopoverState] = useState('Closed')
  const [webgl2, setWebgl2] = useState<boolean | null>(null)
  useEffect(() => setWebgl2(readWebGL2()), [])

  const recordAction = (label: string) => {
    setClickCount((count) => count + 1)
    setActions((current) => [{ id: Date.now(), label, time: new Date().toLocaleTimeString() }, ...current].slice(0, 4))
  }

  return (
    <main className="showcase-shell">
      <div className="ambient ambient-one" aria-hidden="true" /><div className="ambient ambient-two" aria-hidden="true" />
      <header className="topbar">
        <a className="brand" href="/" aria-label="SA Chat home"><span className="brand-mark">S</span><span><strong>SA Chat</strong><small>Developer playground</small></span></a>
        <span className="dev-badge"><span className="status-dot" /> Development only</span>
      </header>
      <section className="hero">
        <p className="eyebrow"><Sparkles size={14} /> COMPONENT LAB / PHASE 4</p>
        <h1>Liquid Glass,<br /><span>in motion.</span></h1>
        <p className="hero-copy">A hands-on preview of the installed glass controls, isolated from SA Chat’s production interface.</p>
        <div className="runtime-row" aria-live="polite"><span className={`runtime-pill ${webgl2 === null ? 'is-pending' : webgl2 ? 'is-ready' : 'is-fallback'}`}><span className="runtime-indicator" />{webgl2 === null ? 'Checking WebGL2…' : webgl2 ? 'WebGL2 available' : 'CSS glass fallback active'}</span><span className="runtime-note">No WebGL2? Components keep their frosted CSS appearance.</span></div>
      </section>
      <section className="showcase-grid" aria-label="Liquid Glass component examples">
        <article className="glass-panel button-panel">
          <div className="panel-heading"><div><p className="eyebrow">01 / BUTTONS</p><h2>Material & interaction</h2></div><span className="count-chip"><MousePointer2 size={13} /> {clickCount} clicks</span></div>
          <p className="panel-copy">Hover, press, or tap. Every enabled example runs a real click callback.</p>
          <div className="material-comparison">
            <div className="material-tile material-clear"><span className="tile-kicker">CLEAR MATERIAL</span><p>Light bends through a clear surface.</p><GlassButton material="clear" size="md" onClick={() => recordAction('Clear material')}><span className="button-label"><Sparkles size={15} /> Clear button</span></GlassButton></div>
            <div className="material-tile material-tinted"><span className="tile-kicker">TINTED MATERIAL</span><p>The surface takes its tint from the button.</p><GlassButton material="tinted" size="md" className="tinted-sage" onClick={() => recordAction('Tinted material')}><span className="button-label"><ArrowRight size={15} /> Tinted button</span></GlassButton></div>
          </div>
          <div className="subsection-heading"><h3>Button hierarchy</h3><span>Primary · Secondary · Disabled</span></div>
          <div className="button-row"><GlassButton material="tinted" className="primary-button" onClick={() => recordAction('Primary action')}><span className="button-label">Primary action <ArrowRight size={15} /></span></GlassButton><GlassButton material="clear" className="secondary-button" onClick={() => recordAction('Secondary action')}><span className="button-label">Secondary</span></GlassButton><GlassButton material="tinted" disabled className="disabled-button" onClick={() => recordAction('Disabled action')}><span className="button-label">Disabled</span></GlassButton></div>
          <div className="subsection-heading size-heading"><h3>Supported sizes</h3><span>sm · md · lg · xl</span></div>
          <div className="button-row size-row">{(['sm', 'md', 'lg', 'xl'] as const).map((size) => <GlassButton key={size} size={size} material="clear" onClick={() => recordAction(`${size.toUpperCase()} size`)}>{size.toUpperCase()}</GlassButton>)}</div>
          <div className="callback-log" aria-live="polite" aria-label="Recent button callbacks"><div className="log-title"><Check size={14} /> Callback activity</div>{actions.length ? actions.map((action) => <div className="log-entry" key={action.id}><span>{action.label}</span><time>{action.time}</time></div>) : <p>Choose any enabled button to see its callback here.</p>}</div>
        </article>
        <article className="glass-panel popover-panel">
          <div className="panel-heading"><div><p className="eyebrow">02 / POPOVER</p><h2>A surface that unfolds</h2></div><span className="state-chip"><span className={popoverState === 'Open' ? 'state-dot open' : 'state-dot'} />{popoverState}</span></div>
          <p className="panel-copy">Open the popover, try Escape or click outside, then use Tab to move through its actions.</p>
          <div className="popover-stage"><div className="stage-glow" aria-hidden="true" /><GlassPopover onOpenChange={(open) => setPopoverState(open ? 'Open' : 'Closed')}>
            <GlassPopoverTrigger aria-label="Open Liquid Glass actions"><Sparkles size={16} /> Explore actions <ArrowDownRight size={15} /></GlassPopoverTrigger>
            <GlassPopoverContent over="edge" side="bottom" align="center" className="showcase-popover">
              <GlassPopoverTitle>Quick actions</GlassPopoverTitle><GlassPopoverDescription>Choose an action to see it close with a callback.</GlassPopoverDescription>
              <GlassPopoverClose onClick={() => recordAction('Popover: New message')}><span className="action-icon"><ArrowRight size={15} /></span>Start a new message</GlassPopoverClose>
              <GlassPopoverClose onClick={() => recordAction('Popover: Help')}><span className="action-icon"><CircleHelp size={15} /></span>View interaction guide</GlassPopoverClose>
              <GlassPopoverClose variant="solid" onClick={() => recordAction('Popover: Learn more')}><span className="action-icon"><ExternalLink size={15} /></span>Component details</GlassPopoverClose>
            </GlassPopoverContent>
          </GlassPopover></div>
          <div className="behavior-list"><div><span className="behavior-check">✓</span><p><strong>Escape</strong><small>Closes and returns focus to the trigger.</small></p></div><div><span className="behavior-check">✓</span><p><strong>Outside click</strong><small>Dismisses the floating surface.</small></p></div><div><span className="behavior-check">✓</span><p><strong>Keyboard</strong><small>Tab focus enters the actions; use arrows where supported.</small></p></div><div><span className="behavior-check">✓</span><p><strong>Responsive</strong><small>Edge positioning flips when viewport space is limited.</small></p></div></div>
        </article>
      </section>
      <footer className="showcase-footer"><span>Built with SA Chat’s installed Liquid Glass SDK</span><span>Local development preview <span className="footer-separator">·</span> Not included in production build</span></footer>
    </main>
  )
}
