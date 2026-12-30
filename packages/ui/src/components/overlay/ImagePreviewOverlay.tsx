/**
 * ImagePreviewOverlay - In-app image preview for the link interceptor and markdown blocks.
 */

import * as React from 'react'
import { useCallback, useState, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Image } from 'lucide-react'
import { PreviewOverlay } from './PreviewOverlay'
import { CopyButton } from './CopyButton'
import { ItemNavigator } from './ItemNavigator'
import { ZoomControl } from './ZoomControl'
// POO-585 (plan §1-④): inside a tabbed host the merged ZoomControl portals
// into the second chrome row; a null registry keeps the old header verbatim.
import {
  ViewerChromePortal,
  useViewerChrome,
  useViewerChromeCapabilities,
  useViewerChromeLayout,
  useViewerChromeZoom,
  type ViewerChromeCapabilities,
  type ViewerChromeZoomRequest,
} from './viewer-chrome'
import { RICH_BLOCK_DEFAULTS } from './rich-block-interaction-spec'
import { useRichBlockInteractions } from './useRichBlockInteractions'

interface PreviewItem {
  src: string
  label?: string
}

export interface ImagePreviewOverlayProps {
  embedded?: boolean
  isOpen: boolean
  onClose: () => void
  filePath: string
  /** POO-304 (FP-09): name-only header badge that wins over the path badge (no menu, no path). */
  badgeTitle?: string
  items?: PreviewItem[]
  initialIndex?: number
  title?: string
  loadDataUrl: (path: string) => Promise<string>
  theme?: 'light' | 'dark'
}

