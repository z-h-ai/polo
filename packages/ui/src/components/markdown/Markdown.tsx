import { Checkbox } from '../ui/Checkbox'
import * as React from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import rehypeRaw from 'rehype-raw'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import 'katex/dist/katex.min.css'
import { cn } from '../../lib/utils'
import { CodeBlock, InlineCode } from './CodeBlock'
import { LazyMarkdownDiffBlock } from './LazyMarkdownDiffBlock'
import { MarkdownJsonBlock } from './MarkdownJsonBlock'
import { LazyMarkdownMermaidBlock } from './LazyMarkdownMermaidBlock'
import { MarkdownDatatableBlock } from './MarkdownDatatableBlock'
import { MarkdownSpreadsheetBlock } from './MarkdownSpreadsheetBlock'
import { MarkdownHtmlBlock } from './MarkdownHtmlBlock'
import { MarkdownImageBlock } from './MarkdownImageBlock'
import { MarkdownLatexBlock } from './MarkdownLatexBlock'
import { LazyMarkdownPdfBlock } from './LazyMarkdownPdfBlock'
import { MarkdownDocBlock } from './MarkdownDocBlock'
import { preprocessLinks } from './linkify'
import { classifyMarkdownLinkTarget, type MarkdownLinkTarget } from '@polo-ai/shared/utils/markdown-link-target'
import { FileLinkContextMenu } from './FileLinkContextMenu'
import remarkCollapsibleSections from './remarkCollapsibleSections'
import { CollapsibleSection } from './CollapsibleSection'
import { useCollapsibleMarkdown } from './CollapsibleMarkdownContext'
import { wrapWithSafeProxy } from './safe-components'
import { MARKDOWN_MATH_OPTIONS } from './math-options'
import { markdownUrlTransform } from './url-transform'

/**
 * Names of preview-block code-fence types that recursive `Markdown` callers
 * may want to suppress. Used by `MarkdownDocBlock` to prevent
 * `markdown-preview` self-recursion while leaving other preview blocks
 * (mermaid, datatable, …) intact.
 */
export type DisablablePreviewBlock =
  | 'markdown-preview'
  | 'html-preview'
  | 'pdf-preview'
  | 'image-preview'

/**
 * Render modes for markdown content:
 *
 * - 'terminal': Raw output with minimal formatting, control chars visible
 *   Best for: Debug output, raw logs, when you want to see exactly what's there
 *
 * - 'minimal': Clean rendering with syntax highlighting but no extra chrome
 *   Best for: Chat messages, inline content, when you want readability without clutter
 *
 * - 'full': Rich rendering with beautiful tables, styled code blocks, proper typography
 *   Best for: Documentation, long-form content, when presentation matters
 */
export type RenderMode = 'terminal' | 'minimal' | 'full'

/**
 * POO-304 (D1): reference-link click callbacks. `version` is the referenced
 * version (null = latest); `title` is the anchor text when available.
 */
export type OnProjectFileClick = (assetId: string, version: string | null, title?: string) => void
export type OnFactEntryClick = (entryId: string, version: string | null, title?: string) => void

/**
 * Flatten an anchor's React children to plain text, recursing through
 * element nodes (复查 P3: `[需求说明 **v2**](polo-file://…)` keeps its
 * `v2` tail in the reference title).
 */
function flattenAnchorText(children: React.ReactNode): string {
  return React.Children.toArray(children)
    .map((child) => {
      if (typeof child === 'string') return child
      if (typeof child === 'number') return String(child)
      if (React.isValidElement(child)) {
        return flattenAnchorText((child.props as { children?: React.ReactNode }).children)
      }
      return ''
    })
    .join('')
}

// Scenic themes give --background an alpha channel. Keep its color channels
// but make the header opaque so scrolling rows cannot show through the label.
const TABLE_HEADER_CLASS = 'sticky top-0 z-10 bg-[oklch(from_var(--background)_l_c_h_/_1)] shadow-bottom-border-thin'

function MarkdownTable({ children, className, tableClassName }: {
  children?: React.ReactNode
  className?: string
  tableClassName: string
}) {
  // Both axes must share a bounded scroll host: overflow-x alone would trap
  // sticky headers in an ancestor that never scrolls vertically.
  return (
    <div className={cn('isolate max-h-[400px] max-w-full overflow-auto', className)}>
      <table className={tableClassName}>{children}</table>
    </div>
  )
}

