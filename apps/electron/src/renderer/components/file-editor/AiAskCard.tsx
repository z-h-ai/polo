/**
 * POO-450 (U9, L-A 备注): the assistant-has-something-to-say block embedded
 * in the result card — the turn's `note` verbatim, plus (when
 * `needsReply`) the 「回答助手…」 input. The answer is an ORDINARY message in
 * the SAME session and carries the same fileEdit target again (it goes
 * through the U7 send-instruction, so the U6 per-turn named-file grant
 * continues on the reply round — plan 接口 B).
 */

import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUp } from 'lucide-react'

export interface AiAskCardProps {
  /** The assistant's words — shown verbatim in the bubble. */
  note: string
  /** 「回答助手…」 input appears only when the turn asked for a reply. */
  needsReply: boolean
  /** Send the reply (same session, same fileEdit target). */
  onAnswer: (userText: string) => void
  /** While a reply round is out, the input idles (the pending card takes over
   * the card once this one closes). */
  sending?: boolean
}

export function AiAskCard({ note, needsReply, onAnswer, sending = false }: AiAskCardProps) {
  const { t } = useTranslation()
  const [value, setValue] = useState('')
  const composingRef = useRef(false)
  const onAnswerRef = useRef(onAnswer)
  onAnswerRef.current = onAnswer

  if (!note && !needsReply) return null

  const send = () => {
    const text = value.trim()
    if (!text || sending) return
    onAnswerRef.current(text)
    setValue('')
  }

  return (
    <div data-file-editor-ai-ask="" data-testid="file-editor-ai-ask">
      {note ? (
        <div
          data-testid="file-editor-ai-ask-note"
          className="mb-2 rounded-md bg-foreground/[0.04] px-3 py-2 text-[13px] leading-5 text-foreground"
        >
          {note}
        </div>
      ) : null}
      {needsReply ? (
        <div className="flex items-end gap-1">
          <textarea
            rows={1}
            aria-label={t('fileEditor.input.answerPlaceholder')}
            placeholder={t('fileEditor.input.answerPlaceholder')}
            value={value}
            disabled={sending}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                // IME composition (候选确认) never sends.
                if (composingRef.current || (event.nativeEvent as KeyboardEvent).isComposing) return
                event.preventDefault()
                send()
              }
            }}
            onCompositionStart={() => { composingRef.current = true }}
            onCompositionEnd={() => { composingRef.current = false }}
            className="min-h-9 min-w-0 flex-1 resize-none rounded-md border border-foreground/10 bg-foreground/[0.04] px-2.5 py-2 text-[13px] leading-5 shadow-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            style={{ fieldSizing: 'content' } as React.CSSProperties}
          />
          <button
            type="button"
            data-testid="file-editor-ai-ask-send"
            aria-label={t('fileEditor.input.send')}
            disabled={sending || value.trim().length === 0}
            onClick={send}
            className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-md bg-foreground text-background transition-colors hover:bg-foreground/90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowUp className="size-4" aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </div>
  )
}
