import { useTranslation } from 'react-i18next';
import { useSyncExternalStore } from 'react';
import { ShieldAlert, Check, X, RefreshCw, ChevronDown, ChevronUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
// POO-378: Cmd/Super label for the meta modifier must follow the platform
// (no-direct-platform-check: platform facts come from @/lib/platform).
import { isMac } from '@/lib/platform';
import type { PermissionRequest as PermissionRequestType } from '../../../../../shared/types';
import type { PermissionResponse } from './types';

interface PermissionRequestProps {
    request: PermissionRequestType;
    onResponse: (response: PermissionResponse) => void;
    unstyled?: boolean;
}

type BrowserActionState = NonNullable<PermissionRequestType['browserAction']>;
type StructuredCard = NonNullable<BrowserActionState['card']>;
type CardMain = StructuredCard['main'];

// ---------------------------------------------------------------------------
// Shared expansion state (POO-378 plan §7)
//
// The card is rendered TWICE by InputContainer — a hidden measuring instance
// and the visible instance — and each React instance holds its own state.
// If the "technical details"/fact expansion lived in component state, the
// measuring instance would stay collapsed and the expanded content of the
// visible instance would be squeezed into the stale measured height. The
// state is therefore keyed by requestId in a module-level store consumed via
// useSyncExternalStore, and expanded regions use plain conditional rendering
// (no height animation) so the measured height stays deterministic.
// ---------------------------------------------------------------------------

interface CardExpansionState {
    details: boolean;
    expandedFacts: ReadonlySet<string>;
}

const COLLAPSED_EXPANSION: CardExpansionState = { details: false, expandedFacts: new Set<string>() };
const expansionByRequestId = new Map<string, CardExpansionState>();
/** Bound the store: every browser action card carries a unique requestId. */
const EXPANSION_STORE_LIMIT = 64;
const expansionListeners = new Set<() => void>();

function notifyExpansionListeners(): void {
    for (const listener of expansionListeners) listener();
}

function subscribeToExpansionState(listener: () => void): () => void {
    expansionListeners.add(listener);
    return () => { expansionListeners.delete(listener); };
}

function readExpansionState(requestId: string): CardExpansionState {
    return expansionByRequestId.get(requestId) ?? COLLAPSED_EXPANSION;
}

function writeExpansionState(requestId: string, next: CardExpansionState): void {
    if (!expansionByRequestId.has(requestId) && expansionByRequestId.size >= EXPANSION_STORE_LIMIT) {
        // Evict the oldest entry (Map preserves insertion order). Worst case a
        // long-lived card loses its expansion — a display-only regression.
        const oldest = expansionByRequestId.keys().next().value;
        if (oldest !== undefined) expansionByRequestId.delete(oldest);
    }
    expansionByRequestId.set(requestId, next);
    notifyExpansionListeners();
}

function useCardExpansion(requestId: string): {
    expansion: CardExpansionState;
    toggleDetails: () => void;
    expandFact: (key: string) => void;
} {
    const expansion = useSyncExternalStore(
        subscribeToExpansionState,
        () => readExpansionState(requestId),
    );
    const toggleDetails = () => {
        const current = readExpansionState(requestId);
        writeExpansionState(requestId, { ...current, details: !current.details });
    };
    const expandFact = (key: string) => {
        const current = readExpansionState(requestId);
        const expandedFacts = new Set(current.expandedFacts);
        expandedFacts.add(key);
        writeExpansionState(requestId, { ...current, expandedFacts });
    };
    return { expansion, toggleDetails, expandFact };
}

// ---------------------------------------------------------------------------
// POO-378 rule 6/18: the main sentence is rendered from the structured
// `card.main` via i18n — the host derives the data, the renderer localizes it.
// `browserAuthorization.main.*` is a dynamic key family (one entry per verb),
// skipped by the i18n coverage gate by design; keys land with the U8 locale wave.
// ---------------------------------------------------------------------------

/** Modifier display order is host-defined (browser-action-authorization). */
const CARD_MODIFIER_ORDER = ['control', 'alt', 'shift', 'meta'] as const;
const CARD_MODIFIER_LABELS: Record<(typeof CARD_MODIFIER_ORDER)[number], string> = {
    control: 'Ctrl',
    alt: 'Alt',
    shift: 'Shift',
    meta: isMac ? 'Cmd' : 'Super',
};

function formatKeyName(raw: string): string {
    return raw.length === 1 ? raw.toUpperCase() : raw;
}

/** Single-char keys uppercase; modifiers join the key with '+', e.g. Ctrl+S. */
function formatKeyValue(value: string, modifiers?: string[]): string {
    const present = modifiers?.map(m => m.toLowerCase()) ?? [];
    const labels = CARD_MODIFIER_ORDER
        .filter(mod => present.includes(mod))
        .map(mod => CARD_MODIFIER_LABELS[mod]);
    return [...labels, formatKeyName(value)].join('+');
}

/** Amount strings render verbatim; known currencies use their symbol (rule 18). */
const CURRENCY_SYMBOLS: Record<string, string> = { CNY: '¥', JPY: '¥', USD: '$', EUR: '€', GBP: '£', HKD: 'HK$' };

function formatAmount(amount: string, currency: string): string {
    const symbol = CURRENCY_SYMBOLS[currency.toUpperCase()];
    return symbol ? `${symbol}${amount}` : `${amount} ${currency}`.trim();
}

function mainSentenceParts(main: CardMain): { key: string; vars: Record<string, string | number> } {
    switch (main.key) {
        case 'click': return { key: 'click', vars: { target: main.target } };
        case 'clickPosition': return { key: 'clickPosition', vars: {} };
        case 'fill': return { key: 'fill', vars: { target: main.target, value: main.value } };
        case 'fillUnnamed': return { key: 'fillUnnamed', vars: { value: main.value } };
        case 'type': return { key: 'type', vars: { value: main.value } };
        // POO-378 review P3-C: an unnamed select target (empty string — the host
        // data shape is unchanged) renders the unnamed-list sentence.
        case 'select': return main.target !== '' ? { key: 'select', vars: { target: main.target, value: main.value } } : { key: 'selectUnnamed', vars: { value: main.value } };
        case 'paste': return { key: 'paste', vars: {} };
        case 'key': return { key: 'key', vars: { value: formatKeyValue(main.value, main.modifiers) } };
        case 'evaluate': return { key: 'evaluate', vars: {} };
        case 'pay': return { key: 'pay', vars: { amount: formatAmount(main.amount, main.currency) } };
        case 'send': return { key: 'send', vars: { recipient: main.recipient } };
        case 'delete': return { key: 'delete', vars: { object: main.object } };
        case 'save': return { key: 'save', vars: { object: main.object } };
        // POO-400: main sentences of the external card. `count` stays a NUMBER
        // so i18next resolves the upload_one/upload_other plural suffixes.
        case 'drag': return { key: 'drag', vars: {} };
        case 'upload': return { key: 'upload', vars: { count: main.count } };
        case 'navigate': return { key: 'navigate', vars: { url: main.url } };
        case 'back': return { key: 'back', vars: {} };
        case 'forward': return { key: 'forward', vars: {} };
        // Unknown main-sentence key (newer server, older renderer): fall back to
        // the position sentence instead of landing in an error boundary.
        default: return { key: 'clickPosition', vars: {} };
    }
}

// POO-378 rule 8: any field value shows at most 2 lines; longer values collapse
// (CSS line-clamp) behind an expand link. The trigger is a length heuristic —
// real clamping is CSS-only, and the link must be deterministic in tests.
// Review2: 40 chars (was 100) — on a narrow viewport (~27 chars/line) a 55-100
// char value would clamp to two lines with NO way to read the full text.
const FACT_VALUE_EXPAND_THRESHOLD = 40;

function factValueNeedsExpand(value: string): boolean {
    return value.length > FACT_VALUE_EXPAND_THRESHOLD || value.includes('\n');
}

/** Exact business authorization; a broad tool grant cannot approve this action. */
export function BrowserActionPermissionRequest({ request, onResponse, unstyled = false }: PermissionRequestProps) {
    const action = request.browserAction ?? { phase: 'invalidated_before_dispatch' as const, fields: [], actionDigest: '' };
    const card = action.card;
    const awaiting = action.phase === 'awaiting_authorization';
    // POO-378: the new one-sentence layout serves only a live (awaiting)
    // request that carries the structured card. Everything else — requests
    // without a card (old servers) and settled re-emits — keeps the legacy
    // layout with zero copy changes (compat rule: 旧服务端配新渲染端).
    if (card && awaiting) {
        return <CardLayout request={request} card={card} actionDigest={action.actionDigest} phase={action.phase} onResponse={onResponse} unstyled={unstyled} />
    }
    return <LegacyLayout action={action} onResponse={onResponse} unstyled={unstyled} />;
}

// ---------------------------------------------------------------------------
// New layout (POO-378 rules 5-12, 16-19): title → main sentence → fact row →
// collapsed technical details; buttons + scope note at the bottom.
// ---------------------------------------------------------------------------

function CardLayout({ request, card, actionDigest, phase, onResponse, unstyled }: {
    request: PermissionRequestType;
    card: StructuredCard;
    actionDigest: string;
    phase: BrowserActionState['phase'];
    onResponse: (response: PermissionResponse) => void;
    unstyled: boolean | undefined;
}) {
    const { t } = useTranslation();
    const { expansion, toggleDetails, expandFact } = useCardExpansion(request.requestId);
    const isBusiness = card.variant === 'business';
    const detailsId = `browser-action-details-${request.requestId}`;
    const mainParts = mainSentenceParts(card.main);
    const showAlwaysAllow = card.scope === 'turnAndSession';
    // POO-473: the rememberable scope renders the unified four-key card
    // (允许一次 / 这次对话都允许 / 始终允许 / 不允许). The remember buttons
    // speak the generic permission card's chat.permission.* keys so one
    // decision (「始终允许」) means the same thing on every card.
    const showRememberableSet = card.scope === 'rememberable';
    const handleAllowOnce = () => {
        onResponse({ type: 'permission', allowed: true, alwaysAllow: false, browserActionDigest: actionDigest, browserActionPhase: phase });
    };
    const handleAllow = () => {
        onResponse({ type: 'permission', allowed: true, alwaysAllow: false, browserActionDigest: actionDigest, browserActionPhase: phase });
    };
    const handleAllowSession = () => {
        onResponse({ type: 'permission', allowed: true, alwaysAllow: true, browserActionDigest: actionDigest, browserActionPhase: phase });
    };
    // POO-473: 始终允许 writes the long-lived website grant (POO-472 store,
    // 「网站」kind) — the persistent option marks the answer as a permanent
    // grant, same wire shape as the generic card's project-level answer.
    const handleAllowAlways = () => {
        onResponse({ type: 'permission', allowed: true, alwaysAllow: true, options: { persistent: true }, browserActionDigest: actionDigest, browserActionPhase: phase });
    };
    const handleAlwaysAllow = () => {
        onResponse({ type: 'permission', allowed: true, alwaysAllow: true, browserActionDigest: actionDigest, browserActionPhase: phase });
    };
    const handleDeny = () => {
        onResponse({ type: 'permission', allowed: false, alwaysAllow: false, browserActionDigest: actionDigest, browserActionPhase: phase });
    };
    return (<div className={cn('overflow-hidden h-full flex flex-col bg-info/5', unstyled
            ? 'border-0'
            : 'border border-info/30 rounded-lg shadow-middle')} data-tutorial="permission-banner">
      {/* Content - rule 5: four rows, all visible without scrolling in the default state */}
      <div className="p-4 space-y-3 flex-1 min-h-0 flex flex-col overflow-y-auto">
        {/* 1. Title */}
        <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <ShieldAlert className="h-3.5 w-3.5 text-info"/>
          <span>{t(isBusiness ? 'browserAuthorization.newTitle.business' : 'browserAuthorization.newTitle.local')}</span>
        </div>
        {/* 2. Main sentence — one plain sentence derived by the host (rule 6/18).
            POO-378 review P2-B: clamped unconditionally to two lines so a huge
            interpolated target/value can never stretch the card. */}
        <p className="text-sm leading-[20px] text-foreground break-words line-clamp-2">
          {t(`browserAuthorization.main.${mainParts.key}`, mainParts.vars)}
        </p>
        {/* 3. Fact row — one line, `·`-separated; a missing label shows the value only.
            POO-378 review P2-B: the two-line clamp applies to EVERY value;
            only the expand CONTROL follows the length heuristic (rule 8). */}
        {card.facts.length > 0 && (
          <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1 text-xs leading-[18px] text-muted-foreground">
            {card.facts.map((fact, index) => {
              const needsExpand = factValueNeedsExpand(fact.value);
              const expanded = expansion.expandedFacts.has(fact.key);
              return (
                <span key={fact.key} className="inline-flex min-w-0 max-w-full items-baseline gap-1.5">
                  {index > 0 && <span aria-hidden="true">·</span>}
                  <span className="min-w-0">
                    {fact.label !== undefined && fact.label !== '' && (<span>{fact.label} </span>)}
                    {needsExpand && !expanded ? (
                      <span className="align-bottom">
                        <span className="line-clamp-2 break-words">{fact.value}</span>
                        <button type="button" className="text-info-text hover:underline" onClick={() => expandFact(fact.key)}>
                          {t('browserAuthorization.expand')}
                        </button>
                      </span>
                    ) : (
                      <span className={expanded ? 'break-words' : 'line-clamp-2 break-words'}>{fact.value}</span>
                    )}
                  </span>
                </span>
              );
            })}
          </div>
        )}
        {/* 4. Technical details — collapsed by default, full command when expanded (rule 9) */}
        <button
          type="button"
          aria-expanded={expansion.details}
          aria-controls={detailsId}
          className="inline-flex w-fit items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          onClick={toggleDetails}
        >
          {expansion.details ? <ChevronUp className="h-3 w-3"/> : <ChevronDown className="h-3 w-3"/>}
          <span>{t('browserAuthorization.detailsToggle')}</span>
        </button>
        {expansion.details && (
          <div id={detailsId} role="region" aria-label={t('browserAuthorization.detailsToggle')} className="rounded-md bg-foreground/5 p-3">
            {/* Rule 18: business cards also surface the target element's label */}
            {isBusiness && card.targetLabel !== undefined && card.targetLabel !== '' && (
              <div className="mb-1 text-xs text-muted-foreground break-words">{card.targetLabel}</div>
            )}
            {/* Rule 9: the FULL original command, never truncated; whitespace verbatim.
                POO-473: credential cards pass an already-masked command, so the
                plaintext never appears here either. */}
            <div className="font-mono text-xs whitespace-pre-wrap break-all max-h-40 overflow-y-auto text-foreground/90">{card.command}</div>
          </div>
        )}
      </div>

      {/* Action buttons - rules 10/12/19 + POO-473: scope decides the button set */}
      <div className="shrink-0 flex flex-wrap items-center gap-2 px-3 py-2 border-t border-border/50">
        {showRememberableSet ? (
          <>
            <Button size="sm" variant="default" className="h-7 gap-1.5" onClick={handleAllowOnce} data-tutorial="permission-allow-button">
              <Check className="h-3.5 w-3.5"/>
              {t('chat.permission.allowOnce')}
            </Button>
            <Button size="sm" variant="ghost" className="h-7 gap-1.5 border border-foreground/10 hover:bg-foreground/5 active:bg-foreground/10" onClick={handleAllowSession}>
              <RefreshCw className="h-3.5 w-3.5"/>
              {t('chat.permission.allowSession')}
            </Button>
            <Button size="sm" variant="ghost" className="h-7 gap-1.5 border border-foreground/10 hover:bg-foreground/5 active:bg-foreground/10" onClick={handleAllowAlways}>
              <RefreshCw className="h-3.5 w-3.5"/>
              {t('chat.permission.allowProject')}
            </Button>
            <Button size="sm" variant="ghost" className="h-7 gap-1.5 text-destructive hover:text-destructive border border-dashed border-destructive/50 hover:bg-destructive/10 hover:border-destructive/70 active:bg-destructive/20" onClick={handleDeny}>
              <X className="h-3.5 w-3.5"/>
              {t('chat.permission.denyOnce')}
            </Button>
          </>
        ) : card.scope === 'turnAndSession' ? (
          <>
            <Button size="sm" variant="default" className="h-7 gap-1.5" onClick={handleAllow} data-tutorial="permission-allow-button">
              <Check className="h-3.5 w-3.5"/>
              {t('browserAuthorization.allow')}
            </Button>
            {showAlwaysAllow && (
              <Button size="sm" variant="ghost" className="h-7 gap-1.5 border border-foreground/10 hover:bg-foreground/5 active:bg-foreground/10" onClick={handleAlwaysAllow}>
                <RefreshCw className="h-3.5 w-3.5"/>
                {t('browserAuthorization.alwaysAllowSession')}
              </Button>
            )}
            <Button size="sm" variant="ghost" className="h-7 gap-1.5 text-destructive hover:text-destructive border border-dashed border-destructive/50 hover:bg-destructive/10 hover:border-destructive/70 active:bg-destructive/20" onClick={handleDeny}>
              <X className="h-3.5 w-3.5"/>
              {t('browserAuthorization.deny')}
            </Button>
          </>
        ) : (
          // POO-473 交付物 2: 不可记的卡（alwaysAsk / once）只有
          // 允许一次 / 不允许 两键，没有任何记住入口。
          <>
            <Button size="sm" variant="default" className="h-7 gap-1.5" onClick={handleAllowOnce} data-tutorial="permission-allow-button">
              <Check className="h-3.5 w-3.5"/>
              {t('chat.permission.allowOnce')}
            </Button>
            <Button size="sm" variant="ghost" className="h-7 gap-1.5 text-destructive hover:text-destructive border border-dashed border-destructive/50 hover:bg-destructive/10 hover:border-destructive/70 active:bg-destructive/20" onClick={handleDeny}>
              <X className="h-3.5 w-3.5"/>
              {t('chat.permission.denyOnce')}
            </Button>
          </>
        )}

        {/* Scope note - rules 11/12/19 + POO-473: the rememberable note spells
            out how long each allow level lasts (「始终允许」= this website +
            this action category, revocable in 设置 → 权限). */}
        <span className="min-w-0 flex-1 basis-full text-[14px] text-muted-foreground sm:basis-auto sm:text-right">
          {showRememberableSet
            ? t('browserAuthorization.scope.rememberable')
            : card.scope === 'turnAndSession'
              ? t('browserAuthorization.scope.turnAndSession')
              : card.scope === 'alwaysAsk'
                ? t('browserAuthorization.scope.alwaysAsk')
                : t('browserAuthorization.scope.once')}
        </span>
      </div>
    </div>);
}

function LegacyLayout({ action, onResponse, unstyled }: {
    action: BrowserActionState;
    onResponse: (response: PermissionResponse) => void;
    unstyled: boolean | undefined;
}) {
    const { t } = useTranslation();
    const labelKey: Record<string, string> = { '网站': 'website', '操作': 'operation', '订单': 'order', '对象': 'object', '收款方': 'payee', '接收人': 'recipient', '金额': 'amount', '币种': 'currency', '消息内容': 'content', '目标': 'target', '当前状态': 'status' };
    const operationKey: Record<string, string> = { '支付订单': 'pay', '发送消息': 'send', '删除': 'delete', '保存或提交': 'save', '页面操作': 'ordinary', '待核对操作': 'unknown' };
    const outcomeUnknown = action.phase === 'dispatched_outcome_unknown';
    const awaiting = action.phase === 'awaiting_authorization';
    const handleAllow = () => {
        onResponse({ type: 'permission', allowed: true, alwaysAllow: false, browserActionDigest: action.actionDigest, browserActionPhase: action.phase });
    };
    const handleDeny = () => {
        onResponse({ type: 'permission', allowed: false, alwaysAllow: false, browserActionDigest: action.actionDigest, browserActionPhase: action.phase });
    };
    return (<div className={cn('overflow-hidden h-full flex flex-col bg-info/5', unstyled
            ? 'border-0'
            : 'border border-info/30 rounded-lg shadow-middle')} data-tutorial="permission-banner">
      {/* Content - grows to fill available space and scrolls before actions disappear */}
      <div className="p-4 space-y-3 flex-1 min-h-0 flex flex-col overflow-y-auto">
        <div className="space-y-2 pb-1">
          <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <ShieldAlert className="h-3.5 w-3.5 text-info"/>
            <span>{t(outcomeUnknown ? 'browserAuthorization.outcomeTitle' : 'browserAuthorization.title')}</span>
          </div>
          <div className="text-xs leading-[18px] text-muted-foreground">
            {t(outcomeUnknown ? 'browserAuthorization.outcomeDescription' : awaiting ? 'browserAuthorization.description' : 'browserAuthorization.invalidatedDescription')}
          </div>
          <dl className="space-y-2 text-xs leading-[18px]">
            {action.fields.map(([label, value]) => <div key={label} className="flex flex-col gap-1"><dt className="text-muted-foreground">{labelKey[label] ? t(`browserAuthorization.field.${labelKey[label]}`) : label}</dt><dd className="font-medium break-words whitespace-pre-wrap">{label === '操作' && operationKey[value] ? t(`browserAuthorization.operation.${operationKey[value]}`) : value}</dd></div>)}
          </dl>

        </div>


      </div>

      {/* Action buttons */}
      <div className="shrink-0 flex flex-wrap items-center gap-2 px-3 py-2 border-t border-border/50">
        {!outcomeUnknown && (<Button size="sm" variant="default" className="h-7 gap-1.5" onClick={handleAllow} disabled={!awaiting} data-tutorial="permission-allow-button">
          <Check className="h-3.5 w-3.5"/>
          {t('browserAuthorization.allowOnce')}
        </Button>)}

        <Button size="sm" variant="ghost" className="h-7 gap-1.5 text-destructive hover:text-destructive border border-dashed border-destructive/50 hover:bg-destructive/10 hover:border-destructive/70 active:bg-destructive/20" onClick={handleDeny}>
          <X className="h-3.5 w-3.5"/>
          {t(awaiting ? 'browserAuthorization.deny' : 'browserAuthorization.close')}
        </Button>

        {/* Tip text */}
        <span className="min-w-0 flex-1 basis-full text-[14px] text-muted-foreground sm:basis-auto sm:text-right">
          {t(outcomeUnknown ? 'browserAuthorization.outcomeNotice' : awaiting ? 'browserAuthorization.notice' : 'browserAuthorization.invalidatedNotice')}
        </span>
      </div>
    </div>);
}