export interface MarkdownProps {
  children: string
  /**
   * Render mode controlling formatting level
   * @default 'minimal'
   */
  mode?: RenderMode
  className?: string
  /**
   * Message ID for memoization (optional)
   * When provided, memoizes parsed blocks to avoid re-parsing during streaming
   */
  id?: string
  /**
   * Callback when a URL is clicked
   */
  onUrlClick?: (url: string) => void
  /**
   * Callback when a file path is clicked. The second argument marks targets
   * the POO-304 classifier resolved as session-relative (step ③ `./`/`../`
   * and the step ④ catch-all) — the host needs it to resolve the path.
   */
  onFileClick?: (path: string, opts?: { relativeToSession: boolean; rawPath?: string }) => void
  /**
   * POO-304 (D1): callback when a `polo-file://project/<id>` reference link
   * is clicked. `version` is the referenced version, null when absent.
   */
  onProjectFileClick?: (assetId: string, version: string | null, title?: string) => void
  /**
   * POO-304 (D1): callback when a `polo-file://entry/<id>` reference link
   * is clicked. `version` is the referenced version, null when absent.
   */
  onFactEntryClick?: (entryId: string, version: string | null, title?: string) => void
  /**
   * Enable collapsible headings
   * Requires wrapping in CollapsibleMarkdownProvider
   * @default false
   */
  collapsible?: boolean
  /**
   * Hide expand button on first mermaid block (when message starts with mermaid)
   * Used in chat to avoid overlap with TurnCard's fullscreen button
   * @default true
   */
  hideFirstMermaidExpand?: boolean
  /**
   * Disable specific preview-block handlers for nested rendering.
   *
   * When a preview-block component renders user-supplied markdown through
   * `Markdown` again (e.g. `MarkdownDocBlock`), it can pass the names of the
   * preview-block types it wants to suppress to prevent infinite recursion.
   * Suppressed blocks fall through to the default `CodeBlock` renderer.
   *
   * Default behavior (prop omitted): all preview blocks are registered.
   */
  disablePreviewBlocks?: ReadonlySet<DisablablePreviewBlock>
}

/** Context for collapsible sections */
interface CollapsibleContext {
  collapsedSections: Set<string>
  toggleSection: (id: string) => void
}

/**
 * POO-421 B3: the rehype pipeline is content-independent, so it lives at
 * module level — a fresh array per render defeated the shallow memo below
 * (the streaming branch re-parsed the whole text on EVERY render even when
 * the displayed text had not changed).
 */
const REHYPE_PLUGINS = [rehypeKatex, rehypeRaw]

/**
 * Create custom components based on render mode.
 *
 * @param firstMermaidCodeRef - Ref holding the code of the first mermaid block
 *   when the markdown message starts with a mermaid fence. Used to hide the
 *   inline expand button on that block (TurnCard's own fullscreen button
 *   occupies the same top-right position). A ref is used so the closure can
 *   read the latest value without adding content to the memo deps — that would
 *   cause component re-mounting on every streaming update.
 * @param hideFirstMermaidExpand - Whether to hide the expand button on the first
 *   mermaid block when the message starts with a mermaid fence. Defaults to true.
 */
