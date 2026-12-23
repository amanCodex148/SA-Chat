import { useId } from 'react'
import { Cpu, Layers, Leaf, Lock, RotateCcw, ShieldCheck } from 'lucide-react'
import {
  clampStartupProgress,
  getLoadingScreenTheme,
  type LoadingScreenThemeId,
  STARTUP_STAGE_META,
  type StartupStage,
} from '../loadingScreenThemes'

export type DynamicLoadingScreenProps = {
  themeId: LoadingScreenThemeId
  stage: StartupStage
  progress?: number
  statusMessage?: string
  errorMessage?: string
  onRetry?: () => void
  onSignOut?: () => void
  isPreview?: boolean
}

const RING_RADIUS = 104
const CENTER = 128
const TOTAL_TICKS = 64
const CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

export function DynamicLoadingScreen({
  themeId,
  stage,
  progress,
  statusMessage,
  errorMessage,
  onRetry,
  onSignOut,
  isPreview = false,
}: DynamicLoadingScreenProps) {
  const gradientPrefix = useId().replace(/:/g, '')
  const theme = getLoadingScreenTheme(themeId)
  const meta = STARTUP_STAGE_META[stage]
  const pct = clampStartupProgress(progress ?? meta.progress, stage)
  const activeTickCount = Math.round((pct / 100) * TOTAL_TICKS)

  // Orbit particle position starting from 12 o'clock (-90deg) going clockwise
  const angleRad = ((pct / 100) * 360 - 90) * (Math.PI / 180)
  const dotX = CENTER + RING_RADIUS * Math.cos(angleRad)
  const dotY = CENTER + RING_RADIUS * Math.sin(angleRad)
  const dashOffset = CIRCUMFERENCE * (1 - pct / 100)

  const securityActive = meta.activePill === 'security' || meta.activePill === 'all' || meta.order >= 2
  const integrityActive = meta.activePill === 'integrity' || meta.activePill === 'all' || meta.order >= 4
  const initActive = meta.activePill === 'initialization' || meta.activePill === 'all' || meta.order >= 0

  return (
    <main
      className="dls-root"
      data-loading-theme={theme.id}
      data-loading-stage={stage}
      data-loading-preview={isPreview ? 'true' : 'false'}
      role={isPreview ? 'region' : 'status'}
      aria-live={stage === 'error' ? 'assertive' : 'polite'}
      aria-label={`${meta.headingLead} ${meta.headingAccent} (${pct}%)`}
    >
      {/* Layered flowing edge waves */}
      <div className="dls-waves" aria-hidden="true">
        <svg className="dls-wave dls-wave-top" viewBox="0 0 600 420" fill="none">
          <defs>
            <linearGradient id={`${gradientPrefix}-wt1`} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="var(--dls-accent)" stopOpacity="0.46" />
              <stop offset="55%" stopColor="var(--dls-secondary)" stopOpacity="0.22" />
              <stop offset="100%" stopColor="var(--dls-bg)" stopOpacity="0" />
            </linearGradient>
            <linearGradient id={`${gradientPrefix}-wt2`} x1="0" y1="0" x2="1" y2="0.8">
              <stop offset="0%" stopColor="var(--dls-accent-strong)" stopOpacity="0.42" />
              <stop offset="100%" stopColor="var(--dls-secondary)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d="M-40 240 C 80 180, 110 80, 250 55 C 370 35, 420 -10, 560 -20 L -40 -20 Z" fill={`url(#${gradientPrefix}-wt1)`} />
          <path d="M-20 280 C 120 220, 140 120, 290 95 C 400 76, 470 25, 590 0" stroke={`url(#${gradientPrefix}-wt2)`} strokeWidth="2.5" />
          <path d="M-30 215 C 90 155, 160 65, 310 42 C 410 26, 480 -5, 570 -10" stroke="var(--dls-accent-strong)" strokeOpacity="0.28" strokeWidth="1.2" />
          {theme.showLeafAccents && (
            <g transform="translate(88, 128) rotate(-18)" opacity="0.68">
              <path d="M0 0 C 26 -24, 62 -20, 82 2 C 58 24, 24 22, 0 0 Z" fill="var(--dls-leaf)" />
              <path d="M0 0 L 76 2" stroke="var(--dls-accent-strong)" strokeOpacity="0.45" strokeWidth="1.2" />
              <path d="M18 32 C 34 62, 66 72, 92 60 C 76 34, 44 22, 18 32 Z" fill="var(--dls-leaf)" opacity="0.72" />
            </g>
          )}
        </svg>

        <svg className="dls-wave dls-wave-bottom" viewBox="0 0 600 420" fill="none">
          <defs>
            <linearGradient id={`${gradientPrefix}-wb1`} x1="1" y1="1" x2="0" y2="0">
              <stop offset="0%" stopColor="var(--dls-accent)" stopOpacity="0.42" />
              <stop offset="55%" stopColor="var(--dls-secondary)" stopOpacity="0.22" />
              <stop offset="100%" stopColor="var(--dls-bg)" stopOpacity="0" />
            </linearGradient>
            <linearGradient id={`${gradientPrefix}-wb2`} x1="1" y1="0.2" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--dls-accent-strong)" stopOpacity="0.52" />
              <stop offset="100%" stopColor="var(--dls-secondary)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d="M640 160 C 490 210, 440 310, 300 340 C 190 365, 110 385, -10 440 L 640 440 Z" fill={`url(#${gradientPrefix}-wb1)`} />
          <path d="M630 130 C 480 190, 420 295, 270 330 C 160 356, 80 390, 10 425" stroke={`url(#${gradientPrefix}-wb2)`} strokeWidth="2.5" />
          <path d="M620 205 C 480 255, 405 335, 240 365 C 145 382, 70 405, 0 432" stroke="var(--dls-accent-strong)" strokeOpacity="0.3" strokeWidth="1.2" />
          {theme.showLeafAccents && (
            <g transform="translate(458, 260) rotate(148)" opacity="0.68">
              <path d="M0 0 C 26 -24, 62 -20, 82 2 C 58 24, 24 22, 0 0 Z" fill="var(--dls-leaf)" />
              <path d="M0 0 L 76 2" stroke="var(--dls-accent-strong)" strokeOpacity="0.45" strokeWidth="1.2" />
              <path d="M22 -28 C 44 -54, 76 -58, 100 -42 C 80 -18, 48 -14, 22 -28 Z" fill="var(--dls-leaf)" opacity="0.7" />
            </g>
          )}
        </svg>
      </div>

      {/* Ambient luminous specks */}
      <span className="dls-spark dls-spark-1" aria-hidden="true" />
      <span className="dls-spark dls-spark-2" aria-hidden="true" />
      <span className="dls-spark dls-spark-3" aria-hidden="true" />

      <div className="dls-content">
        {/* Central animated ring + SA glass emblem */}
        <div className="dls-emblem-wrap" aria-hidden="true">
          <div className="dls-aura" />
          <svg className="dls-ring-svg" viewBox="0 0 256 256">
            <defs>
              <linearGradient id={`${gradientPrefix}-ring`} x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="var(--dls-accent-strong)" />
                <stop offset="55%" stopColor="var(--dls-accent)" />
                <stop offset="100%" stopColor="var(--dls-secondary)" />
              </linearGradient>
            </defs>

            {/* Segmented inner tick ring */}
            {Array.from({ length: TOTAL_TICKS }).map((_, idx) => {
              const deg = (idx / TOTAL_TICKS) * 360 - 90
              const rad = (deg * Math.PI) / 180
              const r1 = 86
              const r2 = 93
              const isLit = idx < activeTickCount
              return (
                <line
                  key={idx}
                  x1={CENTER + r1 * Math.cos(rad)}
                  y1={CENTER + r1 * Math.sin(rad)}
                  x2={CENTER + r2 * Math.cos(rad)}
                  y2={CENTER + r2 * Math.sin(rad)}
                  stroke={isLit ? 'var(--dls-accent)' : 'var(--dls-tick-idle)'}
                  strokeWidth={isLit ? '2.4' : '1.6'}
                  strokeLinecap="round"
                  opacity={isLit ? 0.95 : 0.7}
                />
              )
            })}

            {/* Base outer track */}
            <circle
              cx={CENTER}
              cy={CENTER}
              r={RING_RADIUS}
              fill="none"
              stroke="rgba(255,255,255,0.08)"
              strokeWidth="2.5"
            />

            {/* Active glowing arc */}
            <circle
              cx={CENTER}
              cy={CENTER}
              r={RING_RADIUS}
              fill="none"
              stroke={`url(#${gradientPrefix}-ring)`}
              strokeWidth="4"
              strokeLinecap="round"
              strokeDasharray={CIRCUMFERENCE}
              strokeDashoffset={dashOffset}
              transform={`rotate(-90 ${CENTER} ${CENTER})`}
              style={{
                transition: 'stroke-dashoffset 0.45s cubic-bezier(0.22, 1, 0.36, 1)',
                filter: 'drop-shadow(0 0 6px var(--dls-accent))',
              }}
            />

            {/* Orbiting particle synced to progress arc */}
            {pct > 0 && (
              <circle
                className="dls-orbit-dot"
                cx={dotX}
                cy={dotY}
                r="5.5"
                fill="var(--dls-accent-strong)"
              />
            )}
          </svg>

          <div className="dls-logo-stage">
            <div className="dls-logo-backplate" />
            <div className="dls-logo-tile">
              <span className="dls-logo-text">SA</span>
              {theme.showCenterLeaf && (
                <Leaf className="dls-center-leaf" size={14} strokeWidth={2} />
              )}
            </div>
            {theme.showShieldBadge && (
              <div className="dls-shield-badge">
                <ShieldCheck size={17} strokeWidth={2.2} />
              </div>
            )}
          </div>
        </div>

        <h1 className="dls-heading">
          {meta.headingLead}
          <span className="dls-heading-accent">{meta.headingAccent}</span>
        </h1>

        <p className="dls-substeps">
          <Lock size={14} strokeWidth={2.2} aria-hidden="true" />
          <span>{meta.subSteps}</span>
        </p>

        <p className="dls-live-status">{statusMessage || meta.statusText}</p>

        {/* Horizontal progress bar */}
        <div
          className="dls-progress-row"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
          aria-label="Initialization progress"
        >
          <div className="dls-progress-track">
            <div className="dls-progress-fill" style={{ width: `${pct}%` }} />
          </div>
          <span className="dls-progress-pct">{pct}%</span>
        </div>

        {/* Three status feature indicators */}
        <div className="dls-pills">
          <div className={`dls-pill ${securityActive ? 'is-active' : ''}`}>
            <ShieldCheck size={19} strokeWidth={1.9} aria-hidden="true" />
            <span>Security</span>
          </div>
          <div className={`dls-pill ${integrityActive ? 'is-active' : ''}`}>
            <Layers size={19} strokeWidth={1.9} aria-hidden="true" />
            <span>Integrity</span>
          </div>
          <div className={`dls-pill ${initActive ? 'is-active' : ''}`}>
            <Cpu size={19} strokeWidth={1.9} aria-hidden="true" />
            <span>Initialization</span>
          </div>
        </div>

        {stage === 'error' && (
          <div className="dls-error-box" role="alert">
            <span>{errorMessage || 'Could not finish connecting to your Matrix homeserver.'}</span>
            <div className="dls-error-actions">
              {onRetry && (
                <button type="button" className="dls-btn dls-btn-primary" onClick={onRetry}>
                  <RotateCcw size={14} />
                  Retry
                </button>
              )}
              {onSignOut && (
                <button type="button" className="dls-btn" onClick={onSignOut}>
                  Sign out
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </main>
  )
}