export function ImagePreviewOverlay({
  embedded,
  isOpen,
  onClose,
  filePath,
  badgeTitle,
  items,
  initialIndex = 0,
  title,
  loadDataUrl,
  theme = 'light',
}: ImagePreviewOverlayProps) {
  const { t } = useTranslation()
  const resolvedItems = useMemo<PreviewItem[]>(() => {
    if (items && items.length > 0) return items
    return [{ src: filePath }]
  }, [items, filePath])

  const [activeIdx, setActiveIdx] = useState(initialIndex)
  const [contentCache, setContentCache] = useState<Record<string, string>>({})
  const [dimensionsCache, setDimensionsCache] = useState<Record<string, { width: number; height: number }>>({})
  // POO-179: keep the raw diagnostic (if any) in state; the self-produced
  // fallback copy resolves at render time so a language switch re-translates.
  const [error, setError] = useState<{ raw: string | null } | null>(null)
  const [isLoading, setIsLoading] = useState(false)

  const containerRef = React.useRef<HTMLDivElement>(null)
  // The rendered <img> — the fit-width math reads its LIVE rect (plan §1-④).
  const imgRef = React.useRef<HTMLImageElement | null>(null)

  // ── POO-585 (U7): the tabbed host's second-row chrome ──────────────────
  // A registry above (file tab) means Main owns ⌘+/−/0 via the nudge — this
  // overlay's own window keydown listeners are DISABLED so a stroke steps
  // exactly once; the row-2 controls are the only other zoom owner.
  // Review P2 (nested overlays): a MODAL image overlay opened INSIDE a
  // tabbed host (embedded=false — e.g. a markdown image's fullscreen from a
  // read-only tab) inherits the provider's registry but must NOT join the
  // chrome: no row-2 portal, no caps/zoom participation, own shortcuts stay
  // on. The gates below therefore require `embedded`.
  const viewerChrome = useViewerChrome()
  const chromeEmbedded = viewerChrome != null && embedded === true
  const chromeActive = chromeEmbedded && isOpen
  const chromeLayout = useViewerChromeLayout()
  const chromeZoomForm = chromeLayout?.zoomForm ?? 'full'

  const {
    scale,
    translate,
    isDragging,
    isAnimating,
    setIsAnimating,
    zoomByStep,
    zoomToPreset,
    zoomToFit,
    reset,
    onMouseDown,
    onDoubleClick,
  } = useRichBlockInteractions({
    isOpen,
    containerRef,
    keyboardShortcuts: !chromeEmbedded,
  })

  const activeItem = resolvedItems[activeIdx]
  const activeDataUrl = activeItem ? contentCache[activeItem.src] : null
  const activeDimensions = activeItem ? dimensionsCache[activeItem.src] : null

  useEffect(() => {
    if (isOpen) {
      const bounded = Math.max(0, Math.min(initialIndex, resolvedItems.length - 1))
      setActiveIdx(bounded)
      reset()
    }
  }, [isOpen, initialIndex, resolvedItems.length, reset])

  useEffect(() => {
    if (!isOpen) return
    reset()
  }, [activeIdx, isOpen, reset])

  useEffect(() => {
    if (!isOpen || !activeItem?.src) return
    if (contentCache[activeItem.src]) {
      setError(null)
      return
    }

    let cancelled = false
    setIsLoading(true)
    setError(null)

    loadDataUrl(activeItem.src)
      .then((url) => {
        if (!cancelled) {
          setContentCache((prev) => ({ ...prev, [activeItem.src]: url }))
          const img = new window.Image()
          img.onload = () => {
            if (cancelled) return
            if (!img.naturalWidth || !img.naturalHeight) return
            setDimensionsCache(prev => ({
              ...prev,
              [activeItem.src]: { width: img.naturalWidth, height: img.naturalHeight },
            }))
          }
          img.src = url
          setIsLoading(false)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError({ raw: err instanceof Error ? err.message : null })
          setIsLoading(false)
        }
      })

    return () => { cancelled = true }
  }, [isOpen, activeItem?.src, loadDataUrl, contentCache])

  // ── POO-585 (U7): row-2 chrome (only while a tabbed host shows this) ───
  // The item navigator's prev/pick/next cluster is this viewer's only toggle
  // group (row-2 view controls per plan rule 3); no page nav, no markers.
  // Review P2-1: the caps answer to the RENDERED controls — the navigator
  // renders null for ≤1 items (file tabs always carry a single image), and
  // the closed overlay reserves nothing.
  const chromeCaps = useMemo<ViewerChromeCapabilities>(() => ({
    marker: false,
    toggleCount: isOpen && resolvedItems.length > 1 ? 3 : 0,
    toggleLabeled: false,
    pageNav: false,
    zoom: isOpen,
    editChips: false,
    editToggle: false,
  }), [isOpen, resolvedItems.length])
  useViewerChromeCapabilities(chromeCaps, chromeEmbedded)

  // Main's nudges drive the SAME hooks as the pointer paths (plan §1-③;
  // ×1.25 steps); 复原 = scale 1 + translate 0 (the whole image fits).
  const handleChromeZoom = useCallback((request: ViewerChromeZoomRequest) => {
    if (request.action === 'zoomIn') zoomByStep('in')
    else if (request.action === 'zoomOut') zoomByStep('out')
    else reset()
  }, [zoomByStep, reset])
  useViewerChromeZoom(handleChromeZoom, chromeEmbedded)

  // 适合宽度 (plan §1-④): the scale-1 rendered width fills the container
  // width — img rect.width / current scale is the scale-1 width, then
  // container / it. Translate resets; clamped to the hook's 0.25–4. No
  // persistent fit state (fit stays null, same口径 as Office).
  const zoomToFitWidth = useCallback(() => {
    const container = containerRef.current
    const img = imgRef.current
    if (!container || !img) return
    const containerRect = container.getBoundingClientRect()
    const imgRect = img.getBoundingClientRect()
    if (!(containerRect.width > 0) || !(imgRect.width > 0) || !(scale > 0)) return
    const scaleOneWidth = imgRect.width / scale
    const next = Math.min(
      RICH_BLOCK_DEFAULTS.maxScale,
      Math.max(RICH_BLOCK_DEFAULTS.minScale, containerRect.width / scaleOneWidth),
    )
    if (!(next > 0)) return
    // zoomToPreset carries the same clamp + translate reset as the fit needs.
    zoomToPreset(next * 100)
  }, [scale, zoomToPreset])

  // The merged control answers BOTH hosts (review P2-2: the header path
  // swaps the old ZoomControls for the same ZoomControl — 适合宽度 rides the
  // menu, 100% preset is the reset, no standalone 复原 key). Inside a tabbed
  // host the HOST's ladder decides the forms (§2.3 stages 3/5); every other
  // host renders the full control.
  const zoomControl = (
    <ZoomControl
      scale={scale}
      fit={null}
      compact={chromeEmbedded ? chromeZoomForm !== 'full' : false}
      mini={chromeEmbedded ? chromeZoomForm === 'mini' : false}
      onZoomIn={() => zoomByStep('in')}
      onZoomOut={() => zoomByStep('out')}
      onFitWidth={zoomToFitWidth}
      onFitPage={() => zoomToFit(activeDimensions ?? null)}
      onPreset={zoomToPreset}
      presets={RICH_BLOCK_DEFAULTS.zoomPresets}
      minScale={RICH_BLOCK_DEFAULTS.minScale}
      maxScale={RICH_BLOCK_DEFAULTS.maxScale}
    />
  )

  const chromeControls = chromeActive ? (
    // Renders null until the host's outlet exists; gated on isOpen so a
    // closed overlay neither shows controls nor reserves row budget.
    <ViewerChromePortal>
      <ItemNavigator items={resolvedItems} activeIndex={activeIdx} onSelect={setActiveIdx} size="md" />
      {zoomControl}
    </ViewerChromePortal>
  ) : null

  const headerActions = (
    <div className="flex items-center gap-2">
      <ItemNavigator items={resolvedItems} activeIndex={activeIdx} onSelect={setActiveIdx} size="md" />
      {zoomControl}
      {/* FP-09: in badgeTitle mode the path stays off the interface — no copy-path affordance either. */}
      {!badgeTitle && <CopyButton content={activeItem?.src || filePath} title={t('common.copyPath')} className="bg-background shadow-minimal" />}
    </div>
  )

  return (
    <>
      {/* POO-585 (U7): inside a tabbed host PreviewOverlay suppresses its own
          header (W1 suppression) — the row-2 controls live in this portal. A
          null registry renders nothing here and the old header stays. */}
      {chromeControls}
      <PreviewOverlay
        embedded={embedded}
        isOpen={isOpen}
        onClose={onClose}
        theme={theme}
        typeBadge={{
          icon: Image,
          label: t('overlay.image'),
          variant: 'purple',
        }}
        filePath={activeItem?.src || filePath}
        badgeTitle={badgeTitle}
        title={title}
        error={error ? { label: t('overlay.loadFailed'), message: error.raw ?? t('overlay.loadImageFailed') } : undefined}
        headerActions={headerActions}
      >
        <div
          ref={containerRef}
          className="min-h-full flex items-center justify-center p-4 select-none"
          onMouseDown={onMouseDown}
          onDoubleClick={onDoubleClick}
          style={{
            cursor: isDragging ? 'grabbing' : 'grab',
            overflow: 'hidden',
          }}
        >
          {!activeDataUrl && isLoading && (
            <div className="text-muted-foreground text-sm">{t('preview.loadingImage')}</div>
          )}
          {activeDataUrl && (
            <img
              ref={imgRef}
              src={activeDataUrl}
              alt={activeItem?.label || activeItem?.src.split('/').pop() || t('overlay.imagePreview')}
              className="max-w-full max-h-full object-contain rounded-sm"
              draggable={false}
              onTransitionEnd={() => setIsAnimating(false)}
              style={{
                transform: `translate(${translate.x}px, ${translate.y}px) scale(${scale})`,
                transformOrigin: 'center center',
                transition: isAnimating ? 'transform 150ms ease-out' : 'none',
              }}
            />
          )}
        </div>
      </PreviewOverlay>
    </>
  )
}