function stableHash(input: string): string {
  let hash = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function createComponents(
  mode: RenderMode,
  onUrlClick?: (url: string) => void,
  onFileClick?: (path: string, opts?: { relativeToSession: boolean; rawPath?: string }) => void,
  collapsibleContext?: CollapsibleContext | null,
  firstMermaidCodeRef?: React.RefObject<string | null>,
  hideFirstMermaidExpand: boolean = true,
  disablePreviewBlocks?: ReadonlySet<DisablablePreviewBlock>,
  onProjectFileClick?: (assetId: string, version: string | null, title?: string) => void,
  onFactEntryClick?: (entryId: string, version: string | null, title?: string) => void,
): Partial<Components> {
  const isPreviewEnabled = (name: DisablablePreviewBlock) => !disablePreviewBlocks?.has(name)
  let blockIndex = 0
  // POO-367: the block identity extracted so a block's own child (the
  // markdown-preview card's upload entry) can carry the SAME id as its
  // wrapper — computeBlockId uses the index wrapBlock will assign for THIS
  // block (the call site evaluates before wrapBlock increments).
  const computeBlockId = (
    blockType: string,
    content: string,
    nodePosition: { start?: { line?: number }; end?: { line?: number } } | undefined,
    index: number,
  ): string => {
    const startLine = nodePosition?.start?.line
    const endLine = nodePosition?.end?.line
    const path = startLine && endLine
      ? `line:${startLine}-${endLine}`
      : `idx:${index}`
    return `blk-${stableHash(`${blockType}|${path}|${content.slice(0, 240)}`)}`
  }
  const wrapBlock = (
    blockType: string,
    content: string,
    child: React.ReactNode,
    nodePosition?: { start?: { line?: number }; end?: { line?: number } },
  ) => {
    blockIndex += 1
    const startLine = nodePosition?.start?.line
    const endLine = nodePosition?.end?.line
    const path = startLine && endLine
      ? `line:${startLine}-${endLine}`
      : `idx:${blockIndex}`
    const blockId = computeBlockId(blockType, content, nodePosition, blockIndex)

    return (
      <div
        data-ca-block-type={blockType}
        data-ca-block-path={path}
        data-ca-block-id={blockId}
      >
        {child}
      </div>
    )
  }

  const baseComponents: Partial<Components> = {
    // Section wrapper for collapsible headings
    div: ({ node, children, ...props }) => {
      const sectionId = (props as Record<string, unknown>)['data-section-id'] as string | undefined
      const headingLevel = (props as Record<string, unknown>)['data-heading-level'] as number | undefined

      // If this is a collapsible section div and we have context
      if (sectionId && headingLevel && collapsibleContext) {
        return (
          <CollapsibleSection
            sectionId={sectionId}
            headingLevel={headingLevel}
            isCollapsed={collapsibleContext.collapsedSections.has(sectionId)}
            onToggle={collapsibleContext.toggleSection}
          >
            {children}
          </CollapsibleSection>
        )
      }

      // Regular div
      return <div {...props}>{children}</div>
    },
    // Links: Make clickable with callbacks.
    //
    // POO-304 (D1): the click-dispatch decision is the shared seven-step
    // classifier, and only `url`/`external` targets get a DOM `href` at all:
    // - `safeHref` is what React puts on the `<a>` element — the ORIGINAL
    //   href through `defaultUrlTransform`, so middle-click and cmd-click
    //   escape routes (Electron's `setWindowOpenHandler` / `will-navigate`
    //   would otherwise bypass our React `onClick` and call
    //   `shell.openExternal` directly) stay blocked.
    // - file / project-file / fact-entry / none anchors carry NO href. The
    //   href-less anchor branch (role=link, tabIndex, Enter/Space activation)
    //   keeps them keyboard-operable without ever giving Electron a
    //   navigable target.
    // - `none` targets (dangerous schemes, `#anchors`, unparsable) render as
    //   plain text — never clickable, never an error (FP-05).
    // - Middle-click (auxclick button=1) is routed through the SAME handler.
    //   Left alone it would fall through to Electron's default window-open
    //   path (`setWindowOpenHandler` → `openExternalFromRenderer`), sending a
    //   citation outside the built-in browser (POO-172/CITE-01). This is a
    //   renderer-side interaction change only — Main's security policy and the
    //   business `onOpenUrl` channel are untouched.
    a: ({ href, children }) => {
      const trimmedHref = href?.trim() ?? ''

      // Anchor text, flattened across nested nodes — 复查 P3: the old string
      // children only read dropped bold spans, so
      // `[需求说明 **v2**](polo-file://…)` lost its title tail.
      const anchorText = flattenAnchorText(children).trim()

      // Resolved once here instead of per-dispatch: the classification decides
      // click routing, whether the anchor gets a DOM href, and whether the
      // file-link context menu wraps it (POO-173/FILELINK-01). Web URLs and
      // plain text never get wrapped, so their native right-click (selection
      // copy etc.) is untouched (FILELINK-02).
      let linkTarget: MarkdownLinkTarget | null = null
      if (trimmedHref) {
        linkTarget = classifyMarkdownLinkTarget(trimmedHref)
      } else {
        // 复查裁决 (2026-12-09, POO-172/CITE-02): an anchor with NO href may
        // only stand in for a genuinely openable WEB/external target — the
        // file-link fallback from bare anchor text is gone, so plain-text
        // citation references (`[Source 1]()`, `见来源 A`) render as plain
        // text again. Dangerous schemes / `#anchors` stay `none`.
        const fromText = anchorText ? classifyMarkdownLinkTarget(anchorText) : null
        if (fromText && (fromText.kind === 'url' || fromText.kind === 'external')) {
          linkTarget = fromText
        }
      }

      if (linkTarget === null || linkTarget.kind === 'none') {
        return <span>{children}</span>
      }

      // Only url/external anchors get a real DOM href; everything else stays
      // in the href-less branch below.
      const safeHref =
        (linkTarget.kind === 'url' || linkTarget.kind === 'external') && trimmedHref
          ? defaultUrlTransform(trimmedHref) || undefined
          : undefined

      // Anchor TEXT doubles as the reference title for polo-file links (the
      // writer is told to link the human-readable name, D7).
      const linkTitle =
        linkTarget.kind === 'project-file' || linkTarget.kind === 'fact-entry'
          ? anchorText || undefined
          : undefined

      const dispatchLinkTarget = (e: { preventDefault: () => void }) => {
        e.preventDefault()

        if (linkTarget.kind === 'file' && onFileClick) {
          // POO-366: `rawPath` carries the UNDECODED href spelling (steps ③④)
          // so Main can retry it when the decoded path is missing on disk.
          onFileClick(linkTarget.path, {
            relativeToSession: linkTarget.relativeToSession,
            ...(linkTarget.raw ? { rawPath: linkTarget.raw } : {}),
          })
        } else if (linkTarget.kind === 'project-file' && onProjectFileClick) {
          onProjectFileClick(linkTarget.assetId, linkTarget.version, linkTitle)
        } else if (linkTarget.kind === 'fact-entry' && onFactEntryClick) {
          onFactEntryClick(linkTarget.entryId, linkTarget.version, linkTitle)
        } else if (linkTarget.kind === 'url' && onUrlClick) {
          onUrlClick(linkTarget.url)
        } else if (linkTarget.kind === 'external' && onUrlClick) {
          // Registered non-web schemes keep today's business URL channel
          // (deep links and OS handlers decide there).
          onUrlClick(linkTarget.url)
        }
      }

      const handleClick = (e: React.MouseEvent) => dispatchLinkTarget(e)

      const handleAuxClick = (e: React.MouseEvent) => {
        // Only the middle button needs intercepting; other auxclicks
        // (right-click context menu, etc.) keep their default behavior.
        if (e.button !== 1) return
        dispatchLinkTarget(e)
      }

      // Keyboard parity. With a real `href` Chromium activates the link on
      // Enter by synthesizing a click — `dispatchLinkTarget` preventDefault-s
      // that first, so the callback fires exactly once either way. Space is
      // only claimed for the href-less anchor: without it that anchor is not
      // focusable/activatable at all, while a real link keeps the browser's
      // native Space (page scroll) behavior.
      const handleKeyDown = (e: React.KeyboardEvent) => {
        if (e.key !== 'Enter' && (safeHref || e.key !== ' ')) return
        dispatchLinkTarget(e)
      }

      const anchor = (
        <a
          href={safeHref}
          onClick={handleClick}
          onAuxClick={handleAuxClick}
          onKeyDown={handleKeyDown}
          tabIndex={safeHref ? undefined : 0}
          role={safeHref ? undefined : 'link'}
          className="text-accent hover:underline cursor-pointer"
        >
          {children}
        </a>
      )

      // Only filesystem targets get the right-click menu (FILELINK-01); the
      // component itself no-ops to the raw anchor when the platform offers
      // neither reveal nor copy. Radix `Trigger asChild` merges into the <a>
      // above — no wrapper element, so layout and streaming output are stable.
      if (linkTarget.kind === 'file') {
        return <FileLinkContextMenu path={linkTarget.path}>{anchor}</FileLinkContextMenu>
      }
      return anchor
    },
  }

  // Terminal mode: minimal formatting
  if (mode === 'terminal') {
    return {
      ...baseComponents,
      // No special code handling - just monospace
      code: ({ children }) => (
        <code className="font-mono">{children}</code>
      ),
      pre: ({ children }) => (
        <pre className="font-mono whitespace-pre-wrap my-2">{children}</pre>
      ),
      // Minimal paragraph spacing
      p: ({ children }) => <p className="my-1">{children}</p>,
      // Simple lists
      ul: ({ children }) => <ul className="list-disc list-inside my-1">{children}</ul>,
      ol: ({ children }) => <ol className="list-decimal list-inside my-1">{children}</ol>,
      li: ({ children }) => <li className="my-0.5">{children}</li>,
      // Plain tables
      table: ({ children }) => (
        <MarkdownTable className="my-2" tableClassName="font-mono text-sm">{children}</MarkdownTable>
      ),
      th: ({ children }) => <th className={cn(TABLE_HEADER_CLASS, 'text-left pr-4')}>{children}</th>,
      td: ({ children }) => <td className="pr-4">{children}</td>,
    }
  }

  // Minimal mode: clean with syntax highlighting
  if (mode === 'minimal') {
    return {
      ...baseComponents,
      // Inline code
      code: ({ className, children, ...props }) => {
        const match = /language-([\w-]+)/.exec(className || '')
        const isBlock = 'node' in props && props.node?.position?.start.line !== props.node?.position?.end.line

        // Block code
        if (match || isBlock) {
          const code = String(children).replace(/\n$/, '')
          // Diff code blocks → pierre/diffs for a proper diff viewer
          if (match?.[1] === 'diff') {
            return wrapBlock('code', code, <LazyMarkdownDiffBlock code={code} className="my-2" />, props.node?.position)
          }
          // JSON code blocks → interactive tree viewer
          if (match?.[1] === 'json') {
            return wrapBlock('code', code, <MarkdownJsonBlock code={code} className="my-2" />, props.node?.position)
          }
          // Datatable code blocks → sortable/filterable data table
          if (match?.[1] === 'datatable') {
            return wrapBlock('datatable', code, <MarkdownDatatableBlock code={code} className="my-2" />, props.node?.position)
          }
          // Spreadsheet code blocks → Excel-style grid
          if (match?.[1] === 'spreadsheet') {
            return wrapBlock('spreadsheet', code, <MarkdownSpreadsheetBlock code={code} className="my-2" />, props.node?.position)
          }
          // HTML preview blocks → sandboxed iframe
          if (match?.[1] === 'html-preview' && isPreviewEnabled('html-preview')) {
            return wrapBlock('html-preview', code, <MarkdownHtmlBlock code={code} className="my-2" />, props.node?.position)
          }
          // PDF preview blocks → inline first page with expand to full viewer
          if (match?.[1] === 'pdf-preview' && isPreviewEnabled('pdf-preview')) {
            return wrapBlock('pdf-preview', code, <LazyMarkdownPdfBlock code={code} className="my-2" />, props.node?.position)
          }
          // Image preview blocks → inline image with expand to full viewer
          if (match?.[1] === 'image-preview' && isPreviewEnabled('image-preview')) {
            return wrapBlock('image-preview', code, <MarkdownImageBlock code={code} className="my-2" />, props.node?.position)
          }
          // Markdown preview blocks → inline rendered .md file
          if (match?.[1] === 'markdown-preview' && isPreviewEnabled('markdown-preview')) {
            // POO-367 Q2-C: the card's upload entry carries the SAME block id
            // its wrapper gets (wrapBlock assigns blockIndex + 1 for it).
            const blockId = computeBlockId('markdown-preview', code, props.node?.position, blockIndex + 1)
            return wrapBlock(
              'markdown-preview',
              code,
              <MarkdownDocBlock code={code} className="my-2" blockId={blockId} onUrlClick={onUrlClick} onFileClick={onFileClick} onProjectFileClick={onProjectFileClick} onFactEntryClick={onFactEntryClick} />,
              props.node?.position,
            )
          }
          // LaTeX/math code blocks → KaTeX rendered display math
          if (match?.[1] === 'latex' || match?.[1] === 'math') {
            return wrapBlock('latex', code, <MarkdownLatexBlock code={code} className="my-2" />, props.node?.position)
          }
          // Mermaid code blocks → zinc-styled SVG diagram.
          // Hide the inline expand button when the mermaid block is the first
          // content in the message — TurnCard's own fullscreen button occupies
          // the same top-right spot. Detection uses firstMermaidCodeRef (content
          // match) rather than AST line positions which are unreliable after
          // preprocessLinks transforms the markdown.
          if (match?.[1] === 'mermaid') {
            const isFirstBlock = hideFirstMermaidExpand &&
                                firstMermaidCodeRef?.current != null &&
                                code === firstMermaidCodeRef.current
            return wrapBlock(
              'mermaid',
              code,
              <LazyMarkdownMermaidBlock code={code} className="my-2" showExpandButton={!isFirstBlock} />,
              props.node?.position,
            )
          }
          return wrapBlock('code', code, <CodeBlock code={code} language={match?.[1]} mode="full" className="my-2" />, props.node?.position)
        }

        // Inline code
        return <InlineCode>{children}</InlineCode>
      },
      pre: ({ children }) => <>{children}</>,
      // Comfortable paragraph spacing
      p: ({ children }) => <p className="my-2 leading-relaxed">{children}</p>,
      // Styled lists - ul uses tighter spacing, ol uses standard for number alignment
      ul: ({ children, className }) => (
        <ul
          className={cn(
            'my-2 space-y-1 ps-[16px] pe-2 list-disc marker:text-[var(--md-bullets)]',
            className?.includes('contains-task-list') && 'list-none ps-0 marker:content-none',
          )}
        >
          {children}
        </ul>
      ),
      ol: ({ children, className }) => (
        <ol className={cn('my-2 space-y-1 pl-6 list-decimal', className)}>{children}</ol>
      ),
      li: ({ children, className }) => (
        <li className={cn(className?.includes('task-list-item') && 'list-none')}>{children}</li>
      ),
      input: ({ type, checked }) => {
        if (type === 'checkbox') {
          return (
            <Checkbox
              checked={checked}
              readOnly
              className="mr-2"
            />
          )
        }
        return <input type={type} />
      },
      // Clean tables
      table: ({ children }) => (
        <MarkdownTable className="my-3" tableClassName="min-w-full text-sm">{children}</MarkdownTable>
      ),
      thead: ({ children }) => <thead className="border-b">{children}</thead>,
      th: ({ children }) => (
        <th className={cn(TABLE_HEADER_CLASS, 'text-left py-2 px-3 font-semibold text-muted-foreground')}>{children}</th>
      ),
      td: ({ children }) => (
        <td className="py-2 px-3 border-b border-border/50">{children}</td>
      ),
      // Headings - H1/H2 same size, differentiated by weight
      h1: ({ children }) => <h1 className="font-sans text-[16px] font-bold mt-5 mb-3">{children}</h1>,
      h2: ({ children }) => <h2 className="font-sans text-[16px] font-semibold mt-4 mb-3">{children}</h2>,
      h3: ({ children }) => <h3 className="font-sans text-[15px] font-semibold mt-4 mb-2">{children}</h3>,
      // Blockquotes
      blockquote: ({ children }) => (
        <blockquote className="border-l-2 border-muted-foreground/30 pl-3 my-2 text-muted-foreground italic">
          {children}
        </blockquote>
      ),
      // Horizontal rules
      hr: () => <hr className="my-4 border-border" />,
      // Strong/emphasis
      strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
      em: ({ children }) => <em className="italic">{children}</em>,
    }
  }

  // Full mode: rich styling
  return {
    ...baseComponents,
    // Full code blocks with copy button
    code: ({ className, children, ...props }) => {
      const match = /language-([\w-]+)/.exec(className || '')
      const isBlock = 'node' in props && props.node?.position?.start.line !== props.node?.position?.end.line

      if (match || isBlock) {
        const code = String(children).replace(/\n$/, '')
        // Diff code blocks → pierre/diffs for a proper diff viewer
        if (match?.[1] === 'diff') {
          return wrapBlock('code', code, <LazyMarkdownDiffBlock code={code} className="my-2" />, props.node?.position)
        }
        // JSON code blocks → interactive tree viewer
        if (match?.[1] === 'json') {
          return wrapBlock('code', code, <MarkdownJsonBlock code={code} className="my-2" />, props.node?.position)
        }
        // Datatable code blocks → sortable/filterable data table
        if (match?.[1] === 'datatable') {
          return wrapBlock('datatable', code, <MarkdownDatatableBlock code={code} className="my-2" />, props.node?.position)
        }
        // Spreadsheet code blocks → Excel-style grid
        if (match?.[1] === 'spreadsheet') {
          return wrapBlock('spreadsheet', code, <MarkdownSpreadsheetBlock code={code} className="my-2" />, props.node?.position)
        }
        // HTML preview blocks → sandboxed iframe
        if (match?.[1] === 'html-preview' && isPreviewEnabled('html-preview')) {
          return wrapBlock('html-preview', code, <MarkdownHtmlBlock code={code} className="my-2" />, props.node?.position)
        }
        // PDF preview blocks → inline first page with expand to full viewer
        if (match?.[1] === 'pdf-preview' && isPreviewEnabled('pdf-preview')) {
          return wrapBlock('pdf-preview', code, <LazyMarkdownPdfBlock code={code} className="my-2" />, props.node?.position)
        }
        // Image preview blocks → inline image with expand to full viewer
        if (match?.[1] === 'image-preview' && isPreviewEnabled('image-preview')) {
          return wrapBlock('image-preview', code, <MarkdownImageBlock code={code} className="my-2" />, props.node?.position)
        }
        // Markdown preview blocks → inline rendered .md file
        if (match?.[1] === 'markdown-preview' && isPreviewEnabled('markdown-preview')) {
          // POO-367 Q2-C: same block id as the wrapper (see the full-mode branch).
          const blockId = computeBlockId('markdown-preview', code, props.node?.position, blockIndex + 1)
          return wrapBlock(
            'markdown-preview',
            code,
            <MarkdownDocBlock code={code} className="my-2" blockId={blockId} onUrlClick={onUrlClick} onFileClick={onFileClick} onProjectFileClick={onProjectFileClick} onFactEntryClick={onFactEntryClick} />,
            props.node?.position,
          )
        }
        // LaTeX/math code blocks → KaTeX rendered display math
        if (match?.[1] === 'latex' || match?.[1] === 'math') {
          return wrapBlock('latex', code, <MarkdownLatexBlock code={code} className="my-2" />, props.node?.position)
        }
        // Mermaid code blocks → zinc-styled SVG diagram.
        // (Same first-block detection as minimal mode — see comment above.)
        if (match?.[1] === 'mermaid') {
          const isFirstBlock = hideFirstMermaidExpand &&
                              firstMermaidCodeRef?.current != null &&
                              code === firstMermaidCodeRef.current
          return wrapBlock(
            'mermaid',
            code,
            <LazyMarkdownMermaidBlock code={code} className="my-2" showExpandButton={!isFirstBlock} />,
            props.node?.position,
          )
        }
        return wrapBlock('code', code, <CodeBlock code={code} language={match?.[1]} mode="full" className="my-2" />, props.node?.position)
      }

      return <InlineCode>{children}</InlineCode>
    },
    pre: ({ children }) => <>{children}</>,
    // Rich paragraph spacing
    p: ({ children }) => <p className="my-3 leading-relaxed">{children}</p>,
    // Styled lists - ul uses tighter spacing, ol uses standard for number alignment
    ul: ({ children, className }) => (
      <ul
        className={cn(
          'my-3 space-y-1.5 ps-[16px] pe-2 list-disc marker:text-[var(--md-bullets)]',
          className?.includes('contains-task-list') && 'list-none ps-0 marker:content-none',
        )}
      >
        {children}
      </ul>
    ),
    ol: ({ children, className }) => (
      <ol className={cn('my-3 space-y-1.5 pl-6 list-decimal', className)}>{children}</ol>
    ),
    li: ({ children, className }) => (
      <li className={cn('leading-relaxed', className?.includes('task-list-item') && 'list-none')}>{children}</li>
    ),
    // Beautiful tables
    table: ({ children }) => (
      <MarkdownTable className="my-4 rounded-md border" tableClassName="min-w-full divide-y divide-border">{children}</MarkdownTable>
    ),
    thead: ({ children }) => <thead className="bg-muted/50">{children}</thead>,
    tbody: ({ children }) => <tbody className="divide-y divide-border">{children}</tbody>,
    th: ({ children }) => (
      <th className={cn(TABLE_HEADER_CLASS, 'text-left py-3 px-4 font-semibold text-sm')}>{children}</th>
    ),
    td: ({ children }) => (
      <td className="py-3 px-4 text-sm">{children}</td>
    ),
    tr: ({ children }) => (
      <tr className="hover:bg-muted/30 transition-colors">{children}</tr>
    ),
    // Rich headings - H1/H2 same size, differentiated by weight
    h1: ({ children }) => (
      <h1 className="font-sans text-[16px] font-bold mt-7 mb-4">{children}</h1>
    ),
    h2: ({ children }) => (
      <h2 className="font-sans text-[16px] font-semibold mt-6 mb-3">{children}</h2>
    ),
    h3: ({ children }) => (
      <h3 className="font-sans text-[15px] font-semibold mt-5 mb-3">{children}</h3>
    ),
    h4: ({ children }) => (
      <h4 className="text-[14px] font-semibold mt-3 mb-1">{children}</h4>
    ),
    // Styled blockquotes
    blockquote: ({ children }) => (
      <blockquote className="border-l-4 border-foreground/30 bg-muted/30 pl-4 pr-3 py-2 my-3 rounded-r-md">
        {children}
      </blockquote>
    ),
    // Task lists (GFM)
    input: ({ type, checked }) => {
      if (type === 'checkbox') {
        return (
          <Checkbox
            checked={checked}
            readOnly
            className="mr-2"
          />
        )
      }
      return <input type={type} />
    },
    // Horizontal rules
    hr: () => <hr className="my-6 border-border" />,
    // Strong/emphasis
    strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
    em: ({ children }) => <em className="italic">{children}</em>,
    del: ({ children }) => <del className="line-through text-muted-foreground">{children}</del>,
    // Handle unknown <markdown> tags that may come through rehype-raw
    // Type assertion needed because 'markdown' is not a standard HTML element
    markdown: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  } as Partial<Components>
}

/**
 * Markdown - Customizable markdown renderer with multiple render modes
 *
 * Features:
 * - Three render modes: terminal, minimal, full
 * - Syntax highlighting via Shiki
 * - GFM support (tables, task lists, strikethrough)
 * - Clickable links and file paths
 * - Memoization for streaming performance
 */
export function Markdown({
  children,
  mode = 'minimal',
  className,
  id,
  onUrlClick,
  onFileClick,
  onProjectFileClick,
  onFactEntryClick,
  collapsible = false,
  hideFirstMermaidExpand = true,
  disablePreviewBlocks,
}: MarkdownProps) {
  // Get collapsible context if enabled
  const collapsibleContext = useCollapsibleMarkdown()

  // Extract the first mermaid code block's content when the message starts
  // with a mermaid fence. Stored in a ref so createComponents can read it
  // without adding `children` to the memo deps (which would remount all
  // components on every streaming update, breaking internal state).
  const firstMermaidCodeRef = React.useRef<string | null>(null)
  const trimmed = children.trimStart()
  if (trimmed.startsWith('```mermaid')) {
    const m = trimmed.match(/^```mermaid\n([\s\S]*?)```/)
    firstMermaidCodeRef.current = m?.[1] ? m[1].replace(/\n$/, '') : null
  } else {
    firstMermaidCodeRef.current = null
  }

  const components = React.useMemo(
    () => wrapWithSafeProxy(createComponents(mode, onUrlClick, onFileClick, collapsible ? collapsibleContext : null, firstMermaidCodeRef, hideFirstMermaidExpand, disablePreviewBlocks, onProjectFileClick, onFactEntryClick)),
    [mode, onUrlClick, onFileClick, collapsible, collapsibleContext, hideFirstMermaidExpand, disablePreviewBlocks, onProjectFileClick, onFactEntryClick]
  )

  // Preprocess to convert raw URLs and file paths to markdown links
  const processedContent = React.useMemo(
    () => preprocessLinks(children),
    [children]
  )

  // Conditionally include the collapsible sections plugin.
  // IMPORTANT: Disable single-dollar inline math so currency like $2M–$4M
  // stays plain text. Math should use $$...$$ delimiters.
  const remarkPlugins = React.useMemo(
    () => {
      const mathPlugin: [typeof remarkMath, typeof MARKDOWN_MATH_OPTIONS] = [
        remarkMath,
        MARKDOWN_MATH_OPTIONS
      ]
      return collapsible
        ? [remarkGfm, mathPlugin, remarkCollapsibleSections]
        : [remarkGfm, mathPlugin]
    },
    [collapsible]
  )

  return (
    <div className={cn('markdown-content', className)}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={REHYPE_PLUGINS}
        components={components}
        urlTransform={markdownUrlTransform}
      >
        {processedContent}
      </ReactMarkdown>
    </div>
  )
}

/**
 * MemoizedMarkdown - Optimized for streaming scenarios
 *
 * Splits content into blocks and memoizes each block separately,
 * so only new/changed blocks re-render during streaming.
 */
export const MemoizedMarkdown = React.memo(
  Markdown,
  (prevProps, nextProps) => {
    // If id is provided, use it for memoization
    if (prevProps.id && nextProps.id) {
      return (
        prevProps.id === nextProps.id &&
        prevProps.children === nextProps.children &&
        prevProps.mode === nextProps.mode &&
        prevProps.disablePreviewBlocks === nextProps.disablePreviewBlocks
      )
    }
    // Otherwise compare content and mode
    return (
      prevProps.children === nextProps.children &&
      prevProps.mode === nextProps.mode &&
      prevProps.disablePreviewBlocks === nextProps.disablePreviewBlocks
    )
  }
)
MemoizedMarkdown.displayName = 'MemoizedMarkdown'

/**
 * POO-421 B3: memoized `Markdown` with the DEFAULT shallow comparison.
 *
 * Unlike `MemoizedMarkdown` above (which deliberately ignores the callback
 * props for the historical-turn use case), this wrapper never goes stale:
 * when a caller hands down unstable callbacks the memo simply bails to the
 * pre-memo behavior (re-render), it never skips a prop change. Callers that
 * benefit (the streaming response card) pass stable callbacks, so unchanged
 * props skip the whole re-parse of `children`.
 */
export const ShallowMemoMarkdown = React.memo(Markdown)
ShallowMemoMarkdown.displayName = 'ShallowMemoMarkdown'

// Re-export for convenience
export { CodeBlock, InlineCode } from './CodeBlock'
export { CollapsibleMarkdownProvider } from './CollapsibleMarkdownContext'
